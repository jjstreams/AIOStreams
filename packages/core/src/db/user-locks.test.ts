import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// Load the core entry point first; config.ts and the services import each other.
import '../index.js';
import { hashUserLocks } from './user-locks.js';
import { isProfileLockHash, type UserData } from './schemas.js';
import { verifyHash } from '../utils/crypto.js';

const withUsers = (ownerLock?: string, profileLock?: string): UserData =>
  ({
    profiles: [
      { id: '', name: 'Owner', address: 'a1b2c3d4e5', lock: ownerLock },
      { id: 'kid', name: 'Kid', history: 'own', lock: profileLock },
    ],
  }) as unknown as UserData;

describe('hashUserLocks', () => {
  it('hashes a plain PIN on the owner and on another profile', async () => {
    const config = withUsers('1234', '987654');
    await hashUserLocks(config);
    const owner = config.profiles![0].lock!;
    const other = config.profiles![1].lock!;
    assert.ok(isProfileLockHash(owner));
    assert.ok(isProfileLockHash(other));
    assert.ok(await verifyHash('1234', owner));
    assert.ok(await verifyHash('987654', other));
  });

  it('keeps a hash that is sent back unchanged', async () => {
    const first = withUsers('1234', '987654');
    await hashUserLocks(first);
    const hash = first.profiles![0].lock!;
    const resent = withUsers(hash, first.profiles![1].lock);
    await hashUserLocks(resent, first);
    assert.equal(resent.profiles![0].lock, hash);
    assert.equal(resent.profiles![1].lock, first.profiles![1].lock);
  });

  it('keeps the stored hash when the same plain PIN is sent again', async () => {
    const stored = withUsers('1234', '987654');
    await hashUserLocks(stored);
    const resave = withUsers('1234', '987654');
    await hashUserLocks(resave, stored);
    assert.equal(resave.profiles![0].lock, stored.profiles![0].lock);
    assert.equal(resave.profiles![1].lock, stored.profiles![1].lock);
  });

  it('hashes a changed PIN anew', async () => {
    const stored = withUsers('1234');
    await hashUserLocks(stored);
    const changed = withUsers('5678');
    await hashUserLocks(changed, stored);
    const lock = changed.profiles![0].lock!;
    assert.notEqual(lock, stored.profiles![0].lock);
    assert.ok(await verifyHash('5678', lock));
  });

  it('does not take a hash from a different user', async () => {
    const stored = withUsers('1234', '1234');
    await hashUserLocks(stored);
    const swapped = withUsers(undefined, '1234');
    swapped.profiles![1].id = 'other';
    await hashUserLocks(swapped, stored);
    assert.notEqual(swapped.profiles![1].lock, stored.profiles![1].lock);
  });

  it('keeps the hashes of a configuration stored before profiles', async () => {
    const hashed = withUsers('1234', '987654');
    await hashUserLocks(hashed);
    const [owner, kid] = hashed.profiles!;
    const stored = {
      jellyfin: { primary: owner, personas: [kid] },
    } as unknown as UserData;
    const resave = withUsers('1234', '987654');
    await hashUserLocks(resave, stored);
    assert.equal(resave.profiles![0].lock, owner.lock);
    assert.equal(resave.profiles![1].lock, kid.lock);
  });
});
