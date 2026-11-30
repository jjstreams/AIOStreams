import { beforeEach, describe, expect, it, vi } from 'vitest';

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

vi.mock('@aiostreams/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@aiostreams/core')>();
  return { ...core, config: settings };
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
  PRIMARY_ADDRESS_USER,
  type UserData,
} from '@aiostreams/core';
import { pinOnlySignIn, pinSignsInAlone } from './pin-sign-in.js';
import { pickerListed, pickerTarget } from './users.js';

const ENC = 'encrypted-password';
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
    jellyfin: {
      primary: { name: 'Owner', address: 'owner00001', lock },
      personas: [
        {
          id: 'guest',
          name: 'Guest',
          history: 'own',
          hidden: true,
          address: 'guest00001',
          lock,
        },
      ],
    },
  } as unknown as UserData;
}

function mounted(uuid: string, userData: UserData, persona?: string) {
  configs.set(`${uuid}|${ENC}`, userData);
  return { uuid, encryptedPassword: ENC, persona };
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
    expect(target?.persona?.id).toBe('guest');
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
    expect(pickerListed(mount, userData)).toEqual([null]);
    const target = await pickerTarget(mount, '');
    expect(target).not.toBeNull();
    expect(target!.persona).toBeNull();
    expect(await pinOnlySignIn(mount, target!, '4321')).toBe(true);
    expect(await pinOnlySignIn(mount, target!, '4322')).toBe(false);
  });

  it('answers to its own name there and to no other user', async () => {
    const userData = await configWith('4321');
    const mount = mounted(nextUuid(), userData, PRIMARY_ADDRESS_USER);
    expect((await pickerTarget(mount, 'owner'))?.persona).toBeNull();
    expect(await pickerTarget(mount, 'Guest')).toBeNull();
  });

  it('does not sign in with its PIN alone on the shared picker', async () => {
    settings.jellyfin.pinMinLength = 4;
    const userData = await configWith('4321');
    const mount = mounted(nextUuid(), userData);
    const target = { userData, persona: null };
    expect(await pinOnlySignIn(mount, target, '4321')).toBe(false);
  });

  it('has no address once the configuration drops it', async () => {
    const userData = await configWith('4321');
    delete userData.jellyfin!.primary!.address;
    const mount = mounted(nextUuid(), userData, PRIMARY_ADDRESS_USER);
    expect(pickerListed(mount, userData)).toEqual([]);
    expect(await pickerTarget(mount, '')).toBeNull();
  });
});
