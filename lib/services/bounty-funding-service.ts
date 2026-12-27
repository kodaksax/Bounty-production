/**
 * Client surface for deferred ("post first, pay at accept") bounty funding.
 *
 * Every number this module returns comes from the server. The client never
 * computes what to charge: the amount is read from the locked `bounties` row
 * inside fn_get_bounty_funding_requirement, which is the same row
 * fn_reserve_escrow_for_acceptance escrows against. Two different code paths
 * reading the same authoritative column is the point — a client-side
 * "bountyAmount" prop could drift from what actually gets debited.
 *
 * See supabase/migrations/20260823120000_deferred_bounty_funding_pay_at_accept.sql.
 */

import type { PostgrestError } from '@supabase/supabase-js';
import { isSupabaseConfigured, supabase } from 'lib/supabase';
import { logger } from 'lib/utils/error-logger';

export interface BountyFundingRequirement {
  bountyId: string;
  /** 'at_accept' means this bounty was posted unfunded. */
  fundingMode: 'at_post' | 'at_accept';
  /** True when escrow still has to be reserved before a hunter can be accepted. */
  requiresFunding: boolean;
  /** Authoritative amount the poster's wallet will be debited. 0 when none is due. */
  amountRequired: number;
  /** True once a completed escrow wallet_transactions row exists for this bounty. */
  alreadyFunded: boolean;
  /** The poster's current custodial wallet balance, per the server. */
  posterBalance: number;
  /** max(0, amountRequired - posterBalance). 0 when the balance already covers it. */
  shortfall: number;
  /**
   * False when the server did not answer (RPC missing, error, network, no
   * backend). The other fields are then the fallback below, not a reading:
   * "no funding required" and "already funded" are what a failed read
   * returns, so a caller deciding something about money must check this.
   */
  known: boolean;
}

/**
 * Why an acceptance could not be funded. Kept as a small closed set so
 * analytics can bucket failures without ever carrying a raw DB message (which
 * can contain amounts and ids) into PostHog.
 */
export type AcceptFundingFailureReason =
  | 'insufficient_funds'
  /**
   * The DB guard (trg_bounties_enforce_funding_before_work) refused the
   * transition because no escrow exists. Deliberately NOT folded into
   * 'insufficient_funds': it says nothing about the poster's balance, and a
   * poster with plenty of money was being told to add funds. In practice it
   * means the acceptance took a path that did not reserve escrow first — the
   * legacy sequential fallback in bounty-request-service, or a server whose
   * fn_accept_bounty_request is missing the reservation step.
   */
  | 'not_funded'
  /** Someone else's action changed the bounty/request underneath this attempt. */
  | 'state_conflict'
  /** The offer no longer exists: the hunter withdrew it (a withdrawal deletes the row). */
  | 'offer_gone'
  /** The poster edited the bounty in a way the price freeze forbids. */
  | 'terms_locked'
  | 'not_authorized'
  | 'account_inactive'
  | 'network'
  | 'unknown'
  /**
   * Outcomes of the pay-at-accept sheet itself (hooks/useAcceptFunding), not
   * of the acceptance RPC. They live in the same set so the funnel's
   * `accept_funding_failed` by `reason` cut covers the whole hire attempt:
   *   payment_cancelled — poster dismissed Apple Pay / the card sheet
   *   payment_failed    — Stripe or the network refused the shortfall charge
   *   partial_deposit   — the deposit landed but the server still reports a
   *                       shortfall, so the sheet re-prompted for the rest
   */
  | 'payment_cancelled'
  | 'payment_failed'
  | 'partial_deposit'
  /**
   * The charge succeeded but the balance had not moved by the end of the
   * settle poll (deposit call failed, webhook slow). The sheet closes rather
   * than asking for the same money again.
   */
  | 'deposit_unconfirmed';

