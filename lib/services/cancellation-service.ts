import { isSupabaseConfigured, supabase } from 'lib/supabase';
import { logger } from 'lib/utils/error-logger';
import type { BountyCancellation } from '../types';
import { isMissingFunction, isTransportFailure } from '../utils/app-error';
import { analyticsService } from './analytics-service';
import { bountyService } from './bounty-service';
import type { Bounty } from './database.types';

export type CancellationReasonCategory =
  // The helper's reasons (lib/utils/cancel-request-copy.ts).
  | 'something_came_up'
  | 'cant_reach_poster'
  | 'not_as_described'
  | 'safety_concern'
  | 'other'
  // Sent by app versions before #1202, which offered the helper the poster's.
  | 'changed_mind'
  | 'posted_by_mistake'
  | 'no_longer_needed'
  | 'timeline_issue'
  | 'communication_issue';

/**
 * What acceptCancellationWithOutcome did. The refund moves money before any
 * record changes, so a screen has to tell "refund issued" apart from
 * "nothing changed" and from "the job didn't update".
 */
export interface AcceptCancellationOutcome {
  /** The request now reads 'accepted'. */
  accepted: boolean;
  /**
   * - issued: the refund callback reported success (done, or on its way)
   * - not_needed: no refund callback was given
   * - not_attempted: stopped before the refund; nothing changed
   * - failed: the refund reported failure; nothing was recorded
   * - unknown: the refund request may have reached the server
   */
  refund: 'issued' | 'not_needed' | 'not_attempted' | 'failed' | 'unknown';
  /** The bounty now reads 'cancelled'. */
  bountyCancelled: boolean;
  /** The request was already answered before anything was done here. */
  notPending?: boolean;
  /** The failure behind a false above, for reporting. */
  error?: unknown;
}

export interface RejectCancellationOutcome {
  /** The request now reads 'rejected'. */
  rejected: boolean;
  /** The bounty went back to in_progress (or open). */
  bountyReverted: boolean;
  /** The request was already answered; nothing was done here. */
  notPending?: boolean;
  /** The rejection may have been saved before the connection dropped. */
  unknown?: boolean;
  error?: unknown;
}

/**
 * Why the server refused to reopen. Nothing was changed in any of these.
 * - card_payment: paid by card (Stripe-native); only accept-and-refund works
 * - dispute_open / refund_in_progress / work_submitted: the job has moved on
 * - no_escrow: the money is no longer held for this bounty
 * - unavailable: the server doesn't have the reopen function yet
 */
export type ReopenRefusal =
  | 'card_payment'
  | 'dispute_open'
  | 'refund_in_progress'
  | 'work_submitted'
  | 'no_escrow'
  | 'unavailable';

export interface ReopenAfterCancellationOutcome {
  /** The hunter is released and the bounty is open again. */
  reopened: boolean;
  /** The request was already answered; nothing was done here. */
  notPending?: boolean;
  refusal?: ReopenRefusal;
  error?: unknown;
}

const REOPEN_REFUSALS: [string, ReopenRefusal][] = [
  ['reopen_not_supported_for_card_payment', 'card_payment'],
  ['reopen_blocked_by_open_dispute', 'dispute_open'],
  ['reopen_blocked_refund_in_progress', 'refund_in_progress'],
  ['reopen_blocked_work_submitted', 'work_submitted'],
  ['reopen_requires_held_escrow', 'no_escrow'],
];

/**
 * A refund call that threw without an answer from the server (timeout,
 * dropped connection; bounty-payments reports these as code 'network_error')
 * may still have been carried out.
 */
function isRefundOutcomeUnknown(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? '').toLowerCase();
  return code === 'network_error' || isTransportFailure(error);
}

/**
 * Service for handling bounty cancellation requests and responses
 */
