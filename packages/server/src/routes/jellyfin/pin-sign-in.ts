import {
  config as appConfig,
  createLogger,
  PERSONA_PIN_PATTERN,
  PRIMARY_ADDRESS_USER,
  personaUserId,
  verifyHash,
  type JellyfinPersona,
  type UserData,
} from '@aiostreams/core';
import { accountLocked, lockOf, personaLocked } from './context.js';
import { attemptLimiter } from '../../middlewares/ratelimit.js';

const logger = createLogger('jellyfin');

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

/*
 * PIN-only sign-in is counted apart from the PIN typed after the password, so
 * someone guessing on an address cannot lock its user out of signing in with
 * the password. Shared across replicas when Redis is set.
 */
export const PIN_ONLY_LIMITS = {
  /** Attempts per user in a short window; the right PIN starts it again. */
  short: { windowSeconds: 15 * 60, max: 5 },
  /** Wrong PINs per user in a day, so guessing cannot go on at the short rate. */
  daily: { windowSeconds: 24 * 3600, max: 20 },
  /** Attempts from one address across every user. */
  ip: { windowSeconds: 3600, max: 30 },
} as const;

const shortAttempts = attemptLimiter(
  PIN_ONLY_LIMITS.short.windowSeconds,
  PIN_ONLY_LIMITS.short.max,
  'jellyfin-pin-only'
);
const dailyAttempts = attemptLimiter(
  PIN_ONLY_LIMITS.daily.windowSeconds,
  PIN_ONLY_LIMITS.daily.max,
  'jellyfin-pin-only-day'
);
const ipAttempts = attemptLimiter(
  PIN_ONLY_LIMITS.ip.windowSeconds,
  PIN_ONLY_LIMITS.ip.max,
  'jellyfin-pin-only-ip'
);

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
 * Spends one attempt, window by window, so one refused by the short window
 * does not also count towards the day. False, and logged, once one is used up.
 */
async function takeAttempt(
  uuid: string,
  persona: JellyfinPersona | null,
  ip: string | undefined
): Promise<boolean> {
  const key = `${uuid}:${persona?.id ?? ''}`;
  const spent = !(await shortAttempts.take(key))
    ? 'short'
    : !(await dailyAttempts.take(key))
      ? 'daily'
      : ip && !(await ipAttempts.take(ip))
        ? 'ip'
        : null;
  if (!spent) return true;
  // Stable and free of the address, so it can be alerted on.
  logger.warn(
    { uuid, userId: personaUserId(uuid, persona?.id ?? ''), limit: spent },
    'user pin locked out'
  );
  return false;
}

/**
 * Whether `pin` alone signs `target` in on `mount`, whose credential stands in
 * for the password. The primary user holds the other users, so it signs in
 * this way only on its own address. Past a limit even the right PIN is
 * refused until that window ends.
 */
export async function pinOnlySignIn(
  mount: PickerMount,
  target: PickerTarget,
  pin: string,
  ip?: string
): Promise<boolean> {
  if (!appConfig.jellyfin.pinSignIn || !pinSignsInAlone(pin)) return false;
  const locked = target.persona
    ? personaLocked(target.persona)
    : isPrimaryAddress(mount) && accountLocked(target.userData);
  const lock = lockOf(target.userData, target.persona);
  if (!locked || !lock) return false;
  if (!(await takeAttempt(mount.uuid, target.persona, ip))) return false;
  if (!(await verifyHash(pin, lock))) return false;
  // The right PIN is not a guess: the short window starts again and the day
  // keeps counting only wrong ones.
  const key = `${mount.uuid}:${target.persona?.id ?? ''}`;
  await Promise.all([shortAttempts.reset(key), dailyAttempts.release(key)]);
  return true;
}
