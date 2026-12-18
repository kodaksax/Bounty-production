/**
 * Account Deletion Service
 * Handles secure account deletion and data cleanup
 * 
 * NOTE: As of migration 20251117_safe_user_deletion.sql, the database automatically
 * handles cleanup via a trigger function that:
 * - Archives active bounties
 * - Refunds escrowed funds
 * - Releases hunter assignments
 * - Rejects pending applications
 * - Cleans up notifications
 * 
 * This means users can be safely deleted even with active bounties, escrow, etc.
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
import { supabase } from '../supabase';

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
      key.startsWith(ONBOARDING_COMPLETED_KEY_PREFIX) ||
      key.startsWith(`${onboardingDraftKeyFor(null)}:`)
    );

    await AsyncStorage.multiRemove([...new Set([...keysToRemove, ...userSpecificKeys])]);
  } catch (error) {
    console.error('[AccountDeletion] Error clearing local data:', error);
  }
}

/**
 * Get information about what will happen when user deletes their account
 * This provides transparency to users about the cleanup process
 */
async function getAccountDeletionInfo(userId: string): Promise<{
  activeBounties: number;
  workingOnBounties: number;
  escrowAmount: number;
  pendingApplications: number;
}> {
  let activeBounties = 0;
  let workingOnBounties = 0;
  let escrowAmount = 0;
  let pendingApplications = 0;

  // Count active bounties created by user
  try {
    const { count, error } = await supabase
      .from('bounties')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .in('status', ['open', 'in_progress']);
    
    if (!error && count !== null) {
      activeBounties = count;
    }
  } catch (e) {
    console.error('[AccountDeletion] Failed to count created bounties:', e);
  }

  // Count bounties user is working on
  try {
    const { count, error } = await supabase
      .from('bounties')
      .select('id', { count: 'exact', head: true })
      .eq('accepted_by', userId)
      .eq('status', 'in_progress');
    
    if (!error && count !== null) {
      workingOnBounties = count;
    }
  } catch (e) {
    console.error('[AccountDeletion] Failed to count accepted bounties:', e);
  }

  // Calculate escrow amount
  try {
    const { data: transactions, error } = await supabase
      .from('wallet_transactions')
      .select('amount')
      .eq('user_id', userId)
      .eq('type', 'escrow')
      .eq('status', 'pending');
    
    if (!error && transactions) {
      escrowAmount = transactions.reduce((sum: number, tx: any) => sum + (tx.amount || 0), 0);
    }
  } catch (e) {
    console.error('[AccountDeletion] Failed to calculate escrow:', e);
  }

  // Count pending applications
  try {
    const { count, error } = await supabase
      .from('bounty_requests')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('status', 'pending');
    
    if (!error && count !== null) {
      pendingApplications = count;
    }
  } catch (e) {
    console.error('[AccountDeletion] Failed to count applications:', e);
  }

  return {
    activeBounties,
    workingOnBounties,
    escrowAmount,
    pendingApplications,
  };
}

/**
 * Delete user account and all associated data
 * 
 * The database trigger (handle_user_deletion_cleanup) automatically handles:
 * - Archiving active bounties
 * - Refunding escrowed funds
 * - Releasing hunter assignments
 * - Rejecting pending applications
 * - Cleaning up notifications and personal data
 * 
 * Deletion is performed only by the server endpoint. When it can't be
 * reached or doesn't confirm, the result is `success: false` with fixed copy
 * and `retryable` set when trying again makes sense; nothing is deleted from
 * the client.
 *
 * @returns Promise that resolves when deletion completes
 */
