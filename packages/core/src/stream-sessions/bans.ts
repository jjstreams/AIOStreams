import { randomUUID } from 'node:crypto';
import {
  StreamSessionRepository,
  type StreamBan,
  type StreamBanScope,
} from '../db/repositories/stream-sessions.js';
import type { UserData } from '../db/schemas.js';
import { createLogger } from '../logging/logger.js';
import { appConfig } from '../utils/index.js';
import { BUILTIN_SERVICE } from '../utils/constants.js';
import { parseCredential } from '../utils/auth.js';

const logger = createLogger('streams');

/**
 * In-memory mirror of the ban list, refreshed by the flush task. Admission has
 * to be synchronous (check and reserve must not interleave with another open),
 * so it cannot await a query.
 */
let cache: StreamBan[] = [];
/** When the list was last read from the DB, successfully or not. */
let refreshedAt = 0;
let refreshing: Promise<void> | null = null;

/** Replace the cached ban list from the DB. */
export async function refreshStreamBans(): Promise<void> {
  refreshedAt = Date.now();
  try {
    cache = await StreamSessionRepository.listBans();
  } catch (err) {
    logger.warn(
      { err },
      'failed to refresh stream bans; keeping last snapshot'
    );
  }
}

/**
 * Rereads the list when it is older than `maxAgeMs`, for checks outside the
 * stream flush, which refreshes an idle replica only once a minute. Concurrent
 * callers share one read.
 */
export async function freshStreamBans(maxAgeMs: number): Promise<void> {
  if (Date.now() - refreshedAt <= maxAgeMs) return;
  refreshing ??= refreshStreamBans().finally(() => {
    refreshing = null;
  });
  await refreshing;
}

function isLive(ban: StreamBan, now: number): boolean {
  return ban.expiresAt === undefined || ban.expiresAt > now;
}

const BAN_VIDEO_LEVEL = /^[a-z0-9]{1,16}$/;

/**
 * The video a user ban sends its streams to, when its reason is the configured
 * prefix plus a level. Undefined for every other ban, or while either setting
 * is empty.
 */
export function banVideoUrl(
  ban: Pick<StreamBan, 'scope' | 'reason'>
): string | undefined {
  const { url, reasonPrefix } = appConfig.streams.banVideo;
  if (!url || !reasonPrefix || ban.scope !== 'user') return undefined;
  if (!ban.reason?.startsWith(reasonPrefix)) return undefined;
  const level = ban.reason.slice(reasonPrefix.length);
  return BAN_VIDEO_LEVEL.test(level)
    ? url.replaceAll('{level}', level)
    : undefined;
}

/** How stale the ban list may be when a video-banned user asks for a stream. */
const BAN_VIDEO_MAX_AGE_MS = 10_000;

/**
 * The video for this user's refused streams, or undefined. Checked before any
 * stream is opened, and rereads a ban list older than ten seconds so a new ban
 * reaches an idle replica as fast as a Jellyfin check does.
 */
export async function streamBanVideo(
  username: string
): Promise<string | undefined> {
  const { url, reasonPrefix } = appConfig.streams.banVideo;
  if (!username || !url || !reasonPrefix) return undefined;
  await freshStreamBans(BAN_VIDEO_MAX_AGE_MS);
  const ban = findStreamBan(username);
  return ban ? banVideoUrl(ban) : undefined;
}

/**
 * The ban covering this user (and optionally this target), or undefined. A
 * `user` ban outranks a `target` ban since it blocks strictly more, and a
 * plain user ban outranks a video ban.
 */
export function findStreamBan(
  username: string,
  targetKey?: string,
  now = Date.now()
): StreamBan | undefined {
  if (!username) return undefined;
  let video: StreamBan | undefined;
  let target: StreamBan | undefined;
  for (const ban of cache) {
    if (ban.username !== username || !isLive(ban, now)) continue;
    if (ban.scope === 'user') {
      if (!banVideoUrl(ban)) return ban;
      video ??= ban;
    } else if (targetKey && ban.targetKey === targetKey) target = ban;
  }
  return video ?? target;
}

