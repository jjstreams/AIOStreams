import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// Load the core entry point first; config.ts and the services import each other.
import '../index.js';
import { hashUserLocks } from './user-locks.js';
import { isPersonaLockHash, type UserData } from './schemas.js';
import { verifyHash } from '../utils/crypto.js';

const withUsers = (primaryLock?: string, personaLock?: string): UserData =>
  ({
    jellyfin: {
      primary: { name: 'Owner', address: 'a1b2c3d4e5', lock: primaryLock },
      personas: [{ id: 'kid', name: 'Kid', history: 'own', lock: personaLock }],
    },
  }) as unknown as UserData;

describe('hashUserLocks', () => {
  it('hashes a plain PIN on the primary user and on a persona', async () => {
    const config = withUsers('1234', '987654');
    await hashUserLocks(config);
    const primary = config.jellyfin!.primary!.lock!;
    const persona = config.jellyfin!.personas![0].lock!;
    assert.ok(isPersonaLockHash(primary));
    assert.ok(isPersonaLockHash(persona));
    assert.ok(await verifyHash('1234', primary));
    assert.ok(await verifyHash('987654', persona));
  });

  it('keeps a hash that is sent back unchanged', async () => {
    const first = withUsers('1234', '987654');
    await hashUserLocks(first);
    const hash = first.jellyfin!.primary!.lock!;
    const resent = withUsers(hash, first.jellyfin!.personas![0].lock);
    await hashUserLocks(resent, first);
    assert.equal(resent.jellyfin!.primary!.lock, hash);
    assert.equal(
      resent.jellyfin!.personas![0].lock,
      first.jellyfin!.personas![0].lock
    );
  });

  it('keeps the stored hash when the same plain PIN is sent again', async () => {
    const stored = withUsers('1234', '987654');
    await hashUserLocks(stored);
    const resave = withUsers('1234', '987654');
    await hashUserLocks(resave, stored);
    assert.equal(
      resave.jellyfin!.primary!.lock,
      stored.jellyfin!.primary!.lock
    );
    assert.equal(
      resave.jellyfin!.personas![0].lock,
      stored.jellyfin!.personas![0].lock
    );
  });

  it('hashes a changed PIN anew', async () => {
    const stored = withUsers('1234');
    await hashUserLocks(stored);
    const changed = withUsers('5678');
    await hashUserLocks(changed, stored);
    const lock = changed.jellyfin!.primary!.lock!;
    assert.notEqual(lock, stored.jellyfin!.primary!.lock);
    assert.ok(await verifyHash('5678', lock));
  });

  it('does not take a hash from a different user', async () => {
    const stored = withUsers('1234', '1234');
    await hashUserLocks(stored);
    const swapped = withUsers(undefined, '1234');
    swapped.jellyfin!.personas![0].id = 'other';
    await hashUserLocks(swapped, stored);
    assert.notEqual(
      swapped.jellyfin!.personas![0].lock,
      stored.jellyfin!.personas![0].lock
    );
  });
});
