import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/*
 * Video bans on the playback routes, through the real app against a throwaway
 * SQLite database: every way a player can ask for bytes gets the video.
 */
const dbFile = vi.hoisted(() => {
  const env = process.env as Record<string, string | undefined>;
  const file = `${env.TMPDIR ?? '/tmp'}/aiostreams-ban-video-${process.pid}-${Date.now()}.sqlite`;
  env.NODE_ENV = 'test';
  env.SECRET_KEY = '0'.repeat(64);
  env.BASE_URL = 'http://localhost:3000';
  env.LOG_LEVEL = 'error';
  env.DATABASE_URI = `sqlite://${file}`;
  env.DISABLE_RATE_LIMITS = 'true';
  env.AIOSTREAMS_AUTH =
    'banned:secret,blocked:secret,viewer:secret,remote:secret,nzbuser:secret,retrier:secret';
  env.BAN_VIDEO_URL = 'https://example.test/ban/{level}.mp4';
  env.BAN_VIDEO_REASON_PREFIX = 'jjstreams-sharing-';
  return file;
});

import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  createStreamBan,
  encodeQbittorrentCredential,
  encodeQbittorrentStreamToken,
  encodeTorrentStreamToken,
  encodeUsenetStreamToken,
  encryptString,
  initDb,
  initialiseConfig,
  liftStreamBan,
  settingsStore,
  StreamSessionRepository,
  type UserData,
} from '@aiostreams/core';

const VIDEO = 'https://example.test/ban/2h.mp4';
const LIMIT_VIDEO = '/static/content_proxy_limit_reached.mp4';

