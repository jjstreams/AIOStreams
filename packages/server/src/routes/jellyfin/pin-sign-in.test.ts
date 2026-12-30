import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => {
  const env = process.env as Record<string, string | undefined>;
  env.NODE_ENV ??= 'test';
  env.SECRET_KEY ??= '0'.repeat(64);
  // Vite sets BASE_URL to '/', which the environment check refuses.
  env.BASE_URL = 'http://localhost:3000';
  env.LOG_LEVEL ??= 'error';
  return {
    jellyfin: { pinSignIn: true, pinMinLength: 6 },
    bootstrap: { redisUri: undefined as string | undefined },
  };
});

const configs = vi.hoisted(() => new Map<string, unknown>());

/** The 'jellyfin' logger, where lockouts are logged. */
const log = vi.hoisted(() => {
  const logger: Record<string, unknown> = {};
  for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'])
    logger[level] = vi.fn();
  logger.child = () => logger;
  return logger as Record<
    'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal',
    ReturnType<typeof vi.fn>
  >;
});

vi.mock('@aiostreams/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@aiostreams/core')>();
  return {
    ...core,
    config: settings,
    createLogger: (scope: string) =>
      scope === 'jellyfin' ? log : core.createLogger(scope),
  };
});

vi.mock('./context.js', async (importOriginal) => {
  const context = await importOriginal<typeof import('./context.js')>();
  return {
    ...context,
    resolveConfig: async (uuid: string, encryptedPassword: string) =>
      configs.get(`${uuid}|${encryptedPassword}`) ?? null,
  };
});

import {
  getTextHash,
  ownerOf,
  PRIMARY_ADDRESS_USER,
  type UserData,
} from '@aiostreams/core';
import {
  PIN_ONLY_LIMITS,
  pinOnlySignIn as grantFor,
  pinSignsInAlone,
} from './pin-sign-in.js';
import { userUnlocks } from './context.js';
import { pickerListed, pickerTarget } from './users.js';

const ENC = 'encrypted-password';
let clients = 0;

/** Whether the PIN signs in; a fresh client per call unless one is named. */
async function pinOnlySignIn(
  mount: Parameters<typeof grantFor>[0],
  target: Parameters<typeof grantFor>[1],
  pin: string,
  client = `client-${++clients}`
): Promise<boolean> {
  return (await grantFor(mount, target, pin, client)) !== null;
}
let counter = 0;

/** A fresh uuid per test, so the lockout counter of one test does not reach another. */
function nextUuid(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
}

async function configWith(pin: string): Promise<UserData> {
  const lock = await getTextHash(pin);
  return {
    addonName: 'Household',
    profiles: [
      { id: '', name: 'Owner', address: 'owner00001', lock },
      {
        id: 'guest',
        name: 'Guest',
        history: 'own',
        hidden: true,
        address: 'guest00001',
        lock,
      },
    ],
  } as unknown as UserData;
}

function mounted(uuid: string, userData: UserData, profile?: string) {
  configs.set(`${uuid}|${ENC}`, userData);
  return { uuid, encryptedPassword: ENC, profile };
}

beforeEach(() => {
  settings.jellyfin.pinSignIn = true;
  settings.jellyfin.pinMinLength = 6;
});

describe('PIN-only sign-in length', () => {
  it('takes a 4-digit PIN when the minimum is 4', async () => {
    settings.jellyfin.pinMinLength = 4;
    const userData = await configWith('1234');
    const mount = mounted(nextUuid(), userData, 'guest');
    const target = await pickerTarget(mount, '');
    expect(target?.profile.id).toBe('guest');
    expect(await pinOnlySignIn(mount, target!, '1234')).toBe(true);
  });

  it('refuses a 4-digit PIN with the default minimum of 6', async () => {
    const userData = await configWith('1234');
    const mount = mounted(nextUuid(), userData, 'guest');
    const target = await pickerTarget(mount, '');
    expect(pinSignsInAlone('1234')).toBe(false);
    expect(await pinOnlySignIn(mount, target!, '1234')).toBe(false);
  });

  it('refuses every PIN when PIN-only sign-in is off', async () => {
    settings.jellyfin.pinSignIn = false;
    settings.jellyfin.pinMinLength = 4;
    const userData = await configWith('1234');
    const mount = mounted(nextUuid(), userData, 'guest');
    const target = await pickerTarget(mount, '');
    expect(await pinOnlySignIn(mount, target!, '1234')).toBe(false);
  });
});

