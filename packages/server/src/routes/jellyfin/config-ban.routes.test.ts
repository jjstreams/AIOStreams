import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/*
 * A stream ban covering a whole configuration, tested through the real app
 * against a throwaway SQLite database: its tokens and its sign-ins.
 */
const dbFile = vi.hoisted(() => {
  const env = process.env as Record<string, string | undefined>;
  const file = `${env.TMPDIR ?? '/tmp'}/aiostreams-ban-${process.pid}-${Date.now()}.sqlite`;
  env.NODE_ENV = 'test';
  env.SECRET_KEY = '0'.repeat(64);
  // Vite sets BASE_URL to '/', which the environment check refuses.
  env.BASE_URL = 'http://localhost:3000';
  env.LOG_LEVEL = 'error';
  env.DATABASE_URI = `sqlite://${file}`;
  env.DISABLE_RATE_LIMITS = 'true';
  env.JELLYFIN_PIN_SIGN_IN = 'true';
  env.JELLYFIN_PIN_MIN_LENGTH = '4';
  env.BAN_VIDEO_URL = 'https://example.test/ban/{level}.mp4';
  env.BAN_VIDEO_REASON_PREFIX = 'jjstreams-sharing-';
  // The stream users newAccount hands out, so their proxy configs validate.
  env.AIOSTREAMS_AUTH = Array.from(
    { length: 50 },
    (_, i) => `viewer${i + 1}:secret`
  ).join(',');
  return file;
});

import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  createStreamBan,
  encryptString,
  initDb,
  initialiseConfig,
  liftStreamBan,
  personaUserId,
  quickConnectInitiate,
  StreamSessionRepository,
  UserRepository,
  type ClientInfo,
  type StreamBan,
  type UserData,
} from '@aiostreams/core';
import { userForToken } from './context.js';

const PASSWORD = 'correct horse battery';
const OWNER_PIN = '4821';

let server: Server;
let base = '';

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
  await initDb(process.env.DATABASE_URI!);
  await initialiseConfig();
  const { default: app } = await import('../../app.js');
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  vi.useRealTimers();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await rm(dbFile, { force: true });
});

let accounts = 0;

interface Account {
  uuid: string;
  address: string;
  /** The AIOSTREAMS_AUTH user its streams are counted under. */
  streamUser: string;
}

/** A configuration whose built-in proxy streams as a user of its own. */
async function newAccount(
  proxy: Record<string, unknown> = {}
): Promise<Account> {
  accounts += 1;
  const address = `o${String(accounts).padStart(9, '0')}`;
  const streamUser = `viewer${accounts}`;
  const config = {
    addonName: 'Household',
    presets: [],
    formatter: { id: 'gdrive' },
    sortCriteria: { global: [] },
    proxy: {
      enabled: true,
      id: 'builtin',
      credentials: `${streamUser}:secret`,
      ...proxy,
    },
    jellyfin: { primary: { name: 'Owner', lock: OWNER_PIN, address } },
  } as unknown as UserData;
  const { uuid } = await UserRepository.createUser(config, PASSWORD);
  return { uuid, address, streamUser };
}

let devices = 0;
function authHeader(token?: string): string {
  devices += 1;
  return `MediaBrowser Client="Test", Device="Test", DeviceId="device-${devices}", Version="1"${token ? `, Token="${token}"` : ''}`;
}

async function call(
  path: string,
  init: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {}
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? (init.body ? 'POST' : 'GET'),
    headers: {
      'Content-Type': 'application/json',
      'X-Emby-Authorization': authHeader(init.token),
      ...init.headers,
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body };
}

function passwordSignIn(account: Account) {
  return call('/jellyfin/Users/AuthenticateByName', {
    body: { Username: account.uuid, Pw: `${PASSWORD}/${OWNER_PIN}` },
  });
}

async function signedIn(account: Account): Promise<string> {
  const res = await passwordSignIn(account);
  expect(res.status).toBe(200);
  return res.body.AccessToken as string;
}

/** The sign-in picker address, which carries the encrypted password. */
function picker(account: Account): string {
  const enc = encryptString(PASSWORD);
  return `/jellyfin/${account.uuid}/${enc.data}`;
}