const NO_FUNDING_REQUIRED: Omit<BountyFundingRequirement, 'bountyId'> = {
  fundingMode: 'at_post',
  requiresFunding: false,
  amountRequired: 0,
  alreadyFunded: true,
  posterBalance: 0,
  shortfall: 0,
  known: false,
};

/**
 * Ask the server what (if anything) must be funded before this bounty's hunter
 * can be accepted.
 *
 * Returns a "nothing required" answer, with `known: false`, rather than
 * throwing when the RPC is unavailable or fails — e.g. on an environment where
 * the migration has not been applied yet. Callers that only gate the hire UX
 * may proceed on it: acceptance is then exactly the pre-migration behaviour,
 * and the DB trigger remains the thing that actually enforces funding. A read
 * failure must never be the reason a legacy, already-escrowed bounty cannot be
 * accepted. Callers deciding about money (a deposit landing, what a take-down
 * refunds) must treat `known: false` as "unknown", not as the fallback values.
 */
export async function getBountyFundingRequirement(
  bountyId: string | number
): Promise<BountyFundingRequirement> {
  const id = String(bountyId);
  const fallback: BountyFundingRequirement = { ...NO_FUNDING_REQUIRED, bountyId: id };

  if (!isSupabaseConfigured) return fallback;

  try {
    const { data, error } = await supabase.rpc('fn_get_bounty_funding_requirement', {
      p_bounty_id: id,
    });

    if (error) {
      // PGRST202 = the function does not exist in this environment.
      if (error.code === 'PGRST202' || (error.message || '').includes('Could not find the function')) {
        return fallback;
      }
      logger.warning('getBountyFundingRequirement failed; assuming no funding required', {
        bountyId: id,
        code: error.code,
      });
      return fallback;
    }

    const row: any = Array.isArray(data) ? data[0] : data;
    if (!row) return fallback;

    const amountRequired = Number(row.amount_required ?? 0) || 0;
    const posterBalance = Number(row.poster_balance ?? 0) || 0;

    return {
      bountyId: id,
      fundingMode: row.funding_mode === 'at_accept' ? 'at_accept' : 'at_post',
      requiresFunding: Boolean(row.requires_funding),
      amountRequired,
      alreadyFunded: Boolean(row.already_funded),
      posterBalance,
      // Recomputed rather than trusted from the row so the two can never
      // disagree if the RPC's shape ever changes.
      shortfall: Math.max(0, Number((amountRequired - posterBalance).toFixed(2))),
      known: true,
    };
  } catch (err) {
    logger.warning('getBountyFundingRequirement threw; assuming no funding required', {
      bountyId: id,
      error: err instanceof Error ? err.message : String(err),
    });
    return fallback;
  }
}

/**
 * Whether this poster may post their next bounty without pre-funding it.
 *
 * Advisory only — the grant is re-decided server-side at INSERT by
 * trg_bounties_normalize_funding_mode, so a stale `true` here just means the
 * poster falls back to today's pre-funded flow, and a stale `false` means they
 * pre-fund something they could have deferred. Neither creates unfunded work.
 */
export async function canDeferBountyFunding(amount: number): Promise<boolean> {
  if (!isSupabaseConfigured) return false;
  if (!Number.isFinite(amount) || amount <= 0) return false;

  try {
    const { data, error } = await supabase.rpc('fn_can_i_defer_bounty_funding', {
      p_amount: amount,
    });
    if (error) return false;
    return data === true;
  } catch {
    return false;
  }
}

/**
 * Server half of SBA-05's "save a card when posting" rule, from
 * fn_get_posting_card_requirement
 * (supabase/migrations/20261020120000_first_time_poster_card_at_post.sql).
 *
 * `cardRequired` is true only when the switch is on, the caller is a
 * first-time poster (fn_is_first_time_poster: never had a bounty accepted or
 * completed), and this amount will be charged at hire. The composer still
 * applies the exemptions the server can't see: a card already saved, a
 * balance that covers it, Apple Pay ready, web.
 */
export interface PostingCardRequirement {
  cardRequired: boolean;
  firstTimePoster: boolean;
  chargedAtHire: boolean;
}

