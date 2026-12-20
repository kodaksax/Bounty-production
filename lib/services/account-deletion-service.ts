/**
 * Account deletion, from the app's side.
 *
 * The server decides whether an account can go (#1163): not while a job is in
 * progress, a dispute is open, or money is held, on its way or in the wallet.
 * checkAccountDeletion() asks; deleteUserAccount() deletes, and the server
 * checks again. Nothing is ever deleted from here.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { signOutOnThisDevice } from '../auth/sign-out';
import { getApiBaseUrl } from '../config/api';
import { storageKeyFor as onboardingDraftKeyFor } from '../context/onboarding-context';
import { ACQUISITION_QUESTION_KEY_PREFIX } from '../onboarding/acquisition-question';
import {
  getOnboardingCompleteKey,
  HAS_SIGNED_IN_BEFORE_KEY,
  ONBOARDING_COMPLETED_KEY_PREFIX,
} from '../storage/onboarding';
import { WORK_DRAFT_KEY_PREFIX } from '../storage/work-draft';
import { supabase } from '../supabase';
import type { DeletionCheck, DeletionReason } from '../utils/account-deletion-copy';

/**
 * What the user is told when deletion does not complete. Fixed copy: server
 * and network error text is logged, never shown.
 */
export const ACCOUNT_DELETION_COPY = {
  unreachable:
    "We couldn't reach the server — your account was not deleted. Check your connection and try again.",
  timeout:
    "The server didn't answer in time, so we couldn't confirm your account was deleted. Check your connection and try again.",
  notConfirmed:
    "We couldn't confirm your account was deleted. Please try again, or contact support if this keeps happening.",
  sessionEnded: 'Your session has ended. Sign in again, then delete your account from Settings.',
  rateLimited: 'Too many attempts. Please wait a moment and try again.',
  server:
    'Something went wrong on our side and your account was not deleted. Please try again, or contact support if this keeps happening.',
  unexpected: 'Something went wrong and your account was not deleted. Please try again.',
  notChecked:
    "We couldn't check whether you have a job or money on Bounty, so your account was not deleted. Please try again.",
} as const;

/** Copy for a non-2xx answer from the delete-account endpoint. */
function messageForStatus(status: number): { message: string; retryable: boolean } {
  if (status === 401 || status === 403) return { message: ACCOUNT_DELETION_COPY.sessionEnded, retryable: false };
  if (status === 429) return { message: ACCOUNT_DELETION_COPY.rateLimited, retryable: true };
  // A gateway timeout can arrive while the function keeps running.
  if (status === 502 || status === 504) return { message: ACCOUNT_DELETION_COPY.notConfirmed, retryable: true };
  return { message: ACCOUNT_DELETION_COPY.server, retryable: true };
}

/**
 * Clear all local storage data for the deleted account so a later sign-up on
 * this device — same email/new email, doesn't matter — starts genuinely
 * fresh instead of resuming this account's state.
 *
 * Deliberately imports the real key names/helpers from the modules that own
 * them (lib/storage/onboarding.ts, lib/context/onboarding-context.tsx)
 * instead of re-typing them here: a prior hardcoded copy of this list
 * (`@bounty_onboarding_complete`, `@bounty_onboarding_completed` with no
 * `:userId` suffix) had drifted out of sync with the keys those modules
 * actually write, so this function was silently a no-op for onboarding state
 * — a deleted-and-recreated account on the same device could resume the
 * deleted account's in-progress onboarding draft and welcome-screen
 * experiment arm instead of starting over.
 *
 * `HAS_SIGNED_IN_BEFORE_KEY` is device-wide, not account-scoped, but is
 * cleared here too: deleting the only account this device ever had should
 * make the device behave like a first-time install again (onboarding
 * welcome, not the returning-user sign-in form) rather than leaving a stale
 * "this device has signed in before" flag pointed at an account that no
 * longer exists.
 */
async function clearLocalUserData(userId: string): Promise<void> {
  try {
    const keysToRemove = [
      getOnboardingCompleteKey(userId),
      onboardingDraftKeyFor(userId),
      `${ACQUISITION_QUESTION_KEY_PREFIX}${userId}`,
      onboardingDraftKeyFor(null), // anon pre-auth draft, in case it never migrated
      HAS_SIGNED_IN_BEFORE_KEY,
      // Legacy / non-onboarding local caches.
      'BE:userProfile',
      'BE:allProfiles',
      'BE:acceptedLegal',
      'BE:isAdmin',
      'BE:adminTabEnabled',
      'BE:adminVerifiedAt',
      'profileData',
      'profileSkills',
    ];

    // Also clear any user-specific keys (those with userId in them),
    // including other accounts' leftovers on a shared device and any
    // onboarding-completed/draft flag not already covered above.
    const allKeys = await AsyncStorage.getAllKeys();
    const userSpecificKeys = allKeys.filter(key =>
      key.includes('BE:userProfile:') ||
      key.includes('profileData:') ||
      key.includes('profileSkills:') ||
      key.startsWith(WORK_DRAFT_KEY_PREFIX) ||
      key.startsWith(ONBOARDING_COMPLETED_KEY_PREFIX) ||
      key.startsWith(`${onboardingDraftKeyFor(null)}:`)
    );

    await AsyncStorage.multiRemove([...new Set([...keysToRemove, ...userSpecificKeys])]);
  } catch (error) {
    console.error('[AccountDeletion] Error clearing local data:', error);
  }
}

