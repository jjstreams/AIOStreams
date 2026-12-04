import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({
  bans: [] as Array<Record<string, unknown>>,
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
  StreamSessionRepository: { listBans: async () => state.bans },
}));
vi.mock('../utils/constants.js', () => ({ BUILTIN_SERVICE: 'builtin' }));
vi.mock('../utils/auth.js', () => ({
  parseCredential: (value: string) => ({ username: value.split(':')[0] }),
}));
vi.mock('./bandwidth.js', () => ({
  globalBandwidthLimit: () => 0,
  userBandwidthLimit: () => 0,
}));
import {
  banVideoUrl,
  findConfigBan,
  findStreamBan,
  refreshStreamBans,
  streamBanVideo,
} from './bans.js';
import { checkAdmission } from './limits.js';

const NOW = 1_000_000;
const userData = {
  proxy: { id: 'builtin', credentials: 'viewer:secret' },
} as unknown as Parameters<typeof findConfigBan>[1];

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
