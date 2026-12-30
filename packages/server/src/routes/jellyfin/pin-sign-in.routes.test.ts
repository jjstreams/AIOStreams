import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/*
 * Signs in through the real app against a throwaway SQLite database, so the
 * sign-in, the token checks and what a session may see are tested together.
 */
const dbFile = vi.hoisted(() => {
  const env = process.env as Record<string, string | undefined>;
  const file = `${env.TMPDIR ?? '/tmp'}/aiostreams-pin-${process.pid}-${Date.now()}.sqlite`;
  env.NODE_ENV = 'test';
  env.SECRET_KEY = '0'.repeat(64);
  // Vite sets BASE_URL to '/', which the environment check refuses.
  env.BASE_URL = 'http://localhost:3000';
  env.LOG_LEVEL = 'error';
  env.DATABASE_URI = `sqlite://${file}`;
  // The general login limiter only; PIN attempts are always counted.
  env.DISABLE_RATE_LIMITS = 'true';
  env.JELLYFIN_PIN_SIGN_IN = 'true';
  env.JELLYFIN_PIN_MIN_LENGTH = '4';
  return file;
});

import { rm } from 'node:fs/promises';
import {
  Cache,
  encryptString,
  initDb,
  initialiseConfig,
  profileUserId,
  quickConnectInitiate,
  resolveByClient,
  resolveByMediaSource,
  resolveByPlaySession,
  writeClientSession,
  writeMemoPointer,
  writePlaybackMemo,
  settingsStore,
  UserRepository,
  type ClientInfo,
  type PlaybackMemo,
  type UserData,
} from '@aiostreams/core';

const PASSWORD = 'correct horse battery';
const OWNER_PIN = '4821';
const GUEST_PIN = '7310';

let server: Server;
let base = '';

beforeAll(async () => {
  await initDb(process.env.DATABASE_URI!);
  await initialiseConfig();
  const { default: app } = await import('../../app.js');
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await rm(dbFile, { force: true });
});

async function setInstance(env: Record<string, string>): Promise<void> {
  Object.assign(process.env, env);
  await settingsStore.reload();
}

let codes = 0;
/** Ten lowercase letters and digits, unique per call. */
function newCode(prefix: string): string {
  codes += 1;
  return `${prefix}${String(codes).padStart(10 - prefix.length, '0')}`;
}

function configWith(owner: { address?: string }, kidLock?: string): UserData {
  return {
    addonName: 'Household',
    presets: [],
    formatter: { id: 'gdrive' },
    sortCriteria: { global: [] },
    profiles: [
      { id: '', name: 'Owner', lock: OWNER_PIN, ...owner },
      { id: 'kid', name: 'Kid', history: 'own', lock: kidLock },
      {
        id: 'guest',
        name: 'Guest',
        history: 'own',
        hidden: true,
        address: newCode('g'),
        lock: GUEST_PIN,
      },
    ],
  } as unknown as UserData;
}

interface Account {
  uuid: string;
  address: string;
  config: UserData;
}

async function newAccount(kidLock?: string): Promise<Account> {
  const address = newCode('o');
  const config = configWith({ address }, kidLock);
  const { uuid } = await UserRepository.createUser(
    structuredClone(config),
    PASSWORD
  );
  return { uuid, address, config };
}

