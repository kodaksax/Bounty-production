// Money that stopped moving (#1164, #1163).
//
// The rest of this job compares withdrawals and transfers. Nobody compared
// jobs, so money could sit on a finished one for months without a word:
//
//   1. A card release waits for Stripe's transfer.created. If that event never
//      comes (the endpoint is not subscribed to it, or it was lost), the
//      helper has been paid while both people still see the job as unfinished.
//   2. A card refund reads "pending" long after Stripe finished it.
//   3. A job was completed, cancelled, archived or deleted and its money was
//      neither released nor refunded.
//
// What this may change is narrow, under this job's own rule ("only ever moves
// the ledger toward what Stripe already did"): in case 1, when Stripe itself
// shows the transfer, for this job, whole and not reversed, it records the
// confirmation exactly as the webhook would. Everything else is a finding for a
// person. Nothing here creates, moves or returns money.
//
// No Deno APIs, and both clients are arguments, so jest can run all of it.

import type { Severity } from './reconciliation-logic.ts';

/** A transfer's event normally lands within seconds. */
export const RELEASE_CONFIRM_AFTER_MINUTES = 15;
/** Card refunds take 5 to 10 business days to reach a bank, but Stripe reports the refund itself within the hour. */
export const REFUND_STALE_AFTER_HOURS = 72;
const ROW_LIMIT = 50;
const HOUR_MS = 60 * 60 * 1000;

export interface StrandedFinding {
  findingType: string;
  severity: Severity;
  userId: string | null;
  details: Record<string, unknown>;
}

export interface StrandedResult {
  findings: StrandedFinding[];
  /** Releases confirmed by reading their transfer. */
  confirmed: number;
  /** Jobs that still hold somebody's money and need a person. Internal test jobs are not counted. */
  waiting: number;
  /** Rows looked at, for the report's compared_items. */
  compared: number;
}

interface TransferView {
  id: string;
  amount?: number | null;
  reversed?: boolean | null;
  amount_reversed?: number | null;
  metadata?: Record<string, string | undefined> | null;
}

interface StripeLike {
  transfers: { retrieve(id: string): Promise<TransferView> };
}

interface ReleaseRow {
  id: string;
  bounty_id: string;
  hunter_id: string | null;
  amount: number | string;
  platform_fee_amount: number | string | null;
  stripe_transfer_id: string;
  updated_at: string;
}

export type ReleaseVerdict =
  | { ok: true }
  | { ok: false; problem: 'reversed' | 'other_job' | 'wrong_amount' };

const cents = (n: number | string | null | undefined) => Math.round(Number(n ?? 0) * 100);

/**
 * Does Stripe's transfer prove this release? All three must hold: it is for
 * this job, nothing was pulled back, and it is what the row says was sent.
 */
export function judgeRelease(row: Pick<ReleaseRow, 'bounty_id' | 'amount' | 'platform_fee_amount'>, transfer: TransferView): ReleaseVerdict {
  if (transfer.metadata?.bounty_id !== row.bounty_id) return { ok: false, problem: 'other_job' };
  if (transfer.reversed === true || Number(transfer.amount_reversed ?? 0) > 0) return { ok: false, problem: 'reversed' };
  const expected = cents(row.amount) - cents(row.platform_fee_amount);
  if (Number(transfer.amount) !== expected) return { ok: false, problem: 'wrong_amount' };
  return { ok: true };
}

const RELEASE_NOTES: Record<'reversed' | 'other_job' | 'wrong_amount' | 'missing', string> = {
  reversed:
    'Stripe pulled this transfer back, so the helper was not paid. Nobody was told. Decide with both sides before sending anything again.',
  other_job: 'The transfer recorded for this job belongs to a different one. Check both in Stripe before changing either.',
  wrong_amount: 'Stripe sent a different amount than this job recorded. Check the transfer in Stripe.',
  missing: 'Stripe does not know the transfer recorded for this job. Do not resolve by inventing one.',
};

// deno-lint-ignore no-explicit-any
type Db = any;