const REQUEST_TIMEOUT_MS = 30000;

type Answer =
  | { kind: 'response'; response: Response; body: any }
  | { kind: 'failed'; message: string; retryable: boolean };

/** One request to the delete-account endpoint as the signed-in person. */
async function callDeleteAccount(method: 'GET' | 'DELETE', accessToken: string): Promise<Answer> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${getApiBaseUrl(3001)}/auth/delete-account`, {
      method,
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });
    const body = await response.json().catch(() => null);
    return { kind: 'response', response, body };
  } catch (error: any) {
    const timedOut = error?.name === 'AbortError';
    console.error(`[AccountDeletion] ${method} failed:`, timedOut ? 'timeout' : 'network');
    if (method === 'GET') return { kind: 'failed', message: ACCOUNT_DELETION_COPY.notChecked, retryable: true };
    return {
      kind: 'failed',
      message: timedOut ? ACCOUNT_DELETION_COPY.timeout : ACCOUNT_DELETION_COPY.unreachable,
      retryable: true,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/** The signed-in person, or the copy to show when there is none. */
async function currentSession(): Promise<{ userId: string; accessToken: string } | { message: string }> {
  const { data, error } = await supabase.auth.getSession();
  if (error || !data.session) {
    if (error) console.error('[AccountDeletion] Session error:', error);
    return { message: ACCOUNT_DELETION_COPY.sessionEnded };
  }
  return { userId: data.session.user.id, accessToken: data.session.access_token };
}

function reasonsIn(body: any): DeletionReason[] | null {
  return Array.isArray(body?.reasons) ? (body.reasons as DeletionReason[]) : null;
}

/**
 * What has to be settled before this account can be deleted, and what deleting
 * would take with it. Changes nothing.
 */
export async function checkAccountDeletion(): Promise<
  { ok: true; check: DeletionCheck } | { ok: false; message: string; retryable: boolean }
> {
  const session = await currentSession();
  if ('message' in session) return { ok: false, message: session.message, retryable: false };

  const answer = await callDeleteAccount('GET', session.accessToken);
  if (answer.kind === 'failed') return { ok: false, message: answer.message, retryable: answer.retryable };

  const { response, body } = answer;
  if (response.status === 401 || response.status === 403 || response.status === 429) {
    return { ok: false, ...messageForStatus(response.status) };
  }
  const reasons = reasonsIn(body);
  // Anything that isn't a clear answer is "we don't know", never "go ahead".
  if (!response.ok || !reasons) {
    console.error('[AccountDeletion] Check not answered:', { status: response.status });
    return { ok: false, message: ACCOUNT_DELETION_COPY.notChecked, retryable: true };
  }
  return {
    ok: true,
    check: {
      reasons,
      openJobs: Number(body.open_jobs) || 0,
      pendingOffers: Number(body.pending_offers) || 0,
      givenUp: Number(body.given_up) || 0,
    },
  };
}

/**
 * Deletes the account on the server and, once it confirms, signs this device
 * out and clears what it stored for the account. If the server doesn't
 * confirm, nothing is removed here either.
 *
 * `reasons` is set when something has to be settled first: it came up after
 * checkAccountDeletion(), for example being hired a moment ago.
 */
export async function deleteUserAccount(): Promise<{
  success: boolean;
  message: string;
  /** The person can try again (network, timeout, server error). */
  retryable?: boolean;
  reasons?: DeletionReason[];
}> {
  try {
    const session = await currentSession();
    if ('message' in session) return { success: false, retryable: false, message: session.message };

    const answer = await callDeleteAccount('DELETE', session.accessToken);
    if (answer.kind === 'failed') return { success: false, message: answer.message, retryable: answer.retryable };

    const { response, body } = answer;
    if (response.status === 409) {
      const reasons = reasonsIn(body);
      if (reasons?.length) return { success: false, retryable: false, message: ACCOUNT_DELETION_COPY.server, reasons };
    }
    if (!response.ok) {
      console.error('[AccountDeletion] API deletion failed:', { status: response.status });
      return { success: false, ...messageForStatus(response.status) };
    }

    // Only an explicit success from the server counts. A 2xx without it (an
    // unreadable body, e.g. a captive portal page) is not a confirmation. A
    // warning means only part of the account went (older servers), which is
    // not a deletion: the sign-in still exists.
    if (body?.success !== true || body.warning) {
      console.error('[AccountDeletion] API deletion not confirmed:', {
        status: response.status,
        warning: body?.warning ?? null,
      });
      return {
        success: false,
        retryable: !body?.warning,
        message: body && !body.warning ? ACCOUNT_DELETION_COPY.server : ACCOUNT_DELETION_COPY.notConfirmed,
      };
    }

    // Clear all local user data before signing out
    await clearLocalUserData(session.userId);

    // Sign out after the server confirmed the deletion. If the sign-out
    // request itself fails, the session is still removed from this device.
    await signOutOnThisDevice({ scope: 'global' });

    return { success: true, message: 'Your account has been deleted.' };
  } catch (error: any) {
    // Reached only before the delete request was sent.
    console.error('[AccountDeletion] Unexpected error:', error);
    return { success: false, retryable: true, message: ACCOUNT_DELETION_COPY.unexpected };
  }
}