function basic(account: Account): Record<string, string> {
  return {
    Authorization: `Basic ${Buffer.from(`${account.uuid}:${PASSWORD}`).toString('base64')}`,
  };
}

function ban(account: Account, scope: 'user' | 'target' = 'user') {
  return createStreamBan({
    scope,
    username: account.streamUser,
    targetKey: scope === 'target' ? 'some-target' : undefined,
  });
}

function pending(deviceId: string) {
  return quickConnectInitiate({
    deviceId,
    device: 'TV',
    name: 'Test',
    version: '1',
  } as ClientInfo);
}

describe('a configuration under a user ban', () => {
  it('refuses its tokens, and takes the same tokens back once lifted', async () => {
    const account = await newAccount();
    const token = await signedIn(account);
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(200);

    const active = await ban(account);
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(401);
    // On its own address and on the uuid mount alike.
    expect(
      (await call(`/jellyfin/p/${account.address}/Users/Me`, { token })).status
    ).toBe(401);
    // Sockets and watch parties resolve tokens the same way.
    expect(await userForToken(token)).toBeNull();

    await liftStreamBan(active.id);
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(200);
    expect(await userForToken(token)).not.toBeNull();
  });

  it('refuses every sign-in', async () => {
    const account = await newAccount();
    const token = await signedIn(account);
    // Approved before the ban, signed in after it.
    const before = await pending('tv-before');
    expect(
      (
        await call(`/jellyfin/QuickConnect/Authorize?code=${before.code}`, {
          method: 'POST',
          token,
        })
      ).body
    ).toBe(true);
    const later = await pending('tv-later');
    const active = await ban(account);

    const byPassword = await passwordSignIn(account);
    expect(byPassword.status).toBe(401);
    expect(byPassword.body.Message).toBe('This account is blocked');
    const byPin = await call(
      `/jellyfin/p/${account.address}/Users/AuthenticateByName`,
      { body: { Username: '', Pw: OWNER_PIN } }
    );
    expect(byPin.status).toBe(401);
    // The picker address, which holds the configuration's secret, refuses.
    expect(
      (await call(`${picker(account)}/QuickConnect/Initiate`)).status
    ).toBe(401);
    // A user's own address must not tell it exists, so a code is still
    // handed out there; approving it is what is refused.
    expect(
      (await call(`/jellyfin/p/${account.address}/QuickConnect/Initiate`))
        .status
    ).toBe(200);
    expect(
      (
        await call(`/jellyfin/QuickConnect/Authorize?code=${later.code}`, {
          method: 'POST',
          token,
        })
      ).status
    ).toBe(401);
    expect(
      (
        await call('/jellyfin/Users/AuthenticateWithQuickConnect', {
          body: { Secret: before.secret },
        })
      ).status
    ).toBe(401);
    expect(
      (
        await call('/jellyfin/AIOStreams/Token', {
          token,
          body: { UserId: personaUserId(account.uuid, ''), Pw: OWNER_PIN },
        })
      ).status
    ).toBe(401);
    expect(
      (
        await call('/api/v1/jellyfin/quickconnect/approve', {
          body: { code: later.code, pin: OWNER_PIN },
          headers: basic(account),
        })
      ).status
    ).toBe(401);
    expect(
      (
        await call('/api/v1/jellyfin/web/token', {
          body: { pin: OWNER_PIN },
          headers: basic(account),
        })
      ).status
    ).toBe(401);

    await liftStreamBan(active.id);
    // Each of them works again, so each refusal above was the ban's.
    expect(
      (await call(`${picker(account)}/QuickConnect/Initiate`)).status
    ).toBe(200);
    expect(
      (await call(`/jellyfin/p/${account.address}/QuickConnect/Initiate`))
        .status
    ).toBe(200);
    expect(
      (
        await call('/api/v1/jellyfin/quickconnect/approve', {
          body: { code: later.code, pin: OWNER_PIN },
          headers: basic(account),
        })
      ).status
    ).toBe(200);
    expect(
      (
        await call('/api/v1/jellyfin/web/token', {
          body: { pin: OWNER_PIN },
          headers: basic(account),
        })
      ).status
    ).toBe(200);
    expect(
      (
        await call('/jellyfin/AIOStreams/Token', {
          token,
          body: { UserId: personaUserId(account.uuid, ''), Pw: OWNER_PIN },
        })
      ).status
    ).toBe(200);
    expect((await passwordSignIn(account)).status).toBe(200);
    expect(
      (
        await call(`/jellyfin/p/${account.address}/Users/AuthenticateByName`, {
          body: { Username: '', Pw: OWNER_PIN },
        })
      ).status
    ).toBe(200);
  });

  it('also holds for a ban naming the configuration by uuid', async () => {
    const account = await newAccount();
    const token = await signedIn(account);
    const active = await createStreamBan({
      scope: 'user',
      username: account.uuid,
    });
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(401);
    await liftStreamBan(active.id);
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(200);
  });

  it('ends with the ban when it expires', async () => {
    const account = await newAccount();
    const token = await signedIn(account);
    await createStreamBan({
      scope: 'user',
      username: account.streamUser,
      durationMs: 60_000,
    });
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(401);
    vi.setSystemTime(Date.now() + 61_000);
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(200);
  });
});