async function saveConfig(account: Account, config: UserData): Promise<void> {
  // SQLite stamps a save to the second, and a config cached in the same second
  // as the save would look unchanged.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await UserRepository.updateUser(account.uuid, PASSWORD, config);
  // Another replica's view of a saved config is rechecked every 30 seconds.
  vi.setSystemTime(Date.now() + 31_000);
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
    ip?: string;
    headers?: Record<string, string>;
  } = {}
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? (init.body ? 'POST' : 'GET'),
    headers: {
      'Content-Type': 'application/json',
      'X-Emby-Authorization': authHeader(init.token),
      ...(init.ip ? { 'X-Forwarded-For': init.ip } : {}),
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

let ips = 0;
/** A public address per test, so the per-address limit of one does not reach another. */
function newIp(): string {
  ips += 1;
  return `203.0.113.${ips}`;
}

function signIn(
  address: string,
  pw: string,
  ip: string | undefined = newIp(),
  name = '',
  headers?: Record<string, string>
) {
  return call(`/jellyfin/p/${address}/Users/AuthenticateByName`, {
    body: { Username: name, Pw: pw },
    ip,
    headers,
  });
}

describe('PIN-only sign-in on a personal address', () => {
  it('signs the primary user in with a 4-digit PIN when the minimum is 4', async () => {
    const account = await newAccount();
    const res = await signIn(account.address, OWNER_PIN);
    expect(res.status).toBe(200);
    expect(res.body.User.Id).toBe(profileUserId(account.uuid, ''));
    expect(res.body.AccessToken).toBeTruthy();
  });

  it('refuses a 4-digit PIN with the default minimum of 6', async () => {
    const account = await newAccount();
    await setInstance({ JELLYFIN_PIN_MIN_LENGTH: '6' });
    try {
      expect((await signIn(account.address, OWNER_PIN)).status).toBe(401);
    } finally {
      await setInstance({ JELLYFIN_PIN_MIN_LENGTH: '4' });
    }
  });

  it('locks the user out after five wrong PINs, even for the right one', async () => {
    const account = await newAccount();
    const ip = newIp();
    for (let i = 0; i < 5; i++)
      expect((await signIn(account.address, '0000', ip)).status).toBe(401);
    expect((await signIn(account.address, OWNER_PIN, ip)).status).toBe(401);
    // From elsewhere too: the limit is the user's, not the address's.
    expect((await signIn(account.address, OWNER_PIN)).status).toBe(401);
  });

  it('keeps the password with a PIN working while PIN-only is locked out', async () => {
    const account = await newAccount();
    for (let i = 0; i < 6; i++) await signIn(account.address, '0000');
    const res = await signIn(account.address, `${PASSWORD}/${OWNER_PIN}`);
    expect(res.status).toBe(200);
  });

  it('limits one address across users', { timeout: 60_000 }, async () => {
    const ip = newIp();
    let refused = 0;
    // 30 attempts an hour from one address, spread so no user is locked out.
    for (let i = 0; i < 8; i++) {
      const account = await newAccount();
      for (let j = 0; j < 4; j++) {
        if ((await signIn(account.address, '0000', ip)).status !== 401)
          throw new Error('a wrong PIN signed in');
      }
      const res = await signIn(account.address, OWNER_PIN, ip);
      if (res.status !== 200) refused += 1;
    }
    expect(refused).toBeGreaterThan(0);
  });
});

describe('a PIN-only primary session', () => {
  async function pinOnlySession() {
    const account = await newAccount();
    const res = await signIn(account.address, OWNER_PIN);
    expect(res.status).toBe(200);
    return { account, token: res.body.AccessToken as string };
  }

  async function passwordSession(account: Account) {
    const res = await signIn(account.address, `${PASSWORD}/${OWNER_PIN}`);
    expect(res.status).toBe(200);
    return res.body.AccessToken as string;
  }

  it('sees only itself in activity and history, as any other user', async () => {
    const { account, token } = await pinOnlySession();
    const activity = await call('/jellyfin/AIOStreams/Activity', { token });
    expect(activity.status).toBe(200);
    expect(activity.body.users.map((u: any) => u.user.Id)).toEqual([
      profileUserId(account.uuid, ''),
    ]);
    expect(activity.body.sessions).toEqual([]);
    const kid = profileUserId(account.uuid, 'kid');
    const history = await call(`/jellyfin/AIOStreams/History?userId=${kid}`, {
      token,
    });
    expect(history.status).toBe(404);
    const clear = await call('/jellyfin/AIOStreams/History/Clear', {
      token,
      body: { userId: kid },
    });
    expect(clear.status).toBe(404);
  });

  it('keeps every user for a session that proved the password', async () => {
    const account = await newAccount();
    const token = await passwordSession(account);
    const activity = await call('/jellyfin/AIOStreams/Activity', { token });
    expect(activity.body.users).toHaveLength(3);
    const kid = profileUserId(account.uuid, 'kid');
    const history = await call(`/jellyfin/AIOStreams/History?userId=${kid}`, {
      token,
    });
    expect(history.status).toBe(200);
  });

  it('cannot read a hidden user', async () => {
    const { account, token } = await pinOnlySession();
    const guest = profileUserId(account.uuid, 'guest');
    const res = await call(`/jellyfin/Users/${guest}`, { token });
    expect(res.status).toBe(200);
    // Falls back to the caller, as for any user asking for someone it cannot see.
    expect(res.body.Id).toBe(profileUserId(account.uuid, ''));
  });

  it('ends when the address is renewed', async () => {
    const { account, token } = await pinOnlySession();
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(200);
    await saveConfig(account, configWith({ address: newCode('r') }));
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(401);
  });

  it('ends when the address is removed', async () => {
    const { account, token } = await pinOnlySession();
    await saveConfig(account, configWith({}));
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(401);
  });

  it('ends when PIN-only sign-in is turned off, or the minimum outgrows its PIN', async () => {
    const { token } = await pinOnlySession();
    await setInstance({ JELLYFIN_PIN_SIGN_IN: 'false' });
    try {
      expect((await call('/jellyfin/Users/Me', { token })).status).toBe(401);
    } finally {
      await setInstance({ JELLYFIN_PIN_SIGN_IN: 'true' });
    }
    expect((await call('/jellyfin/Users/Me', { token })).status).toBe(200);
    await setInstance({ JELLYFIN_PIN_MIN_LENGTH: '6' });
    try {
      expect((await call('/jellyfin/Users/Me', { token })).status).toBe(401);
    } finally {
      await setInstance({ JELLYFIN_PIN_MIN_LENGTH: '4' });
    }
  });

  it('hands a device it approves no more than itself, and only while it stands', async () => {
    const { account, token } = await pinOnlySession();
    const pending = await quickConnectInitiate({
      deviceId: 'tv-1',
      device: 'TV',
      name: 'Test',
      version: '1',
    } as ClientInfo);
    const approved = await call(
      `/jellyfin/QuickConnect/Authorize?code=${pending.code}`,
      { method: 'POST', token }
    );
    expect(approved.body).toBe(true);
    const device = await call('/jellyfin/Users/AuthenticateWithQuickConnect', {
      body: { Secret: pending.secret },
    });
    expect(device.status).toBe(200);
    const deviceToken = device.body.AccessToken as string;
    const kid = profileUserId(account.uuid, 'kid');
    expect(
      (
        await call(`/jellyfin/AIOStreams/History?userId=${kid}`, {
          token: deviceToken,
        })
      ).status
    ).toBe(404);
    await saveConfig(account, configWith({ address: newCode('r') }));
    expect(
      (await call('/jellyfin/Users/Me', { token: deviceToken })).status
    ).toBe(401);
  });
});

describe('Quick Connect for a removed user', () => {
  it('refuses instead of signing the device in as the primary user', async () => {
    const account = await newAccount();
    const guestSignIn = await signIn(
      account.config.profiles![2].address!,
      GUEST_PIN
    );
    expect(guestSignIn.status).toBe(200);
    const pending = await quickConnectInitiate({
      deviceId: 'tv-2',
      device: 'TV',
      name: 'Test',
      version: '1',
    } as ClientInfo);
    const approved = await call(
      `/jellyfin/QuickConnect/Authorize?code=${pending.code}`,
      { method: 'POST', token: guestSignIn.body.AccessToken }
    );
    expect(approved.body).toBe(true);
    const without = configWith({ address: account.address });
    without.profiles = without.profiles!.filter((p) => p.id !== 'guest');
    await saveConfig(account, without);
    const device = await call('/jellyfin/Users/AuthenticateWithQuickConnect', {
      body: { Secret: pending.secret },
    });
    expect(device.status).toBe(401);
  });
});

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
});
afterAll(() => {
  vi.useRealTimers();
});