describe('PIN-only lockout', () => {
  it('refuses even the right PIN after five wrong ones', async () => {
    settings.jellyfin.pinMinLength = 4;
    const userData = await configWith('1234');
    const mount = mounted(nextUuid(), userData, 'guest');
    const target = (await pickerTarget(mount, ''))!;
    for (let i = 0; i < 5; i++)
      expect(await pinOnlySignIn(mount, target, '9999')).toBe(false);
    expect(await pinOnlySignIn(mount, target, '1234')).toBe(false);
  });

  it('locks the primary user out on its own address too', async () => {
    settings.jellyfin.pinMinLength = 4;
    const userData = await configWith('1234');
    const mount = mounted(nextUuid(), userData, PRIMARY_ADDRESS_USER);
    const target = (await pickerTarget(mount, ''))!;
    for (let i = 0; i < 5; i++)
      expect(await pinOnlySignIn(mount, target, '0000')).toBe(false);
    expect(await pinOnlySignIn(mount, target, '1234')).toBe(false);
  });

  it('lets the right PIN in before the limit and starts the count again', async () => {
    settings.jellyfin.pinMinLength = 4;
    const userData = await configWith('1234');
    const mount = mounted(nextUuid(), userData, 'guest');
    const target = (await pickerTarget(mount, ''))!;
    for (let i = 0; i < 4; i++)
      expect(await pinOnlySignIn(mount, target, '9999')).toBe(false);
    expect(await pinOnlySignIn(mount, target, '1234')).toBe(true);
    for (let i = 0; i < 4; i++)
      expect(await pinOnlySignIn(mount, target, '9999')).toBe(false);
    expect(await pinOnlySignIn(mount, target, '1234')).toBe(true);
  });
});

describe('primary user on its own address', () => {
  it('signs in with its PIN alone', async () => {
    settings.jellyfin.pinMinLength = 4;
    const userData = await configWith('4321');
    const mount = mounted(nextUuid(), userData, PRIMARY_ADDRESS_USER);
    expect(pickerListed(mount, userData).map((p) => p.id)).toEqual(['']);
    const target = await pickerTarget(mount, '');
    expect(target).not.toBeNull();
    expect(target!.profile.id).toBe('');
    expect(await pinOnlySignIn(mount, target!, '4321')).toBe(true);
    expect(await pinOnlySignIn(mount, target!, '4322')).toBe(false);
  });

  it('answers to its own name there and to no other user', async () => {
    const userData = await configWith('4321');
    const mount = mounted(nextUuid(), userData, PRIMARY_ADDRESS_USER);
    expect((await pickerTarget(mount, 'owner'))?.profile.id).toBe('');
    expect(await pickerTarget(mount, 'Guest')).toBeNull();
  });

  it('does not sign in with its PIN alone on the shared picker', async () => {
    settings.jellyfin.pinMinLength = 4;
    const userData = await configWith('4321');
    const mount = mounted(nextUuid(), userData);
    const target = { userData, profile: ownerOf(userData) };
    expect(await pinOnlySignIn(mount, target, '4321')).toBe(false);
  });

  it('has no address once the configuration drops it', async () => {
    const userData = await configWith('4321');
    delete userData.profiles![0].address;
    const mount = mounted(nextUuid(), userData, PRIMARY_ADDRESS_USER);
    expect(pickerListed(mount, userData)).toEqual([]);
    expect(await pickerTarget(mount, '')).toBeNull();
  });
});

describe('PIN-only lockout over a day', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops after 20 wrong PINs in a day, however they are spread', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    settings.jellyfin.pinMinLength = 4;
    const userData = await configWith('1234');
    const mount = mounted(nextUuid(), userData, 'guest');
    const target = (await pickerTarget(mount, ''))!;
    const short = PIN_ONLY_LIMITS.short;
    const step = (short.windowSeconds + 1) * 1000;
    let wrong = 0;
    while (wrong < PIN_ONLY_LIMITS.daily.max) {
      for (let i = 0; i < short.max - 1; i++) {
        expect(await pinOnlySignIn(mount, target, '9999')).toBe(false);
        wrong += 1;
      }
      vi.setSystemTime(Date.now() + step);
    }
    // Past the daily limit the short window is fresh, and still nothing opens.
    expect(await pinOnlySignIn(mount, target, '1234')).toBe(false);
    vi.setSystemTime(Date.now() + PIN_ONLY_LIMITS.daily.windowSeconds * 1000);
    expect(await pinOnlySignIn(mount, target, '1234')).toBe(true);
  });

  it('does not count the right PIN towards the day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    settings.jellyfin.pinMinLength = 4;
    const userData = await configWith('1234');
    const mount = mounted(nextUuid(), userData, 'guest');
    const target = (await pickerTarget(mount, ''))!;
    for (let i = 0; i < PIN_ONLY_LIMITS.daily.max + 5; i++) {
      expect(await pinOnlySignIn(mount, target, '1234')).toBe(true);
    }
  });
});

describe('PIN-only and password sign-in count apart', () => {
  it('leaves the password with a PIN working after PIN-only is locked out', async () => {
    settings.jellyfin.pinMinLength = 4;
    const userData = await configWith('1234');
    const uuid = nextUuid();
    const mount = mounted(uuid, userData, PRIMARY_ADDRESS_USER);
    const target = (await pickerTarget(mount, ''))!;
    for (let i = 0; i < 6; i++) await pinOnlySignIn(mount, target, '9999');
    expect(await pinOnlySignIn(mount, target, '1234')).toBe(false);
    expect(await userUnlocks(uuid, ownerOf(userData), '1234')).toBe(true);
  });
});