/**
 * Returns null whenever the server didn't answer: function not deployed,
 * signed out, network. Callers treat null as "not required", so a failed
 * read never stops someone posting. The rule is a nudge toward a one-tap
 * hire, not a guard on money.
 */
export async function getPostingCardRequirement(amount: number): Promise<PostingCardRequirement | null> {
  if (!isSupabaseConfigured) return null;
  if (!Number.isFinite(amount) || amount <= 0) return null;

  try {
    const { data, error } = await supabase.rpc('fn_get_posting_card_requirement', {
      p_amount: amount,
    });
    if (error || !data || typeof data !== 'object') return null;
    const row = data as Record<string, unknown>;
    return {
      cardRequired: row.card_required === true,
      firstTimePoster: row.first_time_poster === true,
      chargedAtHire: row.charged_at_hire === true,
    };
  } catch {
    return null;
  }
}

/**
 * Hunter-facing funding state, from get_bounty_funding_status
 * (supabase/migrations/20261002180000_bounty_funding_status_read_model.sql):
 *   held               money is held for this bounty right now
 *   held_on_selection  open pay-at-accept bounty; escrow is reserved when the
 *                      poster picks a hunter, and the DB refuses to start work
 *                      without it
 *   not_held           a paid bounty with nothing held and no pending selection
 *   not_applicable     for honor / no amount
 */
export type BountyFundingState = 'held' | 'held_on_selection' | 'not_held' | 'not_applicable';

const FUNDING_STATES: readonly BountyFundingState[] = ['held', 'held_on_selection', 'not_held', 'not_applicable'];

/**
 * Funding state for a bounty, readable by any signed-in user (unlike
 * getBountyFundingRequirement, which is poster-only because it returns a
 * wallet balance).
 *
 * Returns null whenever the server didn't answer — signed out, RPC not
 * deployed, network. Callers render nothing for null: a funding claim is
 * only ever shown when the backend made it.
 */
export async function getBountyFundingState(bountyId: string | number): Promise<BountyFundingState | null> {
  if (!isSupabaseConfigured || bountyId == null) return null;
  try {
    const { data, error } = await supabase.rpc('get_bounty_funding_status', {
      p_bounty_ids: [String(bountyId)],
    });
    if (error) return null;
    const row: any = Array.isArray(data) ? data[0] : data;
    const state = row?.funding_state;
    return FUNDING_STATES.includes(state) ? (state as BountyFundingState) : null;
  } catch {
    return null;
  }
}

/**
 * Extracts the raw message from the several error shapes Supabase throws.
 * bountyRequestService.acceptRequest wraps the server's reason (`rpc`) under
 * its own generic message ("Bounty or request is no longer in the expected
 * state"), so both are read: the wrapper alone discarded the reason.
 */
function messageOf(err: unknown): string {
  if (!err) return '';
  if (typeof err === 'string') return err;
  const e = err as Partial<PostgrestError> & { rpc?: PostgrestError; error?: { message?: string } };
  return [e.message, e.rpc?.message, e.error?.message].filter(Boolean).join(' ');
}

/**
 * Map an acceptance failure onto a reason the UI can act on.
 *
 * The strings matched here are the RAISE'd names from the migration, not
 * free-text, so they are stable: 'insufficient_funds_for_escrow',
 * 'bounty_not_funded', 'bounty_amount_locked_by_*', 'bounty_not_open',
 * 'request_not_pending'.
 */