describe('switching users without having proved the password', () => {
  const KID_PIN = '2468';

  async function pinOnlySession(account: Account) {
    const res = await signIn(account.address, OWNER_PIN);
    expect(res.status).toBe(200);
    return res.body.AccessToken as string;
  }

  function switchTo(account: Account, token: string, pin: string) {
    return call('/jellyfin/AIOStreams/Token', {
      token,
      body: { UserId: profileUserId(account.uuid, 'kid'), Pw: pin },
    });
  }

  it('counts PINs for another user as PIN-only attempts', async () => {
    const account = await newAccount(KID_PIN);
    const token = await pinOnlySession(account);
    const kid = await switchTo(account, token, KID_PIN);
    expect(kid.status).toBe(200);
    expect(kid.body.User.Id).toBe(profileUserId(account.uuid, 'kid'));
    for (let i = 0; i < 5; i++)
      expect((await switchTo(account, token, '0000')).status).toBe(401);
    // The PIN-only windows are spent: the right PIN no longer opens it.
    expect((await switchTo(account, token, KID_PIN)).status).toBe(401);
  });

  it("leaves that user's password-and-PIN sign-in alone", async () => {
    const account = await newAccount(KID_PIN);
    const token = await pinOnlySession(account);
    for (let i = 0; i < 6; i++) await switchTo(account, token, '0000');
    const res = await call('/jellyfin/Users/AuthenticateByName', {
      body: { Username: `${account.uuid}/Kid`, Pw: `${PASSWORD}/${KID_PIN}` },
    });
    expect(res.status).toBe(200);
  });
});

