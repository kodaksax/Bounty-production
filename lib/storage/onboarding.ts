/**
 * Shared utilities for reading/writing the per-user onboarding-completed flag
 * in AsyncStorage.
 *
 * All three locations that need to consult this flag (app/index.tsx,
 * app/auth/sign-in-form.tsx, and app/tabs/bounty-app.tsx) import from here so
 * that a single change to the key format is reflected everywhere.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

/** Prefix for the per-user AsyncStorage key for the onboarding-completed flag. */
export const ONBOARDING_COMPLETED_KEY_PREFIX = '@bounty_onboarding_completed:';

/**
 * Device-wide (not per-user) flag: has anyone ever successfully signed in or
 * signed up on this device? Used to distinguish a genuine first-time visitor
 * (never used the app) from a returning user who is simply logged out right
 * now — the former sees the onboarding welcome screen instead of the log-in
 * form; the latter sees the normal log-in form.
 */
export const HAS_SIGNED_IN_BEFORE_KEY = '@bounty_has_signed_in_before';

/** Marks this device as having completed at least one sign-in/sign-up. */
export async function markDeviceHasSignedIn(): Promise<void> {
  try {
    await AsyncStorage.setItem(HAS_SIGNED_IN_BEFORE_KEY, 'true');
  } catch {
    // Best-effort — a failed write just means the next launch may show
    // onboarding again instead of the log-in form, which is harmless.
  }
}

/** Returns true if this device has ever completed a sign-in/sign-up. */
export async function hasDeviceSignedInBefore(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(HAS_SIGNED_IN_BEFORE_KEY)) === 'true';
  } catch {
    return false;
  }
}

/** Returns the per-user AsyncStorage key for the onboarding-completed flag. */
export function getOnboardingCompleteKey(userId: string): string {
  return `${ONBOARDING_COMPLETED_KEY_PREFIX}${userId}`;
}

/** Prefix for the per-user copy of an onboarding profile write that wasn't confirmed. */
export const PENDING_ONBOARDING_PROFILE_KEY_PREFIX = '@bounty_onboarding_pending_profile:';

function pendingProfileKey(userId: string): string {
  return `${PENDING_ONBOARDING_PROFILE_KEY_PREFIX}${userId}`;
}

/**
 * Keeps the answers from onboarding when the profile write at the end of it
 * couldn't be confirmed, so they can be written later (app/tabs/bounty-app.tsx)
 * instead of being lost with the cleared draft. Throws if storage fails.
 */
export async function savePendingOnboardingProfile(
  userId: string,
  update: Record<string, unknown>
): Promise<void> {
  await AsyncStorage.setItem(pendingProfileKey(userId), JSON.stringify(update));
}

/** The unconfirmed onboarding profile write for this user, if any. */
export async function readPendingOnboardingProfile(
  userId: string
): Promise<Record<string, unknown> | null> {
  try {
    const raw = await AsyncStorage.getItem(pendingProfileKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function clearPendingOnboardingProfile(userId: string): Promise<void> {
  try {
    await AsyncStorage.removeItem(pendingProfileKey(userId));
  } catch {
    // A leftover copy is rewritten with the same answers next time; harmless.
  }
}

/**
 * Returns true if the per-user AsyncStorage flag indicates the user already
 * completed onboarding. Used as a fallback when the Supabase profile write
 * failed (e.g. bad network) so the user is not sent back to the username screen.
 */
export async function hasLocalOnboardingFlag(userId: string): Promise<boolean> {
  try {
    const val = await AsyncStorage.getItem(getOnboardingCompleteKey(userId));
    return val === 'true';
  } catch {
    return false;
  }
}