/** Case 1: releases Stripe finished and never told us about. */
async function unconfirmedReleases(db: Db, stripe: StripeLike, now: number, out: StrandedResult): Promise<void> {
  const { data, error } = await db
    .from('bounty_payments')
    .select('id, bounty_id, hunter_id, amount, platform_fee_amount, stripe_transfer_id, updated_at')
    .eq('status', 'release_pending')
    .not('stripe_transfer_id', 'is', null)
    .lt('updated_at', new Date(now - RELEASE_CONFIRM_AFTER_MINUTES * 60 * 1000).toISOString())
    .order('updated_at', { ascending: true })
    .limit(ROW_LIMIT);
  if (error) throw error;

  for (const row of (data ?? []) as ReleaseRow[]) {
    out.compared++;
    const subject = {
      bountyId: row.bounty_id,
      transferId: row.stripe_transfer_id,
      waitingHours: Math.round((now - Date.parse(row.updated_at)) / HOUR_MS),
    };
    const unconfirmed = (problem: keyof typeof RELEASE_NOTES) => {
      out.waiting++;
      out.findings.push({
        findingType: 'card_release_unconfirmed',
        severity: 'CRITICAL',
        userId: row.hunter_id,
        details: { ...subject, problem, note: RELEASE_NOTES[problem] },
      });
    };

    let transfer: TransferView;
    try {
      transfer = await stripe.transfers.retrieve(row.stripe_transfer_id);
    } catch (e) {
      if ((e as { code?: string })?.code === 'resource_missing') unconfirmed('missing');
      // Anything else is Stripe being unreachable: the next run tries again.
      else console.error('[reconciliation] could not read a release transfer', { transferId: row.stripe_transfer_id });
      continue;
    }

    const verdict = judgeRelease(row, transfer);
    if (!verdict.ok) {
      unconfirmed(verdict.problem);
      continue;
    }

    // The same two writes as transfer.created, with the same guards, so a
    // webhook that arrives at this moment makes one of them a no-op.
    const { data: moved, error: payError } = await db
      .from('bounty_payments')
      .update({ status: 'released', updated_at: new Date(now).toISOString() })
      .eq('id', row.id)
      .eq('status', 'release_pending')
      .eq('stripe_transfer_id', transfer.id)
      .select('id');
    if (payError) throw payError;
    if (!moved?.length) continue;

    const { error: jobError } = await db
      .from('bounties')
      .update({ status: 'completed', completed_at: new Date(now).toISOString() })
      .eq('id', row.bounty_id)
      .eq('status', 'in_progress');
    if (jobError) throw jobError;

    out.confirmed++;
    out.findings.push({
      findingType: 'card_release_confirmed_from_stripe',
      severity: 'INFO',
      userId: row.hunter_id,
      details: {
        ...subject,
        note: "Confirmed by reading the transfer, because its transfer.created event never arrived. If this keeps happening, the platform webhook endpoint in Stripe is not subscribed to transfer.created.",
      },
    });
  }
}

/** Case 2: refunds nobody recorded as finished. */
async function staleRefunds(db: Db, now: number, out: StrandedResult): Promise<void> {
  const { data, error } = await db
    .from('bounty_payments')
    .select('bounty_id, poster_id, amount, updated_at')
    .eq('status', 'refund_pending')
    .lt('updated_at', new Date(now - REFUND_STALE_AFTER_HOURS * HOUR_MS).toISOString())
    .order('updated_at', { ascending: true })
    .limit(ROW_LIMIT);
  if (error) throw error;

  for (const row of (data ?? []) as Record<string, unknown>[]) {
    out.compared++;
    out.waiting++;
    out.findings.push({
      findingType: 'refund_not_recorded',
      severity: 'WARNING',
      userId: (row.poster_id as string) ?? null,
      details: {
        bountyId: row.bounty_id,
        amount: row.amount,
        waitingHours: Math.round((now - Date.parse(String(row.updated_at))) / HOUR_MS),
        note: 'This card refund still reads pending. If Stripe shows it succeeded, run admin_reconcile_stripe_refunded_bounty_payments(true) to see what it would record, then (false).',
      },
    });
  }
}

const CLOSED_JOB_NOTE: Record<string, string> = {
  completed: 'The job is marked done and its money was never released, so the helper has not been paid.',
  cancelled: 'The job was cancelled and its money was not returned to the poster.',
};

/** Case 3: money left on a finished job. */
async function moneyOnClosedJobs(db: Db, out: StrandedResult): Promise<void> {
  const { data, error } = await db.rpc('fn_money_held_on_closed_jobs');
  if (error) throw error;

  for (const job of (data ?? []) as Record<string, unknown>[]) {
    out.compared++;
    const internal = job.is_internal === true;
    if (!internal) out.waiting++;
    const status = String(job.status);
    out.findings.push({
      findingType: 'money_held_on_closed_job',
      // "Done" with the money still held means somebody worked and wasn't paid.
      severity: internal ? 'INFO' : status === 'completed' ? 'CRITICAL' : 'WARNING',
      userId: ((status === 'completed' ? job.helper_id : job.poster_id) as string) ?? null,
      details: {
        bountyId: job.bounty_id,
        title: job.title,
        status,
        amount: job.amount,
        reason: job.reason,
        closedAt: job.closed_at,
        internal,
        note: `${CLOSED_JOB_NOTE[status] ?? `The job is ${status} and its money was neither released nor returned.`} Decide who it belongs to, then settle it through a cancellation approval or a dispute.`,
      },
    });
  }
}

/**
 * Runs all three. One failing must not hide the others, or take down the run
 * it is part of: it is reported as a finding and the rest carries on.
 */
export async function findStrandedMoney(db: Db, stripe: StripeLike, now = Date.now()): Promise<StrandedResult> {
  const out: StrandedResult = { findings: [], confirmed: 0, waiting: 0, compared: 0 };
  const checks: [string, () => Promise<void>][] = [
    ['card releases', () => unconfirmedReleases(db, stripe, now, out)],
    ['card refunds', () => staleRefunds(db, now, out)],
    ['closed jobs', () => moneyOnClosedJobs(db, out)],
  ];
  for (const [name, check] of checks) {
    try {
      await check();
    } catch (e) {
      const message = (e as { message?: string })?.message ?? 'unknown error';
      console.error(`[reconciliation] stranded-money check failed: ${name}:`, message);
      out.findings.push({
        findingType: 'invariant_sweep_failed',
        severity: 'WARNING',
        userId: null,
        details: { check: `stranded money: ${name}`, error: message },
      });
    }
  }
  return out;
}
