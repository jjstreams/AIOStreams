import { randomBytes } from 'node:crypto';
import {
  config as appConfig,
  getTextHash,
  isOwner,
  PRIMARY_ADDRESS_USER,
  PROFILE_PIN_PATTERN,
  verifyHash,
  type PinOnlyClaim,
  type Profile,
  type UserData,
} from '@aiostreams/core';
import { pinOnlyClaim, spendPinAttempt } from './context.js';
import { attemptLimiter } from '../../middlewares/ratelimit.js';

/** A picker address: the configuration it names, and on a profile's own address that profile. */
export interface PickerMount {
  uuid: string;
  encryptedPassword: string;
  /** A profile id, or `PRIMARY_ADDRESS_USER` on the owner's own address. */
  profile?: string;
  /** The code of a profile's own address, lowercase. */
  address?: string;
}

/** The profile a picker sign-in names. */
export interface PickerTarget {
  userData: UserData;
  profile: Profile;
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

/** The owner's own sign-in address. */
export function isPrimaryAddress(mount: PickerMount | undefined): boolean {
  return mount?.profile === PRIMARY_ADDRESS_USER;
}

/** Shorter PINs are too easy to guess once a picker address has leaked. */
export function pinSignsInAlone(pin: string): boolean {
  return (
    PROFILE_PIN_PATTERN.test(pin) &&
    pin.length >= appConfig.jellyfin.pinMinLength
  );
}

/** A bcrypt hash of a random secret, at the cost of a real PIN's or password's. */
let decoyHash: Promise<string> | null = null;
const decoy = () =>
  (decoyHash ??= getTextHash(randomBytes(16).toString('hex')));

/**
 * The PIN compare a refused attempt does not get, against a hash nothing
 * opens, so a refusal takes as long as a wrong PIN and tells nothing.
 */
async function decoyCompare(pin: string): Promise<void> {
  if (PROFILE_PIN_PATTERN.test(pin)) await verifyHash(pin, await decoy());
}

/**
 * An attempt that cannot open anything: it counts in the per-client window
 * and costs a PIN compare, as an attempt that can does.
 */
async function decoyAttempt(
  pin: string,
  client: string,
  who: { uuid: string; profile: Profile } | null
): Promise<void> {
  await spendPinAttempt(ipAttempts, client, 'pin_client_hour', who);
  await decoyCompare(pin);
}

/**
 * Spends one attempt, window by window, so one refused by the short window
 * does not also count towards the day. False once one is used up.
 */
async function takeAttempt(
  uuid: string,
  profile: Profile,
  client: string
): Promise<boolean> {
  const key = `${uuid}:${profile.id}`;
  const who = { uuid, profile };
  return (
    (await spendPinAttempt(shortAttempts, key, 'pin_user_15m', who)) &&
    (await spendPinAttempt(dailyAttempts, key, 'pin_user_day', who)) &&
    (await spendPinAttempt(ipAttempts, client, 'pin_client_hour', who))
  );
}

/**
 * Whether `pin` opens `profile` without the password, counted in the PIN-only windows. `client` is the trusted client
 * address (`trustedClientKey`). Past a limit even the right PIN is refused
 * until that window ends.
 */
export async function pinOnlyUnlocks(
  uuid: string,
  profile: Profile,
  pin: string,
  client: string
): Promise<boolean> {
  const { lock } = profile;
  if (!lock) return false;
  if (!(await takeAttempt(uuid, profile, client))) {
    await decoyCompare(pin);
    return false;
  }
  if (!PROFILE_PIN_PATTERN.test(pin) || !(await verifyHash(pin, lock)))
    return false;
  // The right PIN is not a guess: the short window starts again and the day
  // keeps counting only wrong ones.
  const key = `${uuid}:${profile.id}`;
  await Promise.all([shortAttempts.reset(key), dailyAttempts.release(key)]);
  return true;
}

/** What a PIN-only sign-in hands its token: the owner's claim, or none for another profile. */
export interface PinOnlyGrant {
  pinOnly: PinOnlyClaim | null;
}

/**
 * Whether `pin` alone signs `target` in on `mount`, whose credential stands in
 * for the password; null when it does not. The owner holds the other
 * profiles, so it signs in this way only on its own address, and only with a
 * claim that scopes its session.
 */
export async function pinOnlySignIn(
  mount: PickerMount,
  target: PickerTarget,
  pin: string,
  client: string
): Promise<PinOnlyGrant | null> {
  if (!appConfig.jellyfin.pinSignIn || !pinSignsInAlone(pin)) return null;
  // A user this PIN cannot open costs what one it can does, as on an
  // address nobody has.
  const refuse = async () => {
    await decoyAttempt(pin, client, {
      uuid: mount.uuid,
      profile: target.profile,
    });
    return null;
  };
  let pinOnly: PinOnlyClaim | null = null;
  if (!target.profile.lock) return refuse();
  if (isOwner(target.profile)) {
    if (!isPrimaryAddress(mount)) return refuse();
    // Without a claim the session would act for every profile.
    pinOnly = pinOnlyClaim(target.userData, pin);
    if (!pinOnly) return refuse();
  }
  const opened = await pinOnlyUnlocks(mount.uuid, target.profile, pin, client);
  return opened ? { pinOnly } : null;
}

/**
 * A sign-in on a user's own address that names nobody, or a name the address
 * does not take. It fails, as a wrong PIN on a real address does, after the
 * same bcrypt work: the value tried as the configuration password (whole, and
 * before its last slash), then as a PIN whether or not a window refuses it.
 * Each attempt counts in the per-client window, so trying codes is as slow as
 * trying PINs. Nothing else is touched.
 */
export async function unknownAddressSignIn(
  pw: string,
  client: string
): Promise<null> {
  const hash = await decoy();
  await verifyHash(pw, hash);
  const slash = pw.lastIndexOf('/');
  if (slash > 0) await verifyHash(pw.slice(0, slash), hash);
  if (appConfig.jellyfin.pinSignIn && pinSignsInAlone(pw))
    await decoyAttempt(pw, client, null);
  else await spendPinAttempt(ipAttempts, client, 'pin_client_hour', null);
  return null;
}
