import {
  config as appConfig,
  createLogger,
  PERSONA_PIN_PATTERN,
  PRIMARY_ADDRESS_USER,
  personaUserId,
  verifyHash,
  type JellyfinPersona,
  type PinOnlyClaim,
  type UserData,
} from '@aiostreams/core';
import {
  accountLocked,
  lockOf,
  personaLocked,
  pinOnlyClaim,
} from './context.js';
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
  client: string
): Promise<boolean> {
  const key = `${uuid}:${persona?.id ?? ''}`;
  const spent = !(await shortAttempts.take(key))
    ? 'short'
    : !(await dailyAttempts.take(key))
      ? 'daily'
      : !(await ipAttempts.take(client))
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
 * Whether `pin` opens `persona` (the primary user for `null`) without the
 * password, counted in the PIN-only windows. `client` is the trusted client
 * address (`trustedClientKey`). Past a limit even the right PIN is refused
 * until that window ends.
 */
export async function pinOnlyUnlocks(
  uuid: string,
  userData: Pick<UserData, 'jellyfin'>,
  persona: JellyfinPersona | null,
  pin: string,
  client: string
): Promise<boolean> {
  const lock = lockOf(userData, persona);
  if (!lock) return false;
  if (!(await takeAttempt(uuid, persona, client))) return false;
  if (!PERSONA_PIN_PATTERN.test(pin) || !(await verifyHash(pin, lock)))
    return false;
  // The right PIN is not a guess: the short window starts again and the day
  // keeps counting only wrong ones.
  const key = `${uuid}:${persona?.id ?? ''}`;
  await Promise.all([shortAttempts.reset(key), dailyAttempts.release(key)]);
  return true;
}

/** What a PIN-only sign-in hands its token: a primary user's claim, or none for a persona. */
export interface PinOnlyGrant {
  pinOnly: PinOnlyClaim | null;
}

/**
 * Whether `pin` alone signs `target` in on `mount`, whose credential stands in
 * for the password; null when it does not. The primary user holds the other
 * users, so it signs in this way only on its own address, and only with a
 * claim that scopes its session.
 */
export async function pinOnlySignIn(
  mount: PickerMount,
  target: PickerTarget,
  pin: string,
  client: string
): Promise<PinOnlyGrant | null> {
  if (!appConfig.jellyfin.pinSignIn || !pinSignsInAlone(pin)) return null;
  let pinOnly: PinOnlyClaim | null = null;
  if (target.persona) {
    if (!personaLocked(target.persona)) return null;
  } else {
    if (!isPrimaryAddress(mount) || !accountLocked(target.userData))
      return null;
    // Without a claim the session would act for every user.
    pinOnly = pinOnlyClaim(target.userData, pin);
    if (!pinOnly) return null;
  }
  const opened = await pinOnlyUnlocks(
    mount.uuid,
    target.userData,
    target.persona,
    pin,
    client
  );
  return opened ? { pinOnly } : null;
}
