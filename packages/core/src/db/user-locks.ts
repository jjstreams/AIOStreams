import { isPersonaLockHash, type UserData } from './schemas.js';
import { getTextHash, verifyHash } from '../utils/crypto.js';

type Jellyfin = UserData['jellyfin'];

/** The PIN hash the same user had in the stored config: the primary user, or a persona by id. */
function storedLock(
  stored: Jellyfin,
  personaId: string | null
): string | undefined {
  const user =
    personaId === null
      ? stored?.primary
      : stored?.personas?.find((p) => p.id === personaId);
  return user?.lock && isPersonaLockHash(user.lock) ? user.lock : undefined;
}

/**
 * Replaces every plain PIN in `config` with a hash, so a PIN is never stored
 * plain. A hash sent back stays as it is, and a plain PIN that matches the hash
 * the same user already has keeps that hash: a client's session is tied to the
 * hash, so a client that sends the whole config again does not sign everyone
 * out.
 */
export async function hashUserLocks(
  config: UserData,
  stored?: Pick<UserData, 'jellyfin'> | null
): Promise<void> {
  const users = [
    { user: config.jellyfin?.primary, id: null },
    ...(config.jellyfin?.personas ?? []).map((p) => ({ user: p, id: p.id })),
  ];
  for (const { user, id } of users) {
    if (!user?.lock || isPersonaLockHash(user.lock)) continue;
    const previous = storedLock(stored?.jellyfin, id);
    user.lock =
      previous && (await verifyHash(user.lock, previous))
        ? previous
        : await getTextHash(user.lock);
  }
}
