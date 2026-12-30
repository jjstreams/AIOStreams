import { constants } from '../../utils/index.js';
import { getDb } from '../db.js';
import type { DbDriver } from '../driver/types.js';
import { join, sql } from '../sql.js';
import type { Profile } from '../schemas.js';
import { isOwner } from '../../utils/profiles.js';

/**
 * Stands for the primary user in `persona`. A persona id starts with a letter
 * or digit, so it cannot be one.
 */
export const PRIMARY_ADDRESS_USER = '@primary';

/** What a user's own sign-in address opens. */
export interface JellyfinAddressTarget {
  uuid: string;
  encryptedPassword: string;
  /** The profile id, or `PRIMARY_ADDRESS_USER` for the owner. */
  profile: string;
}

interface AddressRow {
  uuid: string;
  persona: string;
  encrypted_password: string;
  [k: string]: unknown;
}

/**
 * Bounds how long a changed or removed address keeps working, and a new one
 * stays unknown, on a replica that did not write it.
 */
const ADDRESS_TTL_MS = 15_000;
/** Codes kept, found or not, least recently used dropped first. */
const ADDRESS_CACHE_SIZE = 10_000;

export class JellyfinAddressRepository {
  /**
   * Found and unknown codes alike, so a repeat request takes as long for
   * either and probing does not reach the database each time. Bounded, so
   * probing cannot grow it.
   */
  private static cache = new Map<
    string,
    { value: JellyfinAddressTarget | null; at: number }
  >();

  static async resolve(code: string): Promise<JellyfinAddressTarget | null> {
    const cached = this.cache.get(code);
    this.cache.delete(code);
    if (cached && Date.now() - cached.at < ADDRESS_TTL_MS) {
      this.cache.set(code, cached);
      return cached.value;
    }
    const row = await getDb().maybeOne<AddressRow>(
      sql`SELECT uuid, persona, encrypted_password FROM jellyfin_user_addresses
           WHERE code = ${code}`
    );
    const value = row
      ? {
          uuid: row.uuid,
          encryptedPassword: row.encrypted_password,
          profile: row.persona,
        }
      : null;
    if (this.cache.size >= ADDRESS_CACHE_SIZE)
      this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(code, { value, at: Date.now() });
    return value;
  }

  /** Drops what this replica holds for the configuration, and for codes it now has. */
  private static forget(uuid: string, codes: string[] = []): void {
    for (const [code, entry] of this.cache)
      if (entry.value?.uuid === uuid) this.cache.delete(code);
    for (const code of codes) this.cache.delete(code);
  }

  /**
   * Makes the stored addresses those of the configuration's owner and hidden
   * profiles. Takes the save's transaction, so a refused address refuses the
   * save.
   */
  static async syncForUuid(
    tx: DbDriver,
    uuid: string,
    encryptedPassword: string,
    profiles: Profile[]
  ): Promise<void> {
    const wanted = profiles.flatMap((p) => {
      if (!p.address || (!isOwner(p) && !p.hidden)) return [];
      return [
        {
          id: isOwner(p) ? PRIMARY_ADDRESS_USER : p.id,
          name: p.name || 'The owner',
          address: p.address,
        },
      ];
    });
    if (wanted.length) {
      const taken = await tx.query<{ code: string }>(
        sql`SELECT code FROM jellyfin_user_addresses
             WHERE uuid <> ${uuid}
               AND code IN (${join(wanted.map((p) => sql`${p.address}`))})`
      );
      if (taken.length) {
        const name = wanted.find((p) => p.address === taken[0].code)?.name;
        throw new constants.APIError(
          constants.ErrorCode.USER_INVALID_CONFIG,
          undefined,
          `${name}’s sign-in address is already in use. Make a new one.`
        );
      }
    }
    await tx.exec(
      sql`DELETE FROM jellyfin_user_addresses WHERE uuid = ${uuid}`
    );
    for (const profile of wanted) {
      await tx.exec(
        sql`INSERT INTO jellyfin_user_addresses (code, uuid, persona, encrypted_password)
            VALUES (${profile.address}, ${uuid}, ${profile.id}, ${encryptedPassword})`
      );
    }
    this.forget(
      uuid,
      wanted.map((p) => p.address!)
    );
  }

  /** Refreshes the stored blob after a password change, in the change's transaction. */
  static async reencryptForUuid(
    tx: DbDriver,
    uuid: string,
    encryptedPassword: string
  ): Promise<void> {
    await tx.exec(
      sql`UPDATE jellyfin_user_addresses
             SET encrypted_password = ${encryptedPassword}
           WHERE uuid = ${uuid}`
    );
    this.forget(uuid);
  }
}