type ConfigIdentity = Pick<UserData, 'proxy' | 'services' | 'presets'>;

const configUsernames = new WeakMap<object, string[]>();

/**
 * The AIOSTREAMS_AUTH usernames a configuration streams as, which its streams
 * are counted and banned under: the built-in proxy's credentials and every
 * service or addon carrying an AIOStreams auth token.
 */
export function configStreamUsernames(userData: ConfigIdentity): string[] {
  const known = configUsernames.get(userData);
  if (known) return known;
  const credentials: unknown[] = [];
  if (userData.proxy?.id === BUILTIN_SERVICE)
    credentials.push(userData.proxy.credentials);
  for (const service of userData.services ?? [])
    credentials.push(service.credentials?.aiostreamsAuth);
  for (const preset of userData.presets ?? [])
    credentials.push(preset.options?.aiostreamsAuth);
  const names = [
    ...new Set(
      credentials
        .map((c) =>
          typeof c === 'string' ? parseCredential(c)?.username : undefined
        )
        .filter((name): name is string => !!name)
    ),
  ];
  configUsernames.set(userData, names);
  return names;
}

/**
 * A ban that covers the whole configuration: a `user` ban on one of the
 * usernames it streams as, or on its uuid. A `target` ban blocks one stream
 * and never the configuration. Video bans leave it signed in only when one of
 * them covers a username it streams as, since only those send its streams to
 * the video; a video ban on the uuid alone blocks like any other.
 */
export function findConfigBan(
  uuid: string,
  userData: ConfigIdentity,
  now = Date.now()
): StreamBan | undefined {
  const lowered = uuid.toLowerCase();
  const names = configStreamUsernames(userData);
  const covering = cache.filter(
    (ban) =>
      ban.scope === 'user' &&
      isLive(ban, now) &&
      (ban.username.toLowerCase() === lowered || names.includes(ban.username))
  );
  const plain = covering.find((ban) => !banVideoUrl(ban));
  if (plain) return plain;
  return covering.some((ban) => names.includes(ban.username))
    ? undefined
    : covering[0];
}

export interface CreateStreamBanInput {
  scope: StreamBanScope;
  username: string;
  /** Required for `scope: 'target'`. */
  targetKey?: string;
  reason?: string;
  createdBy?: string;
  /** Duration from now; omit for a ban that holds until lifted. */
  durationMs?: number;
}

export async function createStreamBan(
  input: CreateStreamBanInput
): Promise<StreamBan> {
  if (input.scope === 'target' && !input.targetKey) {
    throw new Error('a target ban needs a targetKey');
  }
  if (!input.username) {
    throw new Error('cannot ban an unidentified user');
  }
  const now = Date.now();
  const ban: StreamBan = {
    id: randomUUID(),
    scope: input.scope,
    username: input.username,
    targetKey: input.scope === 'target' ? input.targetKey : undefined,
    reason: input.reason,
    createdAt: now,
    createdBy: input.createdBy,
    expiresAt: input.durationMs ? now + input.durationMs : undefined,
  };
  await StreamSessionRepository.addBan(ban);
  cache = [ban, ...cache];
  logger.info(
    {
      scope: ban.scope,
      username: ban.username,
      targetKey: ban.targetKey,
      expiresAt: ban.expiresAt,
    },
    'stream ban created'
  );
  return ban;
}

export async function liftStreamBan(id: string): Promise<boolean> {
  const removed = await StreamSessionRepository.removeBan(id);
  if (removed) {
    cache = cache.filter((b) => b.id !== id);
    logger.info({ id }, 'stream ban lifted');
  }
  return removed;
}

/** Currently-effective bans, newest first. */
export function listStreamBans(now = Date.now()): StreamBan[] {
  return cache.filter((b) => isLive(b, now));
}

export type { StreamBan, StreamBanScope };
