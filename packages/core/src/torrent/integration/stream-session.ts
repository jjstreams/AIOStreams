import type { Socket } from 'node:net';
import { Readable } from 'node:stream';
import type { Dispatcher } from 'undici';
import { TorrentLibraryRepository } from '../../db/index.js';
import { DebridError } from '../../debrid/base.js';
import {
  engineNotRunning,
  handOff,
  mayHandOff,
  stopHanded,
} from '../../engine/index.js';
import {
  admitEngineStream,
  handedMeter,
  meterEngineStream,
  refuseVideoBan,
  type EngineViewer,
} from '../../engine/admission.js';
import {
  torrentTargetKey,
  type StreamHandle,
} from '../../stream-sessions/index.js';
import { constants } from '../../utils/index.js';
import { noteLibraryUse } from '../../engine/use.js';
import { contentDisposition } from '../../utils/disposition.js';
import type { ByteRangeRequest, OpenedByteStream } from '../../shares/types.js';
import { torrentEngine } from '../engine/host.js';
import { TorrentEngine } from '../engine/client.js';
import { addToEngine } from './library.js';
import { decodeTorrentStreamToken, type TorrentStreamToken } from './tokens.js';

/** A torrent's bytes never change, so nothing about the file dates it. */
const LAST_MODIFIED = new Date(0);

function failure(
  message: string,
  statusCode: number,
  code: DebridError['code']
): DebridError {
  return new DebridError(message, {
    statusCode,
    statusText: message,
    code,
    headers: {},
    body: null,
    type: 'api_error',
  });
}

function rangeHeader(range?: ByteRangeRequest): string | undefined {
  if (!range) return undefined;
  if (range.suffixLength !== undefined) return `bytes=-${range.suffixLength}`;
  const end = range.endExclusive !== undefined ? range.endExclusive - 1 : '';
  return `bytes=${range.start ?? 0}-${end}`;
}

function decode(token: string): TorrentStreamToken {
  const decoded = decodeTorrentStreamToken(token);
  if (!decoded) throw failure('invalid torrent stream token', 404, 'NOT_FOUND');
  return decoded;
}

/** The program forgets torrents when it starts again, and the library remembers them. */
async function addBack(
  engine: TorrentEngine,
  token: TorrentStreamToken
): Promise<void> {
  const entry = await TorrentLibraryRepository.get(token.hash);
  if (entry) await addToEngine(engine, entry, 0);
  else await engine.add({ source: token.hash, sources: token.sources }, 0);
}

/** The program's answer for the token's file, adding the torrent back when it must. */
async function request(
  decoded: TorrentStreamToken,
  range: string | undefined,
  head: boolean,
  signal?: AbortSignal
): Promise<{ engine: TorrentEngine; res: Dispatcher.ResponseData }> {
  const engine = await torrentEngine();
  if (!engine) {
    throw failure(engineNotRunning('torrent'), 503, 'SERVICE_UNAVAILABLE');
  }
  const open = () =>
    engine.file(decoded.hash, decoded.fileIndex, { range, head, signal });
  let res = await open();
  if (res.statusCode === 404) {
    await res.body.dump();
    await addBack(engine, decoded);
    res = await open();
  }
  if (res.statusCode >= 400 && res.statusCode !== 416) {
    const data = (await res.body.json().catch(() => ({}))) as {
      error?: string;
    };
    throw res.statusCode === 504
      ? failure("no peers sent the torrent's details in time", 504, 'TIMEOUT')
      : failure(
          data.error ?? `torrent engine answered ${res.statusCode}`,
          502,
          'BAD_GATEWAY'
        );
  }
  return { engine, res };
}

/** Refuses a banned or limited owner, else opens the stream's session read. */
async function admit(
  decoded: TorrentStreamToken,
  viewer: EngineViewer,
  start?: number
): Promise<StreamHandle> {
  const owners = decoded.owner ? [decoded.owner] : [];
  const { hash } = decoded;
  await refuseVideoBan({ transport: 'torrent', hash }, owners);
  const handle = admitEngineStream(
    {
      transport: 'torrent',
      hash,
      share: viewer.share,
      clientIp: viewer.clientIp,
      userAgent: viewer.userAgent,
      sourceAddon: decoded.sourceAddon,
      sourceService: constants.AIOSTREAMS_SERVICE,
      targetKey: torrentTargetKey(hash, decoded.fileIndex),
      filename: decoded.filename,
      start,
    },
    owners
  );
  if (viewer.downstream) handle.trackDownstream(viewer.downstream);
  return handle;
}