export function classifyAcceptFundingError(err: unknown): AcceptFundingFailureReason {
  const msg = messageOf(err).toLowerCase();
  // acceptRequest maps the RPC's state refusals to 409 (and a bounty that no
  // longer exists to 404): someone else's action got there
  // first, whatever the wording.
  const status = (err as { status?: unknown } | null)?.status;
  if (!msg) return status === 409 ? 'state_conflict' : 'unknown';

  if (
    msg.includes('insufficient_funds_for_escrow') ||
    msg.includes('insufficient funds') ||
    // The saved card couldn't pay the shortfall, so this is the same recovery.
    msg.includes('card_charge_failed')
  ) {
    return 'insufficient_funds';
  }
  // The DB guard fired. This is NOT a statement about the balance — see the
  // 'not_funded' doc above. Routing it to its own reason is what stops a poster
  // with $12 being shown an "add funds" screen for a $3 bounty.
  if (msg.includes('bounty_not_funded')) return 'not_funded';
  if (msg.includes('_locked_by_') || msg.includes('funding_mode_is_immutable')) return 'terms_locked';
  if (msg.includes('request_not_found')) return 'offer_gone';
  if (
    msg.includes('request_not_pending') ||
    msg.includes('bounty_not_open') ||
    msg.includes('accept_in_progress') ||
    msg.includes('bounty_not_found') ||
    status === 409
  ) {
    return 'state_conflict';
  }
  if (msg.includes('only the bounty poster')) return 'not_authorized';
  if (msg.includes('suspended') || msg.includes('banned')) return 'account_inactive';
  if (msg.includes('network') || msg.includes('fetch failed') || msg.includes('timeout')) {
    return 'network';
  }
  return 'unknown';
}

/** Copy for each failure reason, in the app's existing plain, non-technical voice. */
export function describeAcceptFundingFailure(reason: AcceptFundingFailureReason): {
  title: string;
  message: string;
} {
  switch (reason) {
    case 'insufficient_funds':
      return {
        title: "Payment couldn't be completed",
        message:
          "Your bounty hasn't been funded yet, so nobody has been assigned to it. " +
          'Add funds and try selecting your hunter again.',
      };
    case 'not_funded':
      return {
        title: "Couldn't secure this bounty",
        message:
          "This bounty hasn't been funded yet, so nobody has been assigned. Your " +
          "balance wasn't charged — please try selecting your hunter again.",
      };
    case 'terms_locked':
      return {
        title: 'This bounty has already been applied to',
        message:
          "The reward can't change once hunters have applied. Select someone at the " +
          'posted amount, or close this bounty and post a new one.',
      };
    case 'state_conflict':
      return {
        title: 'Already handled',
        message: 'This bounty was updated somewhere else. Refresh and try again.',
      };
    case 'offer_gone':
      return {
        title: 'This offer is no longer available',
        message:
          'The hunter may have withdrawn it, so nobody was hired. Choose another offer, or wait ' +
          'for new ones.',
      };
    case 'not_authorized':
      return {
        title: 'Not authorized',
        message: 'Only the poster of this bounty can select a hunter for it.',
      };
    case 'account_inactive':
      return {
        title: 'Account on hold',
        message: 'Your account needs attention before you can select a hunter.',
      };
    case 'network':
      // No answer came back: the hire may have gone through (the request can
      // land after the connection drops). Every caller reloads straight
      // after, so point the poster at what that shows.
      return {
        title: 'Hire not confirmed',
        message:
          "We couldn't confirm whether your hunter was hired. We've refreshed the job, so " +
          'check it before trying again.',
      };
    default:
      return {
        title: "Couldn't secure this bounty",
        message:
          "Your bounty hasn't been funded yet and no hunter has been assigned. Please try again.",
      };
  }
}

/**
 * Coarse amount bucket for analytics. Deliberately NOT the exact amount: the
 * funnel needs "does abandonment rise with price", not a per-user price list.
 */
export function amountBucket(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return 'none';
  if (amount < 25) return 'lt_25';
  if (amount < 50) return '25_49';
  if (amount < 100) return '50_99';
  if (amount < 250) return '100_249';
  return 'gte_250';
}

export const bountyFundingService = {
  getBountyFundingRequirement,
  getBountyFundingState,
  canDeferBountyFunding,
  classifyAcceptFundingError,
  describeAcceptFundingFailure,
  amountBucket,
};

export default bountyFundingService;