export const cancellationService = {
  /**
   * Pending cancellation requests for these bounties, keyed by bounty id, with
   * who asked (the other role is the one who must respond). One query — the
   * list equivalent of getCancellationByBountyId. Best effort: on failure the
   * map is empty.
   */
  async getPendingCancellationsForBounties(
    bountyIds: (string | number)[]
  ): Promise<Map<string, 'poster' | 'hunter'>> {
    const pending = new Map<string, 'poster' | 'hunter'>();
    const ids = Array.from(new Set(bountyIds.map(String))).filter(Boolean);
    if (!isSupabaseConfigured || ids.length === 0) return pending;
    try {
      const { data, error } = await supabase
        .from('bounty_cancellations')
        .select('bounty_id, requester_type')
        .in('bounty_id', ids)
        .eq('status', 'pending');
      if (error) throw error;
      for (const row of (data ?? []) as { bounty_id: string | number; requester_type?: string | null }[]) {
        if (row.requester_type === 'poster' || row.requester_type === 'hunter') {
          pending.set(String(row.bounty_id), row.requester_type);
        }
      }
    } catch (error) {
      logger.warning('Could not load pending cancellations for bounties', { error, count: ids.length });
    }
    return pending;
  },

  /**
   * File a cancellation request. HUNTER ONLY.
   *
   * A cancellation request asks the counterparty for release from work already
   * under way, and granting it returns the poster's escrow in full — so the
   * hunter is the only party it can come from. A poster with an unaccepted
   * bounty deletes it (refunded on the spot); once a hunter is working, the
   * poster's route is a dispute, which is the flow that can settle escrow in
   * either direction.
   *
   * Everything lives in request_bounty_cancellation because the hunter cannot
   * write the status themselves: the only UPDATE policies on `bounties` are
   * `auth.uid() = poster_id`, so a hunter's status flip matches zero rows and
   * PostgREST still reports success — the request row would end up attached to
   * a bounty still reading `in_progress`. The RPC is SECURITY DEFINER, re-checks
   * that the caller really is the accepted hunter, and does the flip and the
   * insert in one transaction.
   *
   * The refund percentage is not a parameter: approving returns 100% of escrow.
   * See 20260908020000_hunter_only_cancellation_requests.sql.
   */
  async createCancellationRequest(
    bountyId: string | number,
    requesterId: string,
    reason: string,
    reasonCategory: CancellationReasonCategory = 'other'
  ): Promise<BountyCancellation | null> {
    try {
      if (!isSupabaseConfigured) {
        throw new Error('Supabase not configured');
      }

      const bounty = await bountyService.getById(bountyId);
      if (!bounty) {
        throw new Error('Bounty not found');
      }

      const isForHonor = Boolean(bounty.is_for_honor);
      const normalizedReason = this.composeReasonWithCategory(reason, reasonCategory);

      const { data, error } = await supabase.rpc('request_bounty_cancellation', {
        p_bounty_id: bountyId,
        p_reason: normalizedReason,
      }).single();

      if (error) {
        logger.error('Error creating cancellation request', { error, bountyId, requesterId });
        throw error;
      }

      const cancellationRow = data as {
        id: string;
        bounty_id: string | number;
        requester_id: string;
        requester_type: 'poster' | 'hunter';
        reason: string;
        status: 'pending' | 'accepted' | 'rejected' | 'disputed';
        responder_id: string | null;
        response_message: string | null;
        refund_amount: number | null;
        refund_percentage: number | null;
        created_at: string;
        updated_at: string | null;
        resolved_at: string | null;
      };

      // Transform to match BountyCancellation interface
      const cancellation: BountyCancellation = {
        id: cancellationRow.id,
        bountyId: String(cancellationRow.bounty_id),
        requesterId: cancellationRow.requester_id,
        requesterType: cancellationRow.requester_type,
        reason: cancellationRow.reason,
        status: cancellationRow.status,
        responderId: cancellationRow.responder_id ?? undefined,
        responseMessage: cancellationRow.response_message ?? undefined,
        refundAmount: cancellationRow.refund_amount ?? undefined,
        refundPercentage: cancellationRow.refund_percentage ?? undefined,
        createdAt: cancellationRow.created_at,
        updatedAt: cancellationRow.updated_at ?? undefined,
        resolvedAt: cancellationRow.resolved_at ?? undefined,
      };

      await this.trackCancellationMetrics({
        requesterId,
        bounty,
        requesterType: 'hunter',
        reasonCategory,
        wasAutoCancelled: isForHonor,
      });

      // Only the for-honor path resolves immediately, so it is the only one
      // with a settled outcome to count. A pending request is not yet a
      // withdrawal — that is recorded when it is accepted.
      if (isForHonor) {
        await this.updateUserStats(requesterId, 'withdrawal');
      }

      return cancellation;
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error in createCancellationRequest', {
        bountyId,
        requesterId,
        error: { message: error.message },
      });
      return null;
    }
  },

  /** Read it back with cancellationReasonText: the tag is for Bounty, not for people. */
  composeReasonWithCategory(reason: string, reasonCategory: CancellationReasonCategory): string {
    const cleanReason = reason.trim();
    // The poster can read this row, so a safety concern is not written on it.
    // It is counted in trackCancellationMetrics, which they can't see.
    const tag = reasonCategory === 'safety_concern' ? 'other' : reasonCategory;
    return `[category:${tag}] ${cleanReason}`;
  },

  async trackCancellationMetrics(params: {
    requesterId: string;
    bounty: Bounty;
    requesterType: 'poster' | 'hunter';
    reasonCategory: CancellationReasonCategory;
    wasAutoCancelled: boolean;
  }): Promise<void> {
    try {
      await analyticsService.trackEvent('bounty_cancelled', {
        user_id: params.requesterId,
        bounty_id: String(params.bounty.id),
        requester_type: params.requesterType,
        reason_category: params.reasonCategory,
        is_for_honor: params.bounty.is_for_honor,
        was_auto_cancelled: params.wasAutoCancelled,
        bounty_status_at_cancellation: params.bounty.status,
      });
    } catch {
      // Cancellation should succeed even if analytics tracking fails.
    }
  },

  /**
   * Get cancellation request by ID
   */
  async getCancellationById(cancellationId: string): Promise<BountyCancellation | null> {
    try {
      if (!isSupabaseConfigured) {
        throw new Error('Supabase not configured');
      }

      const { data, error } = await supabase
        .from('bounty_cancellations')
        .select('*')
        .eq('id', cancellationId)
        .single();

      if (error) {
        logger.error('Error fetching cancellation', { error, cancellationId });
        return null;
      }

      const cancellation: BountyCancellation = {
        id: data.id,
        bountyId: String(data.bounty_id),
        requesterId: data.requester_id,
        requesterType: data.requester_type,
        reason: data.reason,
        status: data.status,
        responderId: data.responder_id,
        responseMessage: data.response_message,
        refundAmount: data.refund_amount,
        refundPercentage: data.refund_percentage,
        createdAt: data.created_at,
        updatedAt: data.updated_at,
        resolvedAt: data.resolved_at,
      };

      return cancellation;
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error in getCancellationById', { cancellationId, error: { message: error.message } });
      return null;
    }
  },

  /**
   * Get cancellation request for a specific bounty.
   *
   * Returns null when there is none. A failed read also returns null unless
   * `throwOnError` is set; screens that must not show "not found" for a
   * failed load pass it.
   */
  async getCancellationByBountyId(
    bountyId: string | number,
    options?: { throwOnError?: boolean }
  ): Promise<BountyCancellation | null> {
    try {
      if (!isSupabaseConfigured) {
        throw new Error('Supabase not configured');
      }

      const { data, error } = await supabase
        .from('bounty_cancellations')
        .select('*')
        .eq('bounty_id', bountyId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        logger.error('Error fetching cancellation by bounty', { error, bountyId });
        if (options?.throwOnError) throw error;
        return null;
      }

      if (!data) {
        return null;
      }

      const cancellation: BountyCancellation = {
        id: data.id,
        bountyId: String(data.bounty_id),
        requesterId: data.requester_id,
        requesterType: data.requester_type,
        reason: data.reason,
        status: data.status,
        responderId: data.responder_id,
        responseMessage: data.response_message,
        refundAmount: data.refund_amount,
        refundPercentage: data.refund_percentage,
        createdAt: data.created_at,
        updatedAt: data.updated_at,
        resolvedAt: data.resolved_at,
      };

      return cancellation;
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error in getCancellationByBountyId', { bountyId, error: { message: error.message } });
      if (options?.throwOnError) throw err;
      return null;
    }
  },

  /**
   * Accept a cancellation request. True when the request now reads
   * 'accepted'; use acceptCancellationWithOutcome to tell the user what
   * happened to the refund and the bounty.
   */
  async acceptCancellation(
    cancellationId: string,
    responderId: string,
    responseMessage?: string,
    walletRefundCallback?: (bountyId: string, title: string, refundPercentage: number) => Promise<boolean>
  ): Promise<boolean> {
    const outcome = await this.acceptCancellationWithOutcome(
      cancellationId,
      responderId,
      responseMessage,
      walletRefundCallback
    );
    return outcome.accepted;
  },

  /**
   * Accept a cancellation request: refund first, then record the answer, then
   * cancel the bounty. Never throws; every path says how far it got.
   */
  async acceptCancellationWithOutcome(
    cancellationId: string,
    responderId: string,
    responseMessage?: string,
    walletRefundCallback?: (bountyId: string, title: string, refundPercentage: number) => Promise<boolean>
  ): Promise<AcceptCancellationOutcome> {
    let refund: AcceptCancellationOutcome['refund'] = 'not_attempted';
    try {
      if (!isSupabaseConfigured) {
        throw new Error('Supabase not configured');
      }

      // Get the cancellation to determine refund details
      const cancellation = await this.getCancellationById(cancellationId);
      if (!cancellation) {
        throw new Error('Cancellation not found');
      }

      // Only a pending request can be accepted. Without this check a second
      // accept (another device, a stale screen) ran the refund again before
      // finding out the request had already been answered.
      if (cancellation.status !== 'pending') {
        return { accepted: false, refund, bountyCancelled: false, notPending: true };
      }

      // Get the bounty to calculate refund amount
      const bounty = await bountyService.getById(cancellation.bountyId);
      if (!bounty) {
        throw new Error('Bounty not found');
      }

      // Granting a cancellation returns the WHOLE escrow to the poster.
      //
      // `refundPercentage` on the request is a recommendation, not a
      // settlement instruction — calculateRecommendedRefund() suggests 50 for
      // an in-progress bounty with an accepted hunter. Honouring it here would
      // refund half and leave the other half sitting in escrow forever,
      // because nothing in this flow ever pays a hunter that remainder. Until
      // a split-settlement path exists, a partial refund is just stranded
      // money, so the full amount goes back.
      const refundPercentage = 100;
      const refundAmount = (bounty.amount * refundPercentage) / 100;

      // Process the wallet refund FIRST, before mutating any record. The refund
      // signals failure by returning false or throwing; either way the bounty
      // must stay active, or accepting the cancellation would strand the money.
      if (walletRefundCallback) {
        let refunded = false;
        let refundError: unknown;
        try {
          refunded = await walletRefundCallback(cancellation.bountyId, bounty.title, refundPercentage);
        } catch (walletError) {
          refundError = walletError;
          logger.error('Error processing wallet refund', { error: walletError, cancellationId });
        }
        if (!refunded) {
          logger.error('Wallet refund did not complete; leaving bounty active', { cancellationId });
          return {
            accepted: false,
            refund: refundError !== undefined && isRefundOutcomeUnknown(refundError) ? 'unknown' : 'failed',
            bountyCancelled: false,
            error: refundError,
          };
        }
        refund = 'issued';
      } else {
        refund = 'not_needed';
      }

      // Refund succeeded — record the accepted cancellation, only while it is
      // still pending. Zero rows means someone else answered it first.
      const { data: acceptedRows, error: updateError } = await supabase
        .from('bounty_cancellations')
        .update({
          status: 'accepted',
          responder_id: responderId,
          response_message: responseMessage,
          refund_amount: refundAmount,
          resolved_at: new Date().toISOString(),
        })
        .eq('id', cancellationId)
        .eq('status', 'pending')
        .select('id');

      if (updateError || !acceptedRows || acceptedRows.length === 0) {
        logger.error('Error accepting cancellation', {
          error: updateError,
          cancellationId,
          refund,
          rowsUpdated: acceptedRows?.length ?? 0,
        });
        return {
          accepted: false,
          refund,
          bountyCancelled: false,
          error: updateError ?? new Error('No pending cancellation request was updated'),
        };
      }

      // Cancel the bounty. A refusal here doesn't undo the acceptance, but the
      // caller must not say the bounty was cancelled (update() throws its
      // reason, SBA-10).
      let bountyCancelled = true;
      let bountyError: unknown;
      try {
        await bountyService.update(cancellation.bountyId, { status: 'cancelled' });
      } catch (err) {
        bountyCancelled = false;
        bountyError = err;
        logger.error('acceptCancellation: bounty status not updated', {
          cancellationId,
          error: { message: (err as { message?: string } | null)?.message },
        });
      }

      // Update requester's stats
      await this.updateUserStats(cancellation.requesterId,
        cancellation.requesterType === 'hunter' ? 'withdrawal' : 'cancellation');
      await this.trackCancellationAnswer(cancellation.bountyId, cancellationId, 'refund');

      return { accepted: true, refund, bountyCancelled, error: bountyError };
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error in acceptCancellation', { 
        cancellationId, 
        responderId, 
        error: { message: error.message } 
      });
      return { accepted: false, refund, bountyCancelled: false, error: err };
    }
  },

  /**
   * Answer a hunter's pending cancellation by releasing them and putting the
   * bounty back on the market, escrow kept, instead of refunding it. The
   * whole change is one server transaction
   * (20261210130000_reopen_bounty_after_hunter_cancellation.sql); the client
   * can't do it itself because the lifecycle guard never lets a once-hired
   * bounty go back to open by direct write. Never throws.
   */
  async reopenAfterHunterCancellation(
    cancellationId: string,
    responseMessage?: string
  ): Promise<ReopenAfterCancellationOutcome> {
    try {
      if (!isSupabaseConfigured) {
        throw new Error('Supabase not configured');
      }

      const { data, error } = await supabase
        .rpc('reopen_bounty_after_hunter_cancellation', {
          p_cancellation_id: cancellationId,
          p_response_message: responseMessage ?? null,
        })
        .single();

      if (error) {
        const message = String((error as { message?: unknown }).message ?? '');
        if (message.includes('cancellation_not_pending')) {
          return { reopened: false, notPending: true };
        }
        const refusal = REOPEN_REFUSALS.find(([marker]) => message.includes(marker))?.[1];
        if (refusal) {
          return { reopened: false, refusal };
        }
        if (isMissingFunction(error)) {
          return { reopened: false, refusal: 'unavailable' };
        }
        logger.error('Error reopening bounty after cancellation', { error, cancellationId });
        return { reopened: false, error };
      }

      const row = data as { bounty_id: string | number; requester_id: string };
      await this.updateUserStats(row.requester_id, 'withdrawal');
      await this.trackCancellationAnswer(row.bounty_id, cancellationId, 'reopen');

      return { reopened: true };
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error in reopenAfterHunterCancellation', { cancellationId, error: { message: error.message } });
      return { reopened: false, error: err };
    }
  },

  async trackCancellationAnswer(
    bountyId: string | number,
    cancellationId: string,
    answer: 'reopen' | 'refund' | 'reject'
  ): Promise<void> {
    await analyticsService.trackEvent('cancellation_request_answered', {
      bounty_id: String(bountyId),
      cancellation_id: cancellationId,
      answer,
    });
  },

  /**
   * Reject a cancellation request. True when the request now reads
   * 'rejected'; use rejectCancellationWithOutcome for the details.
   */
  async rejectCancellation(
    cancellationId: string,
    responderId: string,
    responseMessage: string
  ): Promise<boolean> {
    const outcome = await this.rejectCancellationWithOutcome(cancellationId, responderId, responseMessage);
    return outcome.rejected;
  },

  /**
   * Reject a pending cancellation request and put the bounty back to work.
   * Never throws.
   */
  async rejectCancellationWithOutcome(
    cancellationId: string,
    responderId: string,
    responseMessage: string
  ): Promise<RejectCancellationOutcome> {
    try {
      if (!isSupabaseConfigured) {
        throw new Error('Supabase not configured');
      }

      // Get the cancellation
      const cancellation = await this.getCancellationById(cancellationId);
      if (!cancellation) {
        throw new Error('Cancellation not found');
      }
      if (cancellation.status !== 'pending') {
        return { rejected: false, bountyReverted: false, notPending: true };
      }

      // Update the cancellation record, only while it is still pending
      const { data: rejectedRows, error: updateError } = await supabase
        .from('bounty_cancellations')
        .update({
          status: 'rejected',
          responder_id: responderId,
          response_message: responseMessage,
          resolved_at: new Date().toISOString(),
        })
        .eq('id', cancellationId)
        .eq('status', 'pending')
        .select('id');

      if (updateError) {
        logger.error('Error rejecting cancellation', { error: updateError, cancellationId });
        return {
          rejected: false,
          bountyReverted: false,
          unknown: isTransportFailure(updateError),
          error: updateError,
        };
      }
      if (!rejectedRows || rejectedRows.length === 0) {
        // Either someone answered it first or the update wasn't allowed.
        const current = await this.getCancellationById(cancellationId);
        if (current && current.status !== 'pending') {
          return { rejected: false, bountyReverted: false, notPending: true };
        }
        logger.error('Error rejecting cancellation: no row updated', { cancellationId });
        return {
          rejected: false,
          bountyReverted: false,
          error: new Error('No pending cancellation request was updated'),
        };
      }

      await this.trackCancellationAnswer(cancellation.bountyId, cancellationId, 'reject');

      // Revert bounty status back to 'in_progress' or 'open'
      const bounty = await bountyService.getById(cancellation.bountyId);
      const revertStatus = bounty?.accepted_by ? 'in_progress' : 'open';

      // The rejection is recorded either way; the caller says whether the
      // bounty caught up (update() throws its reason, SBA-10).
      let bountyReverted = true;
      let bountyError: unknown;
      try {
        await bountyService.update(cancellation.bountyId, { status: revertStatus as any });
      } catch (err) {
        bountyReverted = false;
        bountyError = err;
        logger.error('rejectCancellation: bounty status not reverted', {
          cancellationId,
          error: { message: (err as { message?: string } | null)?.message },
        });
      }

      return { rejected: true, bountyReverted, error: bountyError };
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error in rejectCancellation', { 
        cancellationId, 
        responderId, 
        error: { message: error.message } 
      });
      return { rejected: false, bountyReverted: false, error: err };
    }
  },

  /**
   * Calculate recommended refund percentage based on bounty progress
   */
  calculateRecommendedRefund(bountyStatus: string, hasAcceptedHunter: boolean): number {
    if (bountyStatus === 'open') {
      return 100; // Full refund if no one accepted
    }
    if (bountyStatus === 'in_progress') {
      return hasAcceptedHunter ? 50 : 100; // 50% if work started, 100% otherwise
    }
    if (bountyStatus === 'completed') {
      return 0; // No refund for completed work
    }
    return 50; // Default to 50% for other cases
  },

  /**
   * Get all cancellations for a user (as requester or responder)
   */
  async getCancellationsByUserId(userId: string): Promise<BountyCancellation[]> {
    try {
      if (!isSupabaseConfigured) {
        throw new Error('Supabase not configured');
      }

      const { data, error } = await supabase
        .from('bounty_cancellations')
        .select('*')
        .or(`requester_id.eq.${userId},responder_id.eq.${userId}`)
        .order('created_at', { ascending: false });

      if (error) {
        logger.error('Error fetching user cancellations', { error, userId });
        return [];
      }

      return (data || []).map((item: any) => ({
        id: item.id,
        bountyId: String(item.bounty_id),
        requesterId: item.requester_id,
        requesterType: item.requester_type,
        reason: item.reason,
        status: item.status,
        responderId: item.responder_id,
        responseMessage: item.response_message,
        refundAmount: item.refund_amount,
        refundPercentage: item.refund_percentage,
        createdAt: item.created_at,
        updatedAt: item.updated_at,
        resolvedAt: item.resolved_at,
      }));
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error in getCancellationsByUserId', { userId, error: { message: error.message } });
      return [];
    }
  },

  /**
   * Update reputation/withdrawal counts after cancellation
   */
  async updateUserStats(userId: string, type: 'withdrawal' | 'cancellation'): Promise<void> {
    try {
      if (!isSupabaseConfigured) {
        throw new Error('Supabase not configured');
      }

      const field = type === 'withdrawal' ? 'withdrawal_count' : 'cancellation_count';
      
      // Increment the count
      const { error } = await supabase.rpc('increment_user_stat', {
        user_id: userId,
        stat_field: field,
      });

      if (error) {
        // If RPC doesn't exist, fallback to manual update
        const { data: profile, error: fetchError } = await supabase
          .from('profiles')
          .select(field)
          .eq('id', userId)
          .single();

        if (!fetchError && profile) {
          const currentCount = (profile as any)[field] || 0;
          await supabase
            .from('profiles')
            .update({ [field]: currentCount + 1 })
            .eq('id', userId);
        }
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error updating user stats', { userId, type, error: { message: error.message } });
    }
  },
};