export async function deleteUserAccount(): Promise<{
  success: boolean;
  message: string;
  /** The user can try again (network, timeout, server error). */
  retryable?: boolean;
  info?: {
    activeBounties: number;
    workingOnBounties: number;
    escrowAmount: number;
    pendingApplications: number;
  };
}> {
  try {
    // First try to get the session which includes user info
    const { data: { session }, error: sessionError } = await supabase.auth.getSession();
    
    if (sessionError) {
      console.error('[AccountDeletion] Session error:', sessionError);
      return {
        success: false,
        message: 'Failed to verify authentication. Please try signing out and signing in again.',
      };
    }
    
    if (!session) {
      return {
        success: false,
        message: 'No active session found. Please sign in again to delete your account.',
      };
    }

    const userId = session.user.id;
    const accessToken = session.access_token;

    // Get information about what will be cleaned up
    const info = await getAccountDeletionInfo(userId);

    // Build informative message about what will happen
    const cleanupDetails: string[] = [];
    if (info.activeBounties > 0) {
      cleanupDetails.push(`${info.activeBounties} active bounty/bounties will be archived`);
    }
    if (info.workingOnBounties > 0) {
      cleanupDetails.push(`${info.workingOnBounties} bounty/bounties you're working on will be reopened`);
    }
    if (info.escrowAmount > 0) {
      cleanupDetails.push(`$${info.escrowAmount.toFixed(2)} in escrow will be refunded`);
    }
    if (info.pendingApplications > 0) {
      cleanupDetails.push(`${info.pendingApplications} pending application(s) will be rejected`);
    }

    // Call the backend API to delete the user
    // The backend has the service role key to properly delete from auth.users
    const apiBaseUrl = getApiBaseUrl(3001); // Use port 3001 for the api server (matches server.js)
    
    
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      try {
        controller.abort();
      } catch (abortErr) {
        console.error('[AccountDeletion] AbortController abort failed:', abortErr);
      }
    }, 30000);

    // Deletion happens only on the server. If the request fails, nothing is
    // deleted from this device either: the user is told what happened and can
    // try again.
    let response: Response;
    try {
      response = await fetch(`${apiBaseUrl}/auth/delete-account`, {
        method: 'DELETE',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          // Omit Content-Type to prevent Fastify empty JSON body error when no body is sent
        },
        // No body needed; server only relies on auth token. If you later need meta, send body: '{}'
        signal: controller.signal,
      });
    } catch (fetchError: any) {
      const timedOut = fetchError?.name === 'AbortError';
      console.error('[AccountDeletion] Delete request failed:', timedOut ? 'timeout' : 'network');
      return {
        success: false,
        retryable: true,
        message: timedOut ? ACCOUNT_DELETION_COPY.timeout : ACCOUNT_DELETION_COPY.unreachable,
        info,
      };
    } finally {
      clearTimeout(timeoutId);
    }

    if (!response.ok) {
      console.error('[AccountDeletion] API deletion failed:', { status: response.status });
      return { success: false, ...messageForStatus(response.status), info };
    }

    let result: any = null;
    try {
      result = await response.json();
    } catch {
      result = null;
    }

    // Only an explicit success from the server counts. A 2xx without it (an
    // unreadable body, e.g. a captive portal page) is not a confirmation.
    if (!result || result.success !== true) {
      console.error('[AccountDeletion] API deletion not confirmed:', { status: response.status });
      return {
        success: false,
        retryable: true,
        message: result ? ACCOUNT_DELETION_COPY.server : ACCOUNT_DELETION_COPY.notConfirmed,
        info,
      };
    }

    // The backend's admin.deleteUser can itself fail and fall back to a
    // profile-only deletion (supabase/functions/auth/index.ts) — the auth
    // identity survives, so this email can never be re-registered and,
    // more importantly, the account can still authenticate. Surface this
    // loudly instead of reporting a silent full success: this is what a
    // later "email already registered" on an email the user believes was
    // deleted traces back to.
    if (result.warning === 'partial_deletion_auth_identity_retained') {
      console.error(
        '[AccountDeletion] PARTIAL DELETION: profile removed but auth identity retained for user',
        userId
      );
    }

    // Clear all local user data before signing out
    await clearLocalUserData(userId);

    // Sign out after the server confirmed the deletion. If the sign-out
    // request itself fails, the session is still removed from this device.
    await signOutOnThisDevice({ scope: 'global' });

    return {
      success: true,
      message: 'Account deleted successfully.\n\n' +
               (cleanupDetails.length > 0 ? 'The following actions were taken:\n- ' + cleanupDetails.join('\n- ') : '') +
               (result.warning === 'partial_deletion_auth_identity_retained'
                 ? '\n\nNote: some account data could not be fully removed. Contact support if you plan to sign up again with the same email.'
                 : ''),
      info,
    };
  } catch (error: any) {
    // Reached only before the delete request was sent.
    console.error('[AccountDeletion] Unexpected error:', error);
    return {
      success: false,
      retryable: true,
      message: ACCOUNT_DELETION_COPY.unexpected,
    };
  }
}
