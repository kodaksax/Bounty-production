// lib/services/application-withdrawal.ts
//
// Shared "hunter retracts their pending application" operation, extracted from
// the byte-identical handlers in app/tabs/postings-screen.tsx and
// the old app/tabs/inbox-screen.tsx (now hooks/useJobManagement.ts) so the success-only analytics contract lives in
// one place and can be unit-tested.

import { hideBountyForHunter } from '../utils/hunter-hidden-bounties';
import { normalizeReadError, toThrownAppError } from '../utils/read-error';
import { analyticsService } from './analytics-service';
import { bountyRequestService } from './bounty-request-service';
import { reportError } from './monitoring';

export type WithdrawApplicationSurface = 'my_postings' | 'inbox' | 'hunter_detail';

export interface WithdrawApplicationParams {
  bountyId: string | number;
  /** Must be resolved before we can scope the lookup to the current hunter. */
  currentUserId: string | undefined;
  surface: WithdrawApplicationSurface;
}

export interface WithdrawApplicationResult {
  applicationId: string;
}

/**
 * The hunter's own applications for one bounty. A failed lookup throws a
 * connection error (an Error carrying AppError fields, so `err.message` is the
 * user copy): resolving `[]` here used to tell an offline hunter "No
 * application found" while their offer was still live.
 */
async function getOwnApplications(
  bountyId: string | number,
  userId: string,
  status: 'pending' | undefined,
  operation: string
) {
  try {
    return await bountyRequestService.getAll({
      bountyId: String(bountyId),
      userId,
      ...(status ? { status } : {}),
      throwOnError: true,
    });
  } catch (err) {
    const appError = normalizeReadError(err, { operation, workflow: 'bounty' });
    reportError(appError);
    throw toThrownAppError(appError);
  }
}

/**
 * Delete the current user's still-pending application for `bountyId`.
 *
 * Emits the canonical `application_withdrawn` event ONLY after the delete
 * actually succeeds — a "no application found" lookup or a failed delete
 * throws instead, so the caller surfaces an error without a misleading
 * analytics event ever firing. The analytics call is fire-and-forget with an
 * explicit `.catch`, so a rejected analytics promise can never bubble.
 */
export async function withdrawApplication(
  params: WithdrawApplicationParams
): Promise<WithdrawApplicationResult> {
  const { bountyId, currentUserId, surface } = params;

  if (!currentUserId) {
    throw new Error('You must be signed in to withdraw an application.');
  }

  // Scope the lookup to pending applications so the intent matches what the
  // hunter delete policy allows (own row, still pending). A non-pending row
  // deletes zero rows under RLS and would report a false success.
  const pending = await getOwnApplications(bountyId, currentUserId, 'pending', 'application.withdraw.lookup');

  if (pending.length === 0) {
    // Distinguish "never existed" from an application that existed but is no
    // longer eligible for withdrawal so the hunter sees the right recovery.
    const all = await getOwnApplications(bountyId, currentUserId, undefined, 'application.withdraw.lookup');
    const existingNonPending = all.find((r) => r.status !== 'pending');
    if (existingNonPending?.status === 'accepted') {
      throw new Error(
        'This application has already been accepted and can no longer be withdrawn.'
      );
    }
    if (existingNonPending?.status === 'rejected') {
      throw new Error(
        'This application has already been rejected and can no longer be withdrawn.'
      );
    }
    if (existingNonPending) {
      throw new Error(
        'This application is no longer pending and can no longer be withdrawn.'
      );
    }
    throw new Error('No application found for this bounty');
  }

  const request = pending[0];
  const success = await bountyRequestService.delete(request.id);

  if (!success) {
    throw new Error('Failed to withdraw application');
  }

  void analyticsService
    .trackEvent('application_withdrawn', {
      role: 'hunter',
      bounty_id: String(bountyId),
      application_id: String(request.id),
      surface,
    })
    .catch(() => {});

  return { applicationId: String(request.id) };
}

/**
 * Take the current user's already-rejected application for `bountyId` off
 * their "My Bounties" work list.
 *
 * Unlike `withdrawApplication` (which deletes a still-pending row), this never
 * deletes anything. Rejected rows are the source of the request-outcome
 * metrics (`poster_declined`, `expired_no_response`, ... — see migration
 * 20260925220000), so discarding one only records a per-hunter hide via
 * hideBountyForHunter, the same store the "Hide" action on a finished card
 * uses. (The earlier delete-based version needed an RLS change,
 * 20260908000000, that never reached production, so every discard failed —
 * #876.) Callers must also add the bounty id to their in-memory hidden set.
 *
 * Emits `application_discarded` ONLY after the hide is recorded, for the same
 * reason `withdrawApplication` guards its analytics emit.
 */
export async function discardApplication(
  params: WithdrawApplicationParams
): Promise<WithdrawApplicationResult> {
  const { bountyId, currentUserId, surface } = params;

  if (!currentUserId) {
    throw new Error('You must be signed in to discard an application.');
  }

  const all = await getOwnApplications(bountyId, currentUserId, undefined, 'application.discard.lookup');

  const rejected = all.find((r) => r.status === 'rejected');

  if (!rejected) {
    // Distinguish "never existed" from an application that exists but isn't
    // eligible to be discarded yet, so the hunter sees the right recovery.
    const existingOther = all[0];
    if (existingOther?.status === 'pending') {
      throw new Error(
        'This application is still pending and cannot be discarded yet.'
      );
    }
    if (existingOther?.status === 'accepted') {
      throw new Error(
        'This application has already been accepted and cannot be discarded.'
      );
    }
    throw new Error('No rejected application found for this bounty');
  }

  try {
    await hideBountyForHunter(currentUserId, bountyId);
  } catch {
    throw new Error('Failed to discard application');
  }

  void analyticsService
    .trackEvent('application_discarded', {
      role: 'hunter',
      bounty_id: String(bountyId),
      application_id: String(rejected.id),
      surface,
    })
    .catch(() => {});

  return { applicationId: String(rejected.id) };
}