let server: Server;
let upstream: Server;
let base = '';
let upstreamUrl = '';
let upstreamHits = 0;
let onRetryPath: (() => Promise<void>) | undefined;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
  await initDb(process.env.DATABASE_URI!);
  await initialiseConfig();
  const { default: app } = await import('../../app.js');
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  upstream = createServer((req, res) => {
    upstreamHits += 1;
    if (req.url === '/retry.mp4' && onRetryPath) {
      const before = onRetryPath;
      onRetryPath = undefined;
      void before().then(() => {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('{"error": "Channel is stopping, retry shortly"}');
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': '4' });
    res.end('data');
  }).listen(0);
  await new Promise<void>((resolve) => upstream.once('listening', resolve));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/movie.mp4`;
});

afterAll(async () => {
  vi.useRealTimers();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await new Promise<void>((resolve) => upstream?.close(() => resolve()));
  await rm(dbFile, { force: true });
});

function encrypted(value: unknown): string {
  const enc = encryptString(JSON.stringify(value));
  if (!enc.success || !enc.data) throw new Error('fixture encryption failed');
  return enc.data;
}

function proxyPath(
  username: string,
  type: 'stream' | 'nzb' = 'stream',
  url = upstreamUrl
) {
  const auth = encrypted({ username, password: 'secret' });
  const data = encrypted({ url, type });
  return `/api/v1/proxy/e.${auth}.${data}/movie.mp4`;
}

function usenetPath(owner: string, download = false) {
  const token = encodeUsenetStreamToken({
    nzb: 'http://127.0.0.1:9/release.nzb',
    hash: `hash-${owner}`,
    filename: 'movie.mkv',
    owner,
  });
  return `/api/v1/usenet/stream/${token}/movie.mkv${download ? '?download' : ''}`;
}

const HASH = 'a'.repeat(40);
const STATIC_FORBIDDEN = '/static/403.mp4';

function engineUsenetPath(owner: string) {
  return usenetPath(owner).replace('/usenet/', '/engine/');
}

function torrentPath(owner: string) {
  const token = encodeTorrentStreamToken({
    hash: HASH,
    fileIndex: 0,
    filename: 'movie.mkv',
    owner,
  });
  return `/api/v1/engine/stream/${token}/movie.mkv`;
}

function qbittorrentPath(owner: string, uuid?: string) {
  const credential = encodeQbittorrentCredential(
    { url: 'http://127.0.0.1:9', username: 'admin', password: 'secret' },
    {
      uuid,
      proxy: { enabled: true, id: 'builtin', credentials: `${owner}:secret` },
    } as unknown as UserData
  );
  return qbittorrentPathOf(credential);
}

function qbittorrentPathOf(credential: string) {
  const token = encodeQbittorrentStreamToken({
    credential,
    hash: HASH,
    fileIndex: 0,
    filename: 'movie.mkv',
  });
  return `/api/v1/engine/stream/${token}/movie.mkv`;
}

async function request(path: string, method = 'GET') {
  const res = await fetch(`${base}${path}`, { method, redirect: 'manual' });
  await res.arrayBuffer().catch(() => undefined);
  return { status: res.status, location: res.headers.get('location') };
}

function videoBan(username: string) {
  return createStreamBan({
    scope: 'user',
    username,
    reason: 'jjstreams-sharing-2h',
    durationMs: 60 * 60_000,
  });
}

describe('the built-in proxy under a video ban', () => {
  it('sends GET and HEAD to the video', async () => {
    await videoBan('banned');
    const hits = upstreamHits;
    for (const method of ['GET', 'HEAD']) {
      expect(await request(proxyPath('banned'), method)).toEqual({
        status: 302,
        location: VIDEO,
      });
    }
    expect(upstreamHits).toBe(hits);
  });

  it('refuses an NZB fetch outright, since a downloader cannot play the video', async () => {
    await videoBan('banned');
    const hits = upstreamHits;
    for (const method of ['GET', 'HEAD']) {
      expect(await request(proxyPath('banned', 'nzb'), method)).toEqual({
        status: 403,
        location: null,
      });
    }
    expect(upstreamHits).toBe(hits);
  });

  it('leaves a plain ban as it was: the limit video on GET, upstream on HEAD', async () => {
    await createStreamBan({
      scope: 'user',
      username: 'blocked',
      reason: 'subscription blocked in the JJstreams panel',
    });
    expect(await request(proxyPath('blocked'))).toEqual({
      status: 302,
      location: LIMIT_VIDEO,
    });
    const hits = upstreamHits;
    const head = await request(proxyPath('blocked'), 'HEAD');
    expect(head.location).not.toBe(VIDEO);
    expect(upstreamHits).toBe(hits + 1);
  });

  it('refuses every other method before the upstream, banned or not', async () => {
    await videoBan('banned');
    const hits = upstreamHits;
    for (const username of ['banned', 'viewer']) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const res = await fetch(`${base}${proxyPath(username)}`, {
          method,
          body: method === 'DELETE' ? undefined : 'x',
          redirect: 'manual',
        });
        expect(res.status).toBe(405);
        expect(res.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
        expect(await res.text()).toBe('');
      }
    }
    expect(await request(proxyPath('banned'), 'OPTIONS')).toEqual({
      status: 204,
      location: null,
    });
    expect(upstreamHits).toBe(hits);
  });

  it('checks the ban again before retrying an upstream that is stopping', async () => {
    const retryUrl = upstreamUrl.replace('/movie.mp4', '/retry.mp4');
    let banId = '';
    onRetryPath = async () => {
      banId = (await videoBan('retrier')).id;
    };
    const hits = upstreamHits;
    expect(await request(proxyPath('retrier', 'stream', retryUrl))).toEqual({
      status: 302,
      location: VIDEO,
    });
    expect(upstreamHits).toBe(hits + 1);
    await liftStreamBan(banId);
  });

  it('serves an unbanned user', async () => {
    const res = await request(proxyPath('viewer'));
    expect(res.status).toBe(200);
  });

  it('applies a ban set on another replica within seconds', async () => {
    expect((await request(proxyPath('remote'))).status).toBe(200);
    const remote = {
      id: randomUUID(),
      scope: 'user' as const,
      username: 'remote',
      reason: 'jjstreams-sharing-2h',
      createdAt: Date.now(),
    };
    await StreamSessionRepository.addBan(remote);
    vi.setSystemTime(Date.now() + 11_000);
    expect(await request(proxyPath('remote'))).toEqual({
      status: 302,
      location: VIDEO,
    });
    await StreamSessionRepository.removeBan(remote.id);
  });
});

describe('the usenet engine under a video ban', () => {
  it('sends a play and a download to the video, before any other refusal', async () => {
    await videoBan('nzbuser');
    expect(await request(usenetPath('nzbuser'))).toEqual({
      status: 302,
      location: VIDEO,
    });
    expect(await request(usenetPath('nzbuser', true))).toEqual({
      status: 302,
      location: VIDEO,
    });
  });

  it('leaves an unbanned user to the usual errors', async () => {
    // No usenet provider is configured here, so the engine refuses on its own.
    const res = await request(usenetPath('viewer'));
    expect(res.status).toBe(302);
    expect(res.location).not.toBe(VIDEO);
    expect((await request(usenetPath('viewer', true))).status).not.toBe(302);
  });
});

const ENGINE_PATHS = [
  ['usenet', engineUsenetPath],
  ['torrent', torrentPath],
  ['qBittorrent', qbittorrentPath],
] as const;

describe.each([false, true])('the engine route, hand-off %s', (handOff) => {
  beforeAll(async () => {
    process.env.ENGINE_HAND_OFF = String(handOff);
    await settingsStore.reload();
  });
  afterAll(async () => {
    delete process.env.ENGINE_HAND_OFF;
    await settingsStore.reload();
  });

  it.each(ENGINE_PATHS)(
    'sends a video-banned %s stream to the video, played, probed or downloaded',
    async (_kind, pathFor) => {
      await videoBan('enginevideo');
      const path = pathFor('enginevideo');
      for (const [url, method] of [
        [path, 'GET'],
        [path, 'HEAD'],
        [`${path}?download`, 'GET'],
      ]) {
        expect(await request(url, method)).toEqual({
          status: 302,
          location: VIDEO,
        });
      }
    }
  );

  it.each(ENGINE_PATHS.slice(1))(
    'refuses a plainly banned %s stream',
    async (_kind, pathFor) => {
      await createStreamBan({
        scope: 'user',
        username: 'engineblocked',
        reason: 'blocked',
      });
      const path = pathFor('engineblocked');
      expect(await request(path)).toEqual({
        status: 302,
        location: STATIC_FORBIDDEN,
      });
      expect((await request(`${path}?download`)).status).toBe(403);
    }
  );

  it.each(ENGINE_PATHS)(
    'leaves an unbanned %s stream to the usual errors',
    async (_kind, pathFor) => {
      const res = await request(pathFor('viewer'));
      expect(res.status).toBe(302);
      expect(res.location).not.toBe(VIDEO);
      expect(res.location).not.toBe(STATIC_FORBIDDEN);
    }
  );

  it('refuses a qBittorrent stream when its configuration is banned', async () => {
    const uuid = randomUUID();
    const path = qbittorrentPath('viewer', uuid.toUpperCase());
    const { id } = await createStreamBan({
      scope: 'user',
      username: uuid,
      reason: 'blocked',
    });
    expect((await request(path)).location).toBe(STATIC_FORBIDDEN);
    await liftStreamBan(id);
    await videoBan(uuid);
    expect((await request(path)).location).toBe(VIDEO);
  });

  it('refuses a qBittorrent stream whose credential names nobody', async () => {
    const credential = Buffer.from(
      JSON.stringify({
        url: 'http://127.0.0.1:9',
        username: 'admin',
        password: 'secret',
      })
    ).toString('base64url');
    expect((await request(qbittorrentPathOf(credential))).location).toBe(
      STATIC_FORBIDDEN
    );
  });
});
