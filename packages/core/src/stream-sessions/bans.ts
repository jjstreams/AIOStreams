import { randomUUID } from 'node:crypto';
import {
  StreamSessionRepository,
  type StreamBan,
  type StreamBanScope,
} from '../db/repositories/stream-sessions.js';
import type { UserData } from '../db/schemas.js';
import { createLogger } from '../logging/logger.js';
import { appConfig } from '../utils/index.js';
import {
  AIOSTREAMS_SERVICE,
  BUILTIN_SERVICE,
  QBITTORRENT_SERVICE,
} from '../utils/constants.js';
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
/**
 * Counts this replica's own ban writes, bumped as each starts and again once
 * it has landed, so a read that overlapped one in any way is not allowed to
 * overwrite the ban it added or lifted.
 */
let localWrites = 0;

/**
 * How long a read of the ban list may take before it counts as failed. Kept
 * below the ten-second staleness window, so a hung query is given up on before
 * the next check would wait on it again.
 */
const BAN_READ_TIMEOUT_MS = 5_000;

/** The ban list from the DB, or a rejection once the read takes too long. */
function listBansWithin(ms: number): Promise<StreamBan[]> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    StreamSessionRepository.listBans(),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`ban list read timed out after ${ms}ms`)),
        ms
      );
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Replace the cached ban list from the DB. A call made while a read is
 * already running joins that read instead of starting a second one.
 */
export function refreshStreamBans(): Promise<void> {
  refreshing ??= readStreamBans().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function readStreamBans(): Promise<void> {
  refreshedAt = Date.now();
  const writesBefore = localWrites;
  try {
    const bans = await listBansWithin(BAN_READ_TIMEOUT_MS);
    if (localWrites !== writesBefore) {
      // The read may predate that write; keep the cache and reread next time.
      refreshedAt = 0;
      return;
    }
    cache = bans;
  } catch (err) {
    logger.warn(
      { err },
      'failed to refresh stream bans; keeping last snapshot'
    );
  }
}

/**
 * Rereads the list when it is older than `maxAgeMs`, for checks outside the
 * stream flush, which refreshes an idle replica only once a minute. A read
 * that is still running, whoever started it, is waited for rather than
 * skipped, so no caller decides on the list that read is replacing.
 */
export async function freshStreamBans(maxAgeMs: number): Promise<void> {
  if (refreshing) return refreshing;
  if (Date.now() - refreshedAt <= maxAgeMs) return;
  await refreshStreamBans();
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
 * How long a stream request waits for that reread before deciding on the
 * cached list. Every user's playback passes this check, so a slow ban query
 * must not hold up their starts and seeks; the read still finishes in the
 * background for the next request.
 */
const BAN_VIDEO_REFRESH_WAIT_MS = 500;

/**
 * Rereads a ban list older than ten seconds, or waits for a read already
 * running, for at most half a second. A ban written on another replica
 * therefore decides a stream request here at most ten seconds plus that half
 * second after it was written, unless the read itself takes longer, in which
 * case the request decides on the previous list and the read lands for the
 * next one.
 */
async function freshStreamBansBriefly(): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    freshStreamBans(BAN_VIDEO_MAX_AGE_MS),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, BAN_VIDEO_REFRESH_WAIT_MS);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * The video for this user's refused streams, or undefined. Checked before any
 * stream is opened, on a list kept as fresh as `freshStreamBansBriefly`
 * allows, so a new ban reaches an idle replica as fast as a Jellyfin check
 * does.
 */
export async function streamBanVideo(
  username: string
): Promise<string | undefined> {
  const { url, reasonPrefix } = appConfig.streams.banVideo;
  if (!username || !url || !reasonPrefix) return undefined;
  await freshStreamBansBriefly();
  const ban = findStreamBan(username);
  return ban ? banVideoUrl(ban) : undefined;
}

/**
 * The ban covering this user and target on a list kept as fresh as
 * `freshStreamBansBriefly` allows, for a request that has been waiting since
 * admission, such as a proxy retry.
 */
export async function freshStreamBan(
  username: string,
  targetKey?: string
): Promise<StreamBan | undefined> {
  if (!username) return undefined;
  await freshStreamBansBriefly();
  return findStreamBan(username, targetKey);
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
 * Whether the built-in proxy carries every stream this configuration plays,
 * apart from this instance's own usenet, torrent and qBittorrent streams, which
 * are checked under their own owner as they are served. Only those two paths
 * send a refused stream to the ban video; a
 * stream from an addon or service outside the proxied set goes straight to
 * the player.
 */
function proxiesEveryStream(userData: ConfigIdentity): boolean {
  const proxy = userData.proxy;
  if (!proxy?.enabled || proxy.id !== BUILTIN_SERVICE) return false;
  // An empty list proxies everything; a filled one must name every enabled
  // addon, and every enabled service plus `none` for streams without one.
  const addons = proxy.proxiedAddons ?? [];
  const services = proxy.proxiedServices ?? [];
  const everyAddon =
    addons.length === 0 ||
    (userData.presets ?? [])
      .filter((preset) => preset.enabled)
      .every((preset) => addons.includes(preset.instanceId));
  const everyService =
    services.length === 0 ||
    (services.includes('none') &&
      (userData.services ?? [])
        .filter(
          (service) =>
            service.enabled !== false &&
            service.id !== AIOSTREAMS_SERVICE &&
            service.id !== QBITTORRENT_SERVICE
        )
        .every((service) => services.includes(service.id)));
  return everyAddon && everyService;
}

/**
 * A ban that covers the whole configuration: a `user` ban on one of the
 * usernames it streams as, or on its uuid. A `target` ban blocks one stream
 * and never the configuration. Video bans leave it signed in only when every
 * username it streams as is under one and the built-in proxy carries all its
 * streams, so each stream it plays reaches the video. Otherwise a video ban
 * blocks it like any other, so none of its streams play.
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
  if (covering.length === 0) return undefined;
  const everyNameVideoBanned =
    names.length > 0 &&
    names.every((name) => covering.some((ban) => ban.username === name));
  return everyNameVideoBanned && proxiesEveryStream(userData)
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
  localWrites++;
  try {
    await StreamSessionRepository.addBan(ban);
  } finally {
    localWrites++;
  }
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
  localWrites++;
  let removed: boolean;
  try {
    removed = await StreamSessionRepository.removeBan(id);
  } finally {
    localWrites++;
  }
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
