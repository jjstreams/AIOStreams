import type { Readable, Writable } from 'node:stream';
import { DebridError } from '../debrid/base.js';
import { createLogger } from '../logging/logger.js';
import {
  findStreamBan,
  streamBanVideo,
  streamRegistry,
  type StreamHandle,
  type StreamOpenInput,
} from '../stream-sessions/index.js';

const loggers = {
  usenet: createLogger('usenet/stream'),
  torrent: createLogger('torrent/stream'),
};

/** Who asked for an engine stream, for its session. */
export interface EngineViewer {
  /** Client address, for stream accounting. */
  clientIp?: string;
  /** The playback request's User-Agent, for session attribution. */
  userAgent?: string;
  /** Client response; served bytes are counted as they are written to it. */
  downstream?: Writable;
  /** Opened through the share tree (FUSE/NFS/WebDAV): no connection caps. */
  share?: boolean;
}

type EngineOpenInput = Omit<StreamOpenInput, 'username' | 'transport'> & {
  transport: 'usenet' | 'torrent';
  hash: string;
};

function refusal(
  message: string,
  videoUrl: string | undefined,
  code: 'FORBIDDEN' | 'TOO_MANY_ACTIVE_CONNECTIONS' | 'TOO_MANY_REQUESTS'
): DebridError {
  const forbidden = code === 'FORBIDDEN';
  return new DebridError(message, {
    statusCode: forbidden ? 403 : 429,
    statusText: forbidden ? 'Forbidden' : 'Too Many Requests',
    code,
    headers: {},
    body: videoUrl ? { banVideoUrl: videoUrl } : null,
    type: 'api_error',
  });
}

function logRefusal(
  input: Pick<EngineOpenInput, 'transport' | 'hash'>,
  username: string | undefined,
  reason: string | undefined,
  banVideo: boolean
): void {
  loggers[input.transport].info(
    { username, hash: input.hash, reason, ban_video: banVideo },
    `${input.transport} stream refused`
  );
}

/**
 * Throws when any of `owners`, the usernames a stream counts as, is sent to
 * the ban video. Asked before anything is fetched or started for the stream.
 */
export async function refuseVideoBan(
  input: Pick<EngineOpenInput, 'transport' | 'hash'>,
  owners: string[]
): Promise<void> {
  for (const owner of owners) {
    const banVideo = await streamBanVideo(owner);
    if (!banVideo) continue;
    logRefusal(input, owner, 'banned', true);
    throw refusal('streaming is blocked for this user', banVideo, 'FORBIDDEN');
  }
}

/**
 * Opens the session read of an engine stream under the first of `owners`, or
 * throws when a ban or limit refuses it. A ban on any of them refuses it.
 */
export function admitEngineStream(
  input: EngineOpenInput,
  owners: string[]
): StreamHandle {
  const { hash, ...open } = input;
  for (const owner of owners.slice(1)) {
    if (!findStreamBan(owner, input.targetKey)) continue;
    logRefusal(input, owner, 'banned', false);
    throw refusal('streaming is blocked for this user', undefined, 'FORBIDDEN');
  }
  const admitted = streamRegistry.open({
    ...open,
    username: owners[0] ?? '',
  });
  if (admitted.ok) return admitted.handle;
  const { reason, message, videoUrl } = admitted.verdict;
  logRefusal(
    { transport: input.transport, hash },
    owners[0],
    reason,
    !!videoUrl
  );
  throw refusal(
    message ?? 'stream not permitted',
    videoUrl,
    reason === 'banned' || reason === 'blocked'
      ? 'FORBIDDEN'
      : reason === 'connection_user' || reason === 'connection_global'
        ? 'TOO_MANY_ACTIVE_CONNECTIONS'
        : 'TOO_MANY_REQUESTS'
  );
}

/**
 * Counts what the engine sends through Node on `handle`, and closes the read
 * with the stream. Served bytes are counted at `downstream` when it is given,
 * and otherwise as they arrive.
 */
export function meterEngineStream(
  handle: StreamHandle,
  stream: Readable,
  downstream: Writable | undefined,
  closed?: () => void
): void {
  // Intercept push rather than listening for 'data', which would flip the
  // stream into flowing mode before the response attaches and lose chunks.
  const push = stream.push.bind(stream);
  stream.push = (chunk: unknown, encoding?: BufferEncoding): boolean => {
    const length = (chunk as { length?: number } | null)?.length;
    if (typeof length === 'number' && length > 0) {
      handle.addUpstreamBytes(length);
      if (!downstream) handle.addBytes(length);
    }
    return push(chunk as never, encoding);
  };
  handle.attach(stream);
  stream.once('close', () => {
    handle.close();
    closed?.();
  });
}

/** Counts what the program reports of a connection handed to it on `handle`. */
export function handedMeter(handle: StreamHandle): {
  progress(bytes: number, start: number): void;
  closed(bytes: number): void;
} {
  let reported = 0;
  const count = (bytes: number) => {
    handle.addBytes(bytes - reported);
    reported = bytes;
  };
  return {
    progress: (bytes, start) => {
      count(bytes);
      handle.setInfo({ start });
    },
    closed: (bytes) => {
      count(bytes);
      handle.close();
    },
  };
}