describe('the per-address PIN window', () => {
  it(
    'counts the connecting address, whatever a client claims to be',
    {
      timeout: 60_000,
    },
    async () => {
      // No proxy is trusted, so forwarded headers name nobody.
      await setInstance({ TRUSTED_IPS: '192.0.2.250' });
      try {
        let refused = 0;
        let n = 0;
        for (let i = 0; i < 9; i++) {
          const account = await newAccount();
          for (let j = 0; j < 4; j++) {
            n += 1;
            // Rotating, private and invalid values in every header the app reads.
            await signIn(account.address, '0000', undefined, '', {
              'X-Forwarded-For': `198.51.100.${n}`,
              'X-AIOStreams-User-IP': n % 2 ? '10.0.0.1' : 'not-an-ip',
              'X-Client-IP': `203.0.113.${200 + (n % 50)}`,
            });
          }
          const res = await signIn(account.address, OWNER_PIN, undefined, '', {
            'X-Forwarded-For': `198.51.100.${200 + i}`,
          });
          if (res.status !== 200) refused += 1;
        }
        expect(refused).toBeGreaterThan(0);
      } finally {
        await setInstance({ TRUSTED_IPS: 'loopback,linklocal,uniquelocal' });
      }
    }
  );
});

describe('values shared with v2.38.1', () => {
  const OLD_ENTRY = {
    deviceId: 'tv-old',
    deviceName: 'TV',
    appName: 'Test',
    appVersion: '1',
    dateAdded: '2026-12-01T12:00:00.000Z',
  };

  function encryptedPassword(): string {
    return encryptString(PASSWORD).data!;
  }

  function redeem(secret: string) {
    return call('/jellyfin/Users/AuthenticateWithQuickConnect', {
      body: { Secret: secret },
    });
  }

  function newDevice() {
    return quickConnectInitiate({
      deviceId: 'tv-new',
      device: 'TV',
      name: 'Test',
      version: '1',
    } as ClientInfo);
  }

  function approve(account: Account, body: Record<string, unknown>) {
    return call('/api/v1/jellyfin/quickconnect/approve', {
      headers: {
        Authorization: `Basic ${Buffer.from(`${account.uuid}:${PASSWORD}`).toString('base64')}`,
      },
      body,
    });
  }

  it.each(['jellyfin-quickconnect', 'jellyfin-quickconnect:v2'])(
    'refuses an approval in the old shape under %s',
    async (name) => {
      const account = await newAccount();
      const cache = Cache.getInstance<string, unknown>(name);
      const approvals = [
        { persona: 'kid' },
        { persona: 'guest' },
        { persona: 'gone' },
        {},
        { pinOnly: { a: '0'.repeat(12), l: 4 } },
      ];
      for (const [i, approval] of approvals.entries()) {
        const secret = `${name}-${i}`;
        const code = String(900_000 + i);
        const entry = {
          ...OLD_ENTRY,
          secret,
          code,
          uuid: account.uuid,
          encryptedPassword: encryptedPassword(),
          ...approval,
        };
        await cache.set(`secret:${secret}`, entry, 600, true);
        await cache.set(`code:${code}`, entry, 600, true);
        const res = await redeem(secret);
        expect(res.status).toBe(401);
        expect(res.body.AccessToken).toBeUndefined();
      }
    }
  );

  it('keeps its own approvals where v2.38.1 does not look', async () => {
    const account = await newAccount();
    const pending = await newDevice();
    const approved = await approve(account, {
      code: pending.code,
      profile: 'kid',
    });
    expect(approved.status).toBe(200);
    const old = Cache.getInstance<string, unknown>('jellyfin-quickconnect');
    expect(await old.get(`secret:${pending.secret}`)).toBeUndefined();
    expect(await old.get(`code:${pending.code}`)).toBeUndefined();
    const device = await redeem(pending.secret);
    expect(device.status).toBe(200);
    expect(device.body.User.Id).toBe(profileUserId(account.uuid, 'kid'));
  });

  it('refuses an approval from a page that still names a persona', async () => {
    const account = await newAccount();
    const pending = await newDevice();
    const stale = await approve(account, {
      code: pending.code,
      persona: 'kid',
      pin: OWNER_PIN,
    });
    expect(stale.status).toBe(400);
    expect((await redeem(pending.secret)).status).toBe(401);
    const current = await approve(account, {
      code: pending.code,
      profile: 'kid',
      persona: 'kid',
    });
    expect(current.status).toBe(200);
    const device = await redeem(pending.secret);
    expect(device.body.User.Id).toBe(profileUserId(account.uuid, 'kid'));
  });

  it('still signs a device in as the owner when the owner approves', async () => {
    const account = await newAccount();
    const pending = await newDevice();
    const approved = await approve(account, {
      code: pending.code,
      pin: OWNER_PIN,
    });
    expect(approved.status).toBe(200);
    const device = await redeem(pending.secret);
    expect(device.status).toBe(200);
    expect(device.body.User.Id).toBe(profileUserId(account.uuid, ''));
  });

  it('plays an old playback pointer as the user it was made for', async () => {
    const pointers = Cache.getInstance<string, unknown>(
      'jellyfin-playback-ptr'
    );
    const pointer = {
      uuid: 'made-up',
      encryptedPassword: 'made-up',
      itemId: 'item',
    };
    await pointers.set('psid:old', { ...pointer, persona: 'kid' }, 600, true);
    await pointers.set('msid:old', { ...pointer, persona: 'kid' }, 600, true);
    await pointers.set('msid:owner', pointer, 600, true);
    expect((await resolveByPlaySession('old'))?.profile).toBe('kid');
    expect((await resolveByMediaSource('old'))?.profile).toBe('kid');
    expect((await resolveByMediaSource('owner'))?.profile).toBeUndefined();
  });

  it('writes playback pointers v2.38.1 reads as the same user', async () => {
    const pointers = Cache.getInstance<string, { persona?: string }>(
      'jellyfin-playback-ptr'
    );
    const memo = {
      uuid: 'made-up',
      encryptedPassword: 'made-up',
      itemId: 'item-new',
      psid: 'new',
      sources: [{ msid: 'new' }],
    } as unknown as PlaybackMemo;
    await writePlaybackMemo(memo, 'scope', 'kid');
    await writeClientSession('token', memo, 'scope', 'kid');
    await writeMemoPointer('marker', {
      uuid: 'made-up',
      encryptedPassword: 'made-up',
      itemId: 'item-new',
      profile: 'kid',
    });
    for (const key of ['psid:new', 'msid:new', 'msid:marker'])
      expect((await pointers.get(key))?.persona).toBe('kid');
    expect((await resolveByClient('token', 'item-new'))?.profile).toBe('kid');
  });
});
