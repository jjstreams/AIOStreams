import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({
  bans: [] as Array<Record<string, unknown>>,
  listBans: (): Promise<Array<Record<string, unknown>>> =>
    Promise.resolve(state.bans),
  addBan: (): Promise<void> => Promise.resolve(),
  banVideo: {
    url: 'https://example.test/ban/{level}.mp4' as string | null,
    reasonPrefix: 'jjstreams-sharing-',
  },
}));
vi.mock('../utils/index.js', () => ({
  appConfig: {
    streams: {
      connectionLimits: {},
      get banVideo() {
        return state.banVideo;
      },
    },
  },
}));
vi.mock('../config/schema/streams.js', () => ({
  PER_USER_LIMIT_KEY: '*',
  GLOBAL_LIMIT_KEY: '**',
}));
vi.mock('../logging/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));
vi.mock('../db/repositories/stream-sessions.js', () => ({
  StreamSessionRepository: {
    listBans: () => state.listBans(),
    addBan: () => state.addBan(),
    removeBan: async () => true,
  },
}));
vi.mock('../utils/constants.js', () => ({
  AIOSTREAMS_SERVICE: 'aiostreams',
  BUILTIN_SERVICE: 'builtin',
  QBITTORRENT_SERVICE: 'qbittorrent',
}));
vi.mock('../utils/auth.js', () => ({
  parseCredential: (value: string) => ({ username: value.split(':')[0] }),
}));
vi.mock('./bandwidth.js', () => ({
  globalBandwidthLimit: () => 0,
  userBandwidthLimit: () => 0,
}));
import {
  banVideoUrl,
  createStreamBan,
  findConfigBan,
  findStreamBan,
  freshStreamBan,
  freshStreamBans,
  liftStreamBan,
  refreshStreamBans,
  streamBanVideo,
} from './bans.js';
import { checkAdmission } from './limits.js';

const NOW = 1_000_000;
type ConfigIdentity = Parameters<typeof findConfigBan>[1];
const userData = {
  proxy: { enabled: true, id: 'builtin', credentials: 'viewer:secret' },
} as unknown as ConfigIdentity;

function ban(fields: Record<string, unknown>) {
  return { id: String(Math.random()), createdAt: 0, scope: 'user', ...fields };
}

async function load(...bans: Array<Record<string, unknown>>) {
  state.bans = bans;
  await refreshStreamBans();
}

function admit(username = 'viewer') {
  return checkAdmission({
    username,
    targetKey: 't',
    activeSessions: 0,
    globalActiveSessions: 0,
    userBytes: 0,
    globalBytes: 0,
  });
}

beforeEach(() => {
  state.listBans = () => Promise.resolve(state.bans);
  state.addBan = () => Promise.resolve();
  state.banVideo = {
    url: 'https://example.test/ban/{level}.mp4',
    reasonPrefix: 'jjstreams-sharing-',
  };
});

describe('banVideoUrl', () => {
  it('fills the level after the prefix into the URL', () => {
    expect(
      banVideoUrl({ scope: 'user', reason: 'jjstreams-sharing-30m' })
    ).toBe('https://example.test/ban/30m.mp4');
    expect(
      banVideoUrl({ scope: 'user', reason: 'jjstreams-sharing-perm' })
    ).toBe('https://example.test/ban/perm.mp4');
  });

  it('is no video ban for another reason, a bad level or a target ban', () => {
    for (const reason of [
      undefined,
      'subscription blocked in the JJstreams panel',
      'jjstreams-sharing-',
      'jjstreams-sharing-30M',
      'jjstreams-sharing-../x',
      'jjstreams-sharing-12345678901234567',
      'other-jjstreams-sharing-2h',
    ]) {
      expect(banVideoUrl({ scope: 'user', reason })).toBeUndefined();
    }
    expect(
      banVideoUrl({ scope: 'target', reason: 'jjstreams-sharing-2h' })
    ).toBeUndefined();
  });

  it('is off while either setting is empty', () => {
    state.banVideo = { url: null, reasonPrefix: 'jjstreams-sharing-' };
    expect(
      banVideoUrl({ scope: 'user', reason: 'jjstreams-sharing-2h' })
    ).toBeUndefined();
    state.banVideo = {
      url: 'https://example.test/ban/{level}.mp4',
      reasonPrefix: '',
    };
    expect(
      banVideoUrl({ scope: 'user', reason: 'jjstreams-sharing-2h' })
    ).toBeUndefined();
  });
});

describe('admission under a video ban', () => {
  it('refuses as banned and carries the video', async () => {
    await load(
      ban({
        username: 'viewer',
        reason: 'jjstreams-sharing-2h',
        expiresAt: Date.now() + 60_000,
      })
    );
    expect(admit()).toMatchObject({
      ok: false,
      reason: 'banned',
      videoUrl: 'https://example.test/ban/2h.mp4',
    });
  });

  it('carries no video for a plain ban, which also outranks a video ban', async () => {
    await load(
      ban({ username: 'viewer', reason: 'jjstreams-sharing-2h' }),
      ban({
        username: 'viewer',
        reason: 'subscription blocked in the JJstreams panel',
      })
    );
    const verdict = admit();
    expect(verdict).toMatchObject({ ok: false, reason: 'banned' });
    expect(verdict.videoUrl).toBeUndefined();
  });

  it('admits once the video ban has expired', async () => {
    await load(
      ban({
        username: 'viewer',
        reason: 'jjstreams-sharing-30m',
        expiresAt: Date.now() - 1,
      })
    );
    expect(admit().ok).toBe(true);
    expect(findStreamBan('viewer')).toBeUndefined();
  });
});

describe('streamBanVideo', () => {
  it('names the video for a video-banned user only', async () => {
    await load(
      ban({ username: 'viewer', reason: 'jjstreams-sharing-12h' }),
      ban({
        username: 'blocked',
        reason: 'subscription blocked in the JJstreams panel',
      })
    );
    expect(await streamBanVideo('viewer')).toBe(
      'https://example.test/ban/12h.mp4'
    );
    expect(await streamBanVideo('blocked')).toBeUndefined();
    expect(await streamBanVideo('someone')).toBeUndefined();
    expect(await streamBanVideo('')).toBeUndefined();
  });

  it('is off while video bans are not configured', async () => {
    await load(ban({ username: 'viewer', reason: 'jjstreams-sharing-12h' }));
    state.banVideo = { url: null, reasonPrefix: 'jjstreams-sharing-' };
    expect(await streamBanVideo('viewer')).toBeUndefined();
  });
});

describe('findConfigBan', () => {
  it('blocks the configuration under a video ban on its uuid alone', async () => {
    await load(ban({ username: 'cfg-uuid', reason: 'jjstreams-sharing-7d' }));
    expect(findConfigBan('cfg-uuid', userData, NOW)).toBeDefined();
  });

  it('leaves the configuration alone under a video ban', async () => {
    await load(
      ban({ username: 'viewer', reason: 'jjstreams-sharing-7d' }),
      ban({ username: 'cfg-uuid', reason: 'jjstreams-sharing-7d' })
    );
    expect(findConfigBan('cfg-uuid', userData, NOW)).toBeUndefined();
  });

  it('still blocks it under any other user ban', async () => {
    await load(
      ban({
        username: 'viewer',
        reason: 'subscription blocked in the JJstreams panel',
      })
    );
    expect(findConfigBan('cfg-uuid', userData, NOW)).toBeDefined();
    await load(ban({ username: 'cfg-uuid' }));
    expect(findConfigBan('cfg-uuid', userData, NOW)).toBeDefined();
  });

  it('blocks it under a sharing ban while video bans are off', async () => {
    state.banVideo = { url: null, reasonPrefix: 'jjstreams-sharing-' };
    await load(ban({ username: 'viewer', reason: 'jjstreams-sharing-7d' }));
    expect(findConfigBan('cfg-uuid', userData, NOW)).toBeDefined();
  });
});

describe('findConfigBan with streams outside the video', () => {
  const videoBanned = (username: string) =>
    ban({ username, reason: 'jjstreams-sharing-7d' });

  it('blocks it when the proxy carries only some addons or services', async () => {
    await load(videoBanned('viewer'));
    for (const proxy of [
      { proxiedServices: ['realdebrid'] },
      { proxiedAddons: ['other-1'] },
      { enabled: false },
    ]) {
      const partial = {
        proxy: { ...userData.proxy, ...proxy },
        presets: [{ instanceId: 'torrentio-1', enabled: true, options: {} }],
      } as unknown as ConfigIdentity;
      expect(findConfigBan('cfg-uuid', partial, NOW)).toBeDefined();
    }
  });

  it('leaves it signed in when the proxied lists name every addon and service', async () => {
    await load(videoBanned('viewer'));
    const full = {
      proxy: {
        ...userData.proxy,
        proxiedAddons: ['torrentio-1'],
        proxiedServices: ['realdebrid', 'none'],
      },
      presets: [
        { instanceId: 'torrentio-1', enabled: true, options: {} },
        { instanceId: 'off-1', enabled: false, options: {} },
      ],
      services: [
        { id: 'realdebrid', enabled: true, credentials: {} },
        { id: 'torbox', enabled: false, credentials: {} },
        { id: 'aiostreams', enabled: true, credentials: {} },
        { id: 'qbittorrent', enabled: true, credentials: {} },
      ],
    } as unknown as ConfigIdentity;
    expect(findConfigBan('cfg-uuid', full, NOW)).toBeUndefined();
    for (const proxy of [
      { proxiedServices: ['realdebrid'] },
      { proxiedAddons: ['other-1'] },
    ]) {
      const missing = {
        ...full,
        proxy: { ...full.proxy, ...proxy },
      } as unknown as ConfigIdentity;
      expect(findConfigBan('cfg-uuid', missing, NOW)).toBeDefined();
    }
  });

  it('blocks it while one of its usernames has no video ban', async () => {
    const twoNames = {
      ...userData,
      services: [
        { id: 'aiostreams', credentials: { aiostreamsAuth: 'nzbuser:secret' } },
      ],
    } as unknown as ConfigIdentity;
    await load(videoBanned('viewer'));
    expect(findConfigBan('cfg-uuid', twoNames, NOW)).toBeDefined();
    await load(videoBanned('viewer'), videoBanned('nzbuser'));
    expect(findConfigBan('cfg-uuid', twoNames, NOW)).toBeUndefined();
  });
});

describe('the cached ban list', () => {
  it('keeps a ban created while an older read was still running', async () => {
    await load();
    let resolveRead!: (bans: Array<Record<string, unknown>>) => void;
    state.listBans = () => new Promise((resolve) => (resolveRead = resolve));
    const read = refreshStreamBans();
    await createStreamBan({
      scope: 'user',
      username: 'viewer',
      reason: 'jjstreams-sharing-2h',
    });
    resolveRead([]);
    await read;
    expect(findStreamBan('viewer')).toBeDefined();
    // The stale read is dropped, so the next check reads again.
    state.listBans = () => Promise.resolve(state.bans);
    state.bans = [];
    await freshStreamBans(10_000);
    expect(findStreamBan('viewer')).toBeUndefined();
  });

  it('keeps a ban whose write was still landing when a read started', async () => {
    await load();
    let landBan!: () => void;
    state.addBan = () => new Promise<void>((resolve) => (landBan = resolve));
    const created = createStreamBan({
      scope: 'user',
      username: 'viewer',
      reason: 'jjstreams-sharing-2h',
    });
    let resolveRead!: (bans: Array<Record<string, unknown>>) => void;
    state.listBans = () => new Promise((resolve) => (resolveRead = resolve));
    const read = refreshStreamBans();
    landBan();
    await created;
    // The read ran before the write committed, so it lacks the ban.
    resolveRead([]);
    await read;
    expect(findStreamBan('viewer')).toBeDefined();
  });

  it('gives up on a hung read and keeps the last list', async () => {
    await load(ban({ username: 'viewer' }));
    vi.useFakeTimers({ now: Date.now() + 11_000 });
    try {
      state.listBans = () => new Promise(() => undefined);
      const read = refreshStreamBans();
      await vi.advanceTimersByTimeAsync(5_000);
      await read;
      expect(findStreamBan('viewer')).toBeDefined();
      // Past the staleness window a new read starts instead of reusing it.
      state.listBans = () => Promise.resolve([]);
      vi.setSystemTime(Date.now() + 11_000);
      await freshStreamBans(10_000);
      expect(findStreamBan('viewer')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a lift made while an older read was still running', async () => {
    await load();
    const created = await createStreamBan({
      scope: 'user',
      username: 'viewer',
    });
    let resolveRead!: (bans: Array<Record<string, unknown>>) => void;
    state.listBans = () => new Promise((resolve) => (resolveRead = resolve));
    const read = refreshStreamBans();
    await liftStreamBan(created.id);
    resolveRead([created as unknown as Record<string, unknown>]);
    await read;
    expect(findStreamBan('viewer')).toBeUndefined();
  });

  it('lets concurrent checks wait for the same reread', async () => {
    await load();
    vi.useFakeTimers({ now: Date.now() + 11_000 });
    try {
      let reads = 0;
      let resolveRead!: (bans: Array<Record<string, unknown>>) => void;
      state.listBans = () => {
        reads++;
        return new Promise((resolve) => (resolveRead = resolve));
      };
      const first = streamBanVideo('viewer');
      const second = streamBanVideo('viewer');
      await vi.advanceTimersByTimeAsync(0);
      resolveRead([
        ban({ username: 'viewer', reason: 'jjstreams-sharing-2h' }),
      ]);
      expect(await first).toBe('https://example.test/ban/2h.mp4');
      expect(await second).toBe('https://example.test/ban/2h.mp4');
      expect(reads).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for a reread the flush started instead of skipping it', async () => {
    await load();
    let resolveRead!: (bans: Array<Record<string, unknown>>) => void;
    state.listBans = () => new Promise((resolve) => (resolveRead = resolve));
    const flush = refreshStreamBans();
    const video = streamBanVideo('viewer');
    const covering = freshStreamBan('viewer');
    resolveRead([ban({ username: 'viewer', reason: 'jjstreams-sharing-2h' })]);
    await flush;
    expect(await video).toBe('https://example.test/ban/2h.mp4');
    expect((await covering)?.reason).toBe('jjstreams-sharing-2h');
  });

  it('decides on the cached list when a reread is slow', async () => {
    await load(ban({ username: 'viewer', reason: 'jjstreams-sharing-2h' }));
    vi.useFakeTimers({ now: Date.now() + 11_000 });
    try {
      let resolveRead!: (bans: Array<Record<string, unknown>>) => void;
      state.listBans = () => new Promise((resolve) => (resolveRead = resolve));
      const video = streamBanVideo('viewer');
      await vi.advanceTimersByTimeAsync(500);
      expect(await video).toBe('https://example.test/ban/2h.mp4');
      resolveRead([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