describe('bans that do not cover the configuration', () => {
  it('leaves it alone for a ban on one stream or on another user', async () => {
    const account = await newAccount();
    const other = await newAccount();
    const token = await signedIn(account);
    const target = await ban(account, 'target');
    const elsewhere = await ban(other);
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(200);
    expect((await passwordSignIn(account)).status).toBe(200);
    await liftStreamBan(target.id);
    await liftStreamBan(elsewhere.id);
  });
});

describe('a video ban', () => {
  it('keeps the configuration signed in, while another user ban still blocks it', async () => {
    const account = await newAccount();
    const token = await signedIn(account);
    const video = await createStreamBan({
      scope: 'user',
      username: account.streamUser,
      reason: 'jjstreams-sharing-2h',
      durationMs: 60_000,
    });
    const byUuid = await createStreamBan({
      scope: 'user',
      username: account.uuid,
      reason: 'jjstreams-sharing-2h',
      durationMs: 60_000,
    });
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(200);
    expect(await userForToken(token)).not.toBeNull();
    expect((await passwordSignIn(account)).status).toBe(200);
    expect(
      (
        await call(`/jellyfin/p/${account.address}/Users/AuthenticateByName`, {
          body: { Username: '', Pw: OWNER_PIN },
        })
      ).status
    ).toBe(200);

    const plain = await createStreamBan({
      scope: 'user',
      username: account.streamUser,
      reason: 'subscription blocked in the JJstreams panel',
    });
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(401);
    await liftStreamBan(plain.id);
    await liftStreamBan(video.id);
    await liftStreamBan(byUuid.id);
  });
});

describe('a video ban on a configuration the proxy only partly carries', () => {
  it('blocks it like any other ban, since its other streams would still play', async () => {
    const account = await newAccount({ proxiedServices: ['realdebrid'] });
    const token = await signedIn(account);
    const video = await createStreamBan({
      scope: 'user',
      username: account.streamUser,
      reason: 'jjstreams-sharing-2h',
    });
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(401);
    expect((await passwordSignIn(account)).status).toBe(401);
    await liftStreamBan(video.id);
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(200);
  });
});

describe('a video ban on the configuration uuid alone', () => {
  it('blocks it like any other ban, since its streams would still play', async () => {
    const account = await newAccount();
    const token = await signedIn(account);
    const active = await createStreamBan({
      scope: 'user',
      username: account.uuid,
      reason: 'jjstreams-sharing-2h',
    });
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(401);
    expect((await passwordSignIn(account)).status).toBe(401);
    await liftStreamBan(active.id);
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(200);
  });
});

describe('a ban set on another replica', () => {
  it('applies here within seconds, without a stream flush', async () => {
    const account = await newAccount();
    const token = await signedIn(account);
    // Written straight to the database, as the other replica's panel call does.
    const remote: StreamBan = {
      id: randomUUID(),
      scope: 'user',
      username: account.streamUser,
      createdAt: Date.now(),
    };
    await StreamSessionRepository.addBan(remote);
    vi.setSystemTime(Date.now() + 11_000);
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(401);
    await StreamSessionRepository.removeBan(remote.id);
    vi.setSystemTime(Date.now() + 11_000);
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(200);
  });
});
