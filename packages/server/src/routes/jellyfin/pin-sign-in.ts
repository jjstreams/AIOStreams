import {
  config as appConfig,
  PERSONA_PIN_PATTERN,
  PRIMARY_ADDRESS_USER,
  type JellyfinPersona,
  type UserData,
} from '@aiostreams/core';
import { accountLocked, personaLocked, userUnlocks } from './context.js';

/** A picker address: the configuration it names, and on a user's own address that user. */
export interface PickerMount {
  uuid: string;
  encryptedPassword: string;
  /** A persona id, or `PRIMARY_ADDRESS_USER` on the primary user's own address. */
  persona?: string;
}

/** The user a picker sign-in names: a persona, or the primary user for `null`. */
export interface PickerTarget {
  userData: UserData;
  persona: JellyfinPersona | null;
}

/** The primary user's own sign-in address. */
export function isPrimaryAddress(mount: PickerMount | undefined): boolean {
  return mount?.persona === PRIMARY_ADDRESS_USER;
}

/** Shorter PINs are too easy to guess once a picker address has leaked. */
export function pinSignsInAlone(pin: string): boolean {
  return (
    PERSONA_PIN_PATTERN.test(pin) &&
    pin.length >= appConfig.jellyfin.pinMinLength
  );
}

/**
 * Whether `pin` alone signs `target` in on `mount`, whose credential stands in
 * for the password. The primary user holds the other users, so it signs in
 * this way only on its own address. Wrong PINs count towards the lockout.
 */
export async function pinOnlySignIn(
  mount: PickerMount,
  target: PickerTarget,
  pin: string
): Promise<boolean> {
  if (!appConfig.jellyfin.pinSignIn || !pinSignsInAlone(pin)) return false;
  const locked = target.persona
    ? personaLocked(target.persona)
    : isPrimaryAddress(mount) && accountLocked(target.userData);
  return (
    locked && userUnlocks(mount.uuid, target.userData, target.persona, pin)
  );
}