describe('PIN-only per address', () => {
  it('limits one address across users', async () => {
    settings.jellyfin.pinMinLength = 4;
    const ip = '198.51.100.7';
    let allowed = 0;
    for (let i = 0; i < PIN_ONLY_LIMITS.ip.max + 4; i++) {
      const userData = await configWith('1234');
      const mount = mounted(nextUuid(), userData, 'guest');
      const target = (await pickerTarget(mount, ''))!;
      if (await pinOnlySignIn(mount, target, '1234', ip)) allowed += 1;
    }
    expect(allowed).toBe(PIN_ONLY_LIMITS.ip.max);
  });
});

describe('PIN-only grant for the primary user', () => {
  it('carries a claim for the address it signed in on', async () => {
    settings.jellyfin.pinMinLength = 4;
    const userData = await configWith('4321');
    const mount = mounted(nextUuid(), userData, PRIMARY_ADDRESS_USER);
    const target = (await pickerTarget(mount, ''))!;
    const grant = await grantFor(mount, target, '4321', 'client-claim');
    expect(grant?.pinOnly).toEqual({ a: expect.any(String), l: 4 });
  });

  it('refuses the sign-in when no claim can be made', async () => {
    settings.jellyfin.pinMinLength = 4;
    const userData = await configWith('4321');
    delete userData.profiles![0].address;
    const mount = mounted(nextUuid(), userData, PRIMARY_ADDRESS_USER);
    const target = { userData, profile: ownerOf(userData) };
    expect(await grantFor(mount, target, '4321', 'client-noclaim')).toBeNull();
  });

  it('hands another profile no claim', async () => {
    settings.jellyfin.pinMinLength = 4;
    const userData = await configWith('4321');
    const mount = mounted(nextUuid(), userData, 'guest');
    const target = (await pickerTarget(mount, ''))!;
    const grant = await grantFor(mount, target, '4321', 'client-profile');
    expect(grant).toEqual({ pinOnly: null });
  });
});

describe('lockout log', () => {
  beforeEach(() => {
    log.warn.mockClear();
    log.debug.mockClear();
    settings.jellyfin.pinMinLength = 4;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const lockouts = () =>
    log.warn.mock.calls
      .filter(([, msg]) => msg === 'user pin locked out')
      .map(([fields]) => fields);
  const refusals = () =>
    log.debug.mock.calls.filter(([, msg]) => msg === 'user pin attempt refused')
      .length;

  it('logs a PIN-only lockout once, on the attempt that starts it', async () => {
    const userData = await configWith('1234');
    const uuid = nextUuid();
    const mount = mounted(uuid, userData, 'guest');
    const target = (await pickerTarget(mount, ''))!;
    for (let i = 0; i < PIN_ONLY_LIMITS.short.max; i++)
      await pinOnlySignIn(mount, target, '9999');
    expect(lockouts()).toEqual([]);
    for (let i = 0; i < 3; i++) await pinOnlySignIn(mount, target, '1234');
    expect(lockouts()).toEqual([
      { uuid, userId: expect.any(String), limit: 'pin_user_15m' },
    ]);
    expect(refusals()).toBe(2);
    expect(JSON.stringify(lockouts())).not.toContain('guest00001');
  });

  it('logs the daily lockout once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const userData = await configWith('1234');
    const mount = mounted(nextUuid(), userData, 'guest');
    const target = (await pickerTarget(mount, ''))!;
    const short = PIN_ONLY_LIMITS.short;
    let wrong = 0;
    while (wrong < PIN_ONLY_LIMITS.daily.max) {
      for (let i = 0; i < short.max - 1; i++) {
        await pinOnlySignIn(mount, target, '9999');
        wrong += 1;
      }
      vi.setSystemTime(Date.now() + (short.windowSeconds + 1) * 1000);
    }
    expect(lockouts()).toEqual([]);
    for (let i = 0; i < 3; i++) await pinOnlySignIn(mount, target, '1234');
    expect(lockouts().map((f) => f.limit)).toEqual(['pin_user_day']);
  });

  it('logs the per-client lockout once', async () => {
    const ip = '198.51.100.9';
    for (let i = 0; i < PIN_ONLY_LIMITS.ip.max + 3; i++) {
      const userData = await configWith('1234');
      const mount = mounted(nextUuid(), userData, 'guest');
      const target = (await pickerTarget(mount, ''))!;
      await pinOnlySignIn(mount, target, '1234', ip);
    }
    expect(lockouts().map((f) => f.limit)).toEqual(['pin_client_hour']);
  });

  it('logs the PIN after the password once, as password_user', async () => {
    const userData = await configWith('1234');
    const uuid = nextUuid();
    for (let i = 0; i < 5; i++)
      expect(await userUnlocks(uuid, ownerOf(userData), '9999')).toBe(false);
    expect(lockouts()).toEqual([]);
    for (let i = 0; i < 3; i++)
      expect(await userUnlocks(uuid, ownerOf(userData), '1234')).toBe(false);
    expect(lockouts()).toEqual([
      { uuid, userId: expect.any(String), limit: 'password_user' },
    ]);
  });
});