/** One range of a torrent's file, from the engine's shared stream of it. */
export async function openTorrentStream(
  opts: {
    token: string;
    range?: ByteRangeRequest;
    head: boolean;
    signal: AbortSignal;
  } & EngineViewer
): Promise<OpenedByteStream> {
  const decoded = decode(opts.token);
  const handle = await admit(decoded, opts, opts.range?.start);
  try {
    const opened = await openRange(decoded, opts);
    const { size, start, filename } = opened;
    handle.setInfo({ size, start, filename });
    meterEngineStream(handle, opened.stream, opts.downstream);
    return opened;
  } catch (err) {
    handle.close();
    throw err;
  }
}

async function openRange(
  decoded: TorrentStreamToken,
  opts: { range?: ByteRangeRequest; head: boolean; signal: AbortSignal }
): Promise<OpenedByteStream> {
  const { res } = await request(
    decoded,
    rangeHeader(opts.range),
    opts.head,
    opts.signal
  );
  noteLibraryUse('torrent', decoded.hash);
  const opened = {
    filename: decoded.filename,
    etag: `"${decoded.hash}-${decoded.fileIndex}"`,
    lastModified: LAST_MODIFIED,
  };
  if (res.statusCode === 416) {
    await res.body.dump();
    const size = Number(
      /\/(\d+)$/.exec(String(res.headers['content-range']))?.[1] ?? 0
    );
    return {
      ...opened,
      stream: Readable.from([]),
      size,
      start: size,
      end: size,
    };
  }
  const length = Number(res.headers['content-length'] ?? 0);
  const part = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
    String(res.headers['content-range'])
  );
  const [start, end, size] = part
    ? [Number(part[1]), Number(part[2]) + 1, Number(part[3])]
    : [0, length, length];
  return { ...opened, stream: res.body, size, start, end };
}

export async function openTorrentFile(decoded: TorrentStreamToken): Promise<{
  size: number;
  open(start: number, end: number, signal: AbortSignal): Promise<Readable>;
}> {
  const { engine, res } = await request(decoded, undefined, true);
  await res.body.dump();
  return {
    size: Number(res.headers['content-length'] ?? 0),
    open: async (start, end, signal) => {
      const range = await engine.file(decoded.hash, decoded.fileIndex, {
        range: `bytes=${start}-${end - 1}`,
        background: true,
        signal,
      });
      if (range.statusCode >= 400) {
        await range.body.dump();
        throw failure(
          `torrent engine answered ${range.statusCode}`,
          502,
          'BAD_GATEWAY'
        );
      }
      return range.body;
    },
  };
}

/**
 * Gives the engine the player's socket to answer this request, so the bytes
 * skip Node. False when the socket can't go, for the caller to serve it with
 * {@link openTorrentStream}.
 */
export async function handOffTorrentStream(
  token: string,
  player: {
    socket: Socket;
    method: string;
    headers: [string, string][];
    clientIp?: string;
    userAgent?: string;
    disposition: 'inline' | 'attachment';
  }
): Promise<boolean> {
  const decoded = decode(token);
  if (!mayHandOff(player.socket)) return false;
  const handle = await admit(decoded, {
    clientIp: player.clientIp,
    userAgent: player.userAgent,
  });
  let engine: TorrentEngine;
  try {
    // Asked first so a torrent the engine forgot is added back, and a failure
    // still gets this route's answer.
    const opened = await request(decoded, undefined, true);
    await opened.res.body.dump();
    engine = opened.engine;
    const size = Number(opened.res.headers['content-length'] ?? 0);
    handle.setInfo({ size });
  } catch (err) {
    handle.close();
    throw err;
  }
  noteLibraryUse('torrent', decoded.hash);
  const { program } = engine;
  const id = handOff(player.socket, player, {
    program,
    path: TorrentEngine.filePath(decoded.hash, decoded.fileIndex),
    extra: [
      ['ETag', `"${decoded.hash}-${decoded.fileIndex}"`],
      ['Last-Modified', LAST_MODIFIED.toUTCString()],
      [
        'Content-Disposition',
        contentDisposition(player.disposition, decoded.filename),
      ],
    ],
    ...handedMeter(handle),
  });
  if (!id) {
    handle.close();
    return false;
  }
  handle.onKill(() => stopHanded(program, id));
  return true;
}
