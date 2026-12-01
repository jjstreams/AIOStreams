import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/*
 * Short personal sign-in addresses, through the real app against a throwaway
 * SQLite database: what an address shows before sign-in, and that one nobody
 * has cannot be told from one somebody has.
 */
const dbFile = vi.hoisted(() => {
  const env = process.env as Record<string, string | undefined>;
  const file = `${env.TMPDIR ?? '/tmp'}/aiostreams-addr-${process.pid}-${Date.now()}.sqlite`;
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
  initDb,
  initialiseConfig,
  personaUserId,
  UserRepository,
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

let codes = 0;
/** Four lowercase letters and digits, unique per call. */
function newCode(): string {
  codes += 1;
  return `a${codes.toString(36).padStart(3, '0')}`;
}

function configWith(owner: string, guest: string): UserData {
  return {
    addonName: 'Household',
    addonLogo: 'https://example.com/household.png',
    presets: [],
    formatter: { id: 'gdrive' },
    sortCriteria: { global: [] },
    jellyfin: {
      primary: {
        name: 'Owner',
        lock: OWNER_PIN,
        address: owner,
        avatar: 'https://example.com/owner.png',
      },
      personas: [
        {
          id: 'guest',
          name: 'Guest',
          history: 'own',
          hidden: true,
          address: guest,
          lock: GUEST_PIN,
        },
      ],
    },
  } as unknown as UserData;
}

interface Account {
  uuid: string;
  owner: string;
  guest: string;
}

async function newAccount(): Promise<Account> {
  const owner = newCode();
  const guest = newCode();
  const { uuid } = await UserRepository.createUser(
    configWith(owner, guest),
    PASSWORD
  );
  return { uuid, owner, guest };
}

let devices = 0;
async function call(
  path: string,
  init: { body?: unknown; ip?: string } = {}
): Promise<{ status: number; body: any; text: string }> {
  devices += 1;
  const res = await fetch(`${base}${path}`, {
    method: init.body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      'X-Emby-Authorization': `MediaBrowser Client="Test", Device="Test", DeviceId="device-${devices}", Version="1"`,
      ...(init.ip ? { 'X-Forwarded-For': init.ip } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body, text };
}

let ips = 0;
/** A public address per test, so the per-client window of one does not reach another. */
function newIp(): string {
  ips += 1;
  return `203.0.113.${ips}`;
}

function signIn(code: string, pw: string, ip = newIp(), name = '') {
  return call(`/jellyfin/p/${code}/Users/AuthenticateByName`, {
    body: { Username: name, Pw: pw },
    ip,
  });
}

/** A response with the address's own code taken out, to compare two addresses. */
function without(code: string, value: unknown): string {
  return JSON.stringify(value)
    .split(code)
    .join('<code>')
    .replace(/"(LastLoginDate|LastActivityDate)":"[^"]*"/g, '"$1":""');
}

describe('a 4-character address', () => {
  it('signs its user in with the PIN, in any case', async () => {
    const account = await newAccount();
    const res = await signIn(account.owner, OWNER_PIN);
    expect(res.status).toBe(200);
    expect(res.body.User.Id).toBe(personaUserId(account.uuid, ''));
    const upper = await call(
      `/jellyfin/P/${account.guest.toUpperCase()}/Users/AuthenticateByName`,
      { body: { Username: '', Pw: GUEST_PIN }, ip: newIp() }
    );
    expect(upper.status).toBe(200);
    expect(upper.body.User.Id).toBe(personaUserId(account.uuid, 'guest'));
  });

  it('takes the name it lists, and the user’s own name', async () => {
    const account = await newAccount();
    expect(
      (await signIn(account.owner, OWNER_PIN, newIp(), account.owner)).status
    ).toBe(200);
    expect(
      (await signIn(account.owner, OWNER_PIN, newIp(), 'Owner')).status
    ).toBe(200);
    expect(
      (await signIn(account.guest, GUEST_PIN, newIp(), 'guest')).status
    ).toBe(200);
  });

  it('is refused shorter than 4 or longer than 32 characters', async () => {
    await expect(
      UserRepository.createUser(configWith('abc', newCode()), PASSWORD)
    ).rejects.toThrow();
    await expect(
      UserRepository.createUser(configWith('a'.repeat(33), newCode()), PASSWORD)
    ).rejects.toThrow();
  });
});

describe('an address nobody has', () => {
  const unknown = () => `z${newCode().slice(1)}`;

  it('shows the same web app and server info as a real one', async () => {
    const account = await newAccount();
    const nobody = unknown();
    for (const path of ['/web/', '/web/manifest.json', '/System/Info/Public']) {
      const real = await call(`/jellyfin/p/${account.owner}${path}`);
      const fake = await call(`/jellyfin/p/${nobody}${path}`);
      expect(fake.status).toBe(real.status);
      expect(without(nobody, fake.body)).toBe(
        without(account.owner, real.body)
      );
    }
    const info = (await call(`/jellyfin/p/${account.owner}/System/Info/Public`))
      .body;
    // Nothing of the configuration before sign-in.
    expect(JSON.stringify(info)).not.toContain('Household');
    expect(info.aiostreams.personal).toBe(true);
  });

  it('lists one user like a real address does, which gives nothing away', async () => {
    const account = await newAccount();
    const nobody = unknown();
    for (const code of [account.owner, account.guest]) {
      const real = await call(`/jellyfin/p/${code}/Users/Public`);
      const fake = await call(`/jellyfin/p/${nobody}/Users/Public`);
      expect(real.status).toBe(200);
      expect(fake.status).toBe(200);
      expect(real.body).toHaveLength(1);
      expect(real.body[0].Name).toBe(code);
      expect(real.body[0].PrimaryImageTag).toBeUndefined();
      expect([
        personaUserId(account.uuid, ''),
        personaUserId(account.uuid, 'guest'),
      ]).not.toContain(real.body[0].Id);
      expect(Object.keys(fake.body[0]).sort()).toEqual(
        Object.keys(real.body[0]).sort()
      );
      expect(without(nobody, { ...fake.body[0], Id: '' })).toBe(
        without(code, { ...real.body[0], Id: '' })
      );
    }
  });

  it('fails a sign-in exactly as a wrong PIN on a real address does', async () => {
    const account = await newAccount();
    const nobody = unknown();
    for (const [pw, name] of [
      ['0000', ''],
      ['0000', 'owner'],
      ['not-a-pin', ''],
      ['wrong password/0000', ''],
    ]) {
      const real = await signIn(
        account.owner,
        pw,
        newIp(),
        name === 'owner' ? account.owner : name
      );
      const fake = await signIn(
        nobody,
        pw,
        newIp(),
        name === 'owner' ? nobody : name
      );
      expect(real.status).toBe(401);
      expect(fake.status).toBe(real.status);
      expect(fake.text).toBe(real.text);
    }
    const realMe = await call(`/jellyfin/p/${account.owner}/Users/Me`);
    const fakeMe = await call(`/jellyfin/p/${nobody}/Users/Me`);
    expect(fakeMe.status).toBe(realMe.status);
    expect(fakeMe.text).toBe(realMe.text);
    const realQc = await call(
      `/jellyfin/p/${account.owner}/QuickConnect/Initiate`
    );
    const fakeQc = await call(`/jellyfin/p/${nobody}/QuickConnect/Initiate`);
    expect(fakeQc.status).toBe(realQc.status);
  });

  it(
    'counts each attempt in the per-client window',
    { timeout: 60_000 },
    async () => {
      const account = await newAccount();
      const ip = newIp();
      for (let i = 0; i < 30; i++)
        expect((await signIn(unknown(), '0000', ip)).status).toBe(401);
      // The window is spent, so even a real address with its PIN is refused.
      expect((await signIn(account.owner, OWNER_PIN, ip)).status).toBe(401);
      expect((await signIn(account.owner, OWNER_PIN)).status).toBe(200);
    }
  );

  it(
    'takes about as long as a wrong PIN on a real address',
    { timeout: 60_000 },
    async () => {
      const timed = async (code: string) => {
        const start = performance.now();
        await signIn(code, '0000');
        return performance.now() - start;
      };
      const median = (xs: number[]) => xs.sort((a, b) => a - b)[xs.length >> 1];
      const real: number[] = [];
      const fake: number[] = [];
      // Within the short window of each real user, so none is locked out.
      for (let i = 0; i < 4; i++) {
        const account = await newAccount();
        real.push(await timed(account.owner));
        fake.push(await timed(unknown()));
      }
      const ratio = median(fake) / median(real);
      expect(ratio).toBeGreaterThan(0.5);
      expect(ratio).toBeLessThan(2);
    }
  );
});

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1];

async function timedSignIn(code: string, ip = newIp()): Promise<number> {
  const start = performance.now();
  const res = await signIn(code, '0000', ip);
  expect(res.status).toBe(401);
  return performance.now() - start;
}

/** The unknown address's median over the real one's. */
function ratioOf(fake: number[], real: number[]): number {
  return median(fake) / median(real);
}

describe('constant work on a refusal', () => {
  const unknown = () => `y${newCode().slice(1)}`;

  it(
    'takes as long once a real user is locked out',
    { timeout: 60_000 },
    async () => {
      const account = await newAccount();
      // Five wrong PINs from as many places lock the user's short window.
      for (let i = 0; i < 5; i++) await timedSignIn(account.owner);
      const real: number[] = [];
      const fake: number[] = [];
      for (let i = 0; i < 5; i++) {
        real.push(await timedSignIn(account.owner));
        fake.push(await timedSignIn(unknown()));
      }
      const ratio = ratioOf(fake, real);
      expect(ratio).toBeGreaterThan(0.67);
      expect(ratio).toBeLessThan(1.5);
    }
  );

  it(
    'takes as long once the client window is spent',
    { timeout: 60_000 },
    async () => {
      const ip = newIp();
      for (let i = 0; i < 30; i++) await timedSignIn(unknown(), ip);
      // Signed in once elsewhere, so its configuration is loaded: the first
      // sign-in after it falls out of the cache costs more, on its own.
      const account = await newAccount();
      expect((await signIn(account.owner, OWNER_PIN)).status).toBe(200);
      const real: number[] = [];
      const fake: number[] = [];
      for (let i = 0; i < 5; i++) {
        real.push(await timedSignIn(account.owner, ip));
        fake.push(await timedSignIn(unknown(), ip));
      }
      const ratio = ratioOf(fake, real);
      expect(ratio).toBeGreaterThan(0.67);
      expect(ratio).toBeLessThan(1.5);
    }
  );

  it(
    'counts a user without a PIN, and takes as long',
    { timeout: 60_000 },
    async () => {
      const owner = newCode();
      const guest = newCode();
      const config = configWith(owner, guest);
      delete config.jellyfin!.personas![0].lock;
      await UserRepository.createUser(config, PASSWORD);
      const ip = newIp();
      const real: number[] = [];
      const fake: number[] = [];
      for (let i = 0; i < 5; i++) {
        real.push(await timedSignIn(guest, ip));
        fake.push(await timedSignIn(unknown(), ip));
      }
      const ratio = ratioOf(fake, real);
      expect(ratio).toBeGreaterThan(0.67);
      expect(ratio).toBeLessThan(1.5);
      // Ten spent here; twenty more and the window refuses even a right PIN.
      for (let i = 0; i < 20; i++) await timedSignIn(guest, ip);
      const account = await newAccount();
      expect((await signIn(account.owner, OWNER_PIN, ip)).status).toBe(401);
    }
  );

  it('fails a configuration uuid as a name, as on an unknown address', async () => {
    const account = await newAccount();
    const nobody = unknown();
    const real = await signIn(
      account.owner,
      `${PASSWORD}/${OWNER_PIN}`,
      newIp(),
      account.uuid
    );
    const fake = await signIn(
      nobody,
      `${PASSWORD}/${OWNER_PIN}`,
      newIp(),
      account.uuid
    );
    expect(real.status).toBe(401);
    expect(fake.text).toBe(real.text);
  });

  it('answers the avatar route alike, without looking the user up', async () => {
    const account = await newAccount();
    const nobody = unknown();
    const id = personaUserId(account.uuid, '');
    const real: number[] = [];
    const fake: number[] = [];
    for (let i = 0; i < 9; i++) {
      let start = performance.now();
      const r = await call(
        `/jellyfin/p/${account.owner}/Users/${id}/Images/Primary`
      );
      real.push(performance.now() - start);
      start = performance.now();
      const f = await call(`/jellyfin/p/${nobody}/Users/${id}/Images/Primary`);
      fake.push(performance.now() - start);
      expect(r.status).toBe(404);
      expect(f.status).toBe(404);
      expect(f.text).toBe(r.text);
    }
    // Both are quick; neither resolves a configuration.
    const ratio = ratioOf(fake, real);
    expect(ratio).toBeGreaterThan(0.25);
    expect(ratio).toBeLessThan(4);
  });

  it('finds an address made just after it was tried', async () => {
    const owner = newCode();
    expect((await call(`/jellyfin/p/${owner}/Users/Public`)).status).toBe(200);
    expect((await signIn(owner, OWNER_PIN)).status).toBe(401);
    await UserRepository.createUser(configWith(owner, newCode()), PASSWORD);
    expect((await signIn(owner, OWNER_PIN)).status).toBe(200);
  });
});
