import { isProfileLockHash, type Profile, type UserData } from './schemas.js';
import { getTextHash, verifyHash } from '../utils/crypto.js';
import { migrateProfiles } from '../utils/profiles.js';

type StoredConfig = Pick<UserData, 'profiles' | 'jellyfin'>;

/** The profiles of a stored config, which may predate `profiles`. */
function storedProfiles(stored: StoredConfig | null | undefined): Profile[] {
  if (!stored) return [];
  const copy = { ...stored };
  migrateProfiles(copy);
  return copy.profiles ?? [];
}

/**
 * Replaces every plain PIN in `config` with a hash, so a PIN is never stored
 * plain. A hash sent back stays as it is, and a plain PIN that matches the hash
 * the same profile already has keeps that hash: a client's session is tied to
 * the hash, so a client that sends the whole config again does not sign
 * everyone out.
 */
export async function hashUserLocks(
  config: UserData,
  stored?: StoredConfig | null
): Promise<void> {
  migrateProfiles(config);
  const before = storedProfiles(stored);
  for (const profile of config.profiles ?? []) {
    if (!profile.lock || isProfileLockHash(profile.lock)) continue;
    const previous = before.find((p) => p.id === profile.id)?.lock;
    profile.lock =
      previous &&
      isProfileLockHash(previous) &&
      (await verifyHash(profile.lock, previous))
        ? previous
        : await getTextHash(profile.lock);
  }
}
