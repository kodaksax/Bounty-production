// Supabase Edge Function: admin-withdrawals
// Admin-only withdrawal recovery tool. Closes a real operational gap: prior
// to this function, there was no admin/support-side way to retry a
// `permanently_failed` withdrawal or correct a balance after a CRITICAL/
// orphaned-reconciliation finding — every such case required a human running
// SQL directly against production with service_role credentials (see
// docs/payments/BOUNTY_WITHDRAWAL_TECHNICAL_SPECIFICATION.md §4.8 item 5, §9.4).
//
// Must be called with an Authorization: Bearer <JWT> belonging to an admin
// user (checked via app_metadata.role/roles, same pattern as
// supabase/functions/admin-review-id/index.ts). Every action is written to
// admin_action_log (service_role-only table, see the accompanying migration)
// regardless of success or failure, so there is always a durable record of
// who did what, to whom, for how much, and why.
//
// POST body: { action: 'force_retry' | 'manual_adjustment' | 'mark_externally_settled' | 'reverse_transfer' | 'list_log' | 'compare_stripe' | 'run_stripe_balance_sync' | 'list_balance_findings' | 'acknowledge_finding', ... }
//   force_retry:              { transactionId, reason, bankAccountId? }
//   manual_adjustment:        { userId, amount, reason, idempotencyKey, relatedTransactionId?, bountyId?, withdrawable? }
//   mark_externally_settled:  { transactionId, reason, confirmedNoStripePayout, note?, balanceAdjustment? }
//   reverse_transfer:         { transactionId, reason }
//   list_log:                 { userId?, limit? }
//   compare_stripe:           { transactionId }
//   run_stripe_balance_sync:  {}  — also callable by the hourly pg_cron job via a dedicated
//                                  bearer secret (RECONCILIATION_CRON_SECRET), see the
//                                  system-triggered branch below; admin-JWT auth is skipped
//                                  in that case only.
//   list_balance_findings:    { limit? }
//   acknowledge_finding:      { findingId, resolution? }

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import Stripe from 'npm:stripe@14';
import { reserveAccountOperation, finishAccountOperation, isDefinitiveStripeRejection, isDefinitiveDatabaseRejection, withdrawalAccountMatches } from '../_shared/connect-account-operations.ts';
import type { Profile, WalletTransaction } from '../_shared/types.ts';
import { mayAdminReopenFailedWithdrawal } from '../_shared/payout-state.ts';
import {
  FAILED_PAYOUT_COLUMNS,
  owesTransferReversal,
  reverseFailedPayoutTransfer,
  settleOwedReversals,
  withoutPayoutOutcome,
} from '../_shared/failed-payout-reversal.ts';
import { writePayoutAudit } from '../_shared/payout-audit.ts';
import { requireAdmin } from '../_shared/admin-auth.ts';
import { bearerToken, secretMatches } from '../_shared/secret-compare.ts';
import { mapWithConcurrency, STRIPE_READ_CONCURRENCY } from '../_shared/bounded-reads.ts';
import { slowRunDetails } from '../_shared/run-duration.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// Structured logging for CRITICAL/manual-reconciliation-required cases — see
// the identical copy in supabase/functions/connect/index.ts for rationale
// (duplicated because local imports aren't supported by the deploy bundler).
function logCritical(event: string, context: Record<string, unknown>) {
  console.error(`CRITICAL [admin-withdrawals] ${event}`, JSON.stringify({ event, ts: new Date().toISOString(), ...context }));
}

// ─── Inlined from ../connect/withdrawal-validation.ts ───────────────────────
// (local imports are not supported by the Supabase bundler — keep in sync
// with the copies in supabase/functions/connect/index.ts and
// supabase/functions/connect/withdrawal-validation.ts, the unit-tested
// source of truth)

const MAX_ADJUSTMENT_USD = 10000; // sanity cap on a single manual adjustment; mirrors WITHDRAW_MAX_USD
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function mapStripeTransferError(err: {
  code?: string;
  type?: string;
  message?: string;
}): { error: string; code: string; status: number } {
  const code = err?.code ?? '';
  const type = err?.type ?? '';

  if (code === 'balance_insufficient') {
    return {
      error: 'Transfers are temporarily unavailable at the platform level. Please try again later.',
      code: 'platform_balance_insufficient',
      status: 503,
    };
  }
  if (code === 'account_invalid' || code === 'transfers_not_allowed') {
    return {
      error: 'The destination bank account cannot receive transfers right now.',
      code: 'destination_account_invalid',
      status: 400,
    };
  }
  if (type === 'StripeConnectionError' || type === 'api_connection_error') {
    return {
      error: 'Could not reach Stripe. No balance was charged — try again.',
      code: 'stripe_unreachable',
      status: 503,
    };
  }
  return {
    error: 'The transfer could not be completed.',
    code: 'transfer_failed',
    status: 502,
  };
}

interface ExternalAccountSummary {
  id: string;
  default_for_currency?: boolean | null;
  bank_name?: string | null;
  last4?: string | null;
}

type DestinationResolution =
  | { ok: true; targetAccount: ExternalAccountSummary; needsDefaultUpdate: boolean }
  | { ok: false; error: string; code: string };

function resolveWithdrawalDestination(
  accounts: ExternalAccountSummary[],
  requestedBankAccountId: string | undefined
): DestinationResolution {
  if (accounts.length === 0) {
    return {
      ok: false,
      error: 'No bank account is linked to this payout account.',
      code: 'no_bank_account',
    };
  }
  if (requestedBankAccountId) {
    const requested = accounts.find(a => a.id === requestedBankAccountId);
    if (!requested) {
      return { ok: false, error: 'Requested bank account not found.', code: 'bank_account_not_found' };
    }
    return { ok: true, targetAccount: requested, needsDefaultUpdate: !requested.default_for_currency };
  }
  const current = accounts.find(a => a.default_for_currency) ?? accounts[0];
  return { ok: true, targetAccount: current, needsDefaultUpdate: false };
}
// ─── End inlined withdrawal-validation helpers ──────────────────────────────

async function logAdminAction(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  entry: {
    adminUserId: string;
    actionType:
      | 'force_retry_withdrawal'
      | 'manual_balance_adjustment'
      | 'mark_externally_settled_withdrawal'
      | 'reverse_stripe_transfer'
      | 'run_stripe_balance_sync'
      | 'acknowledge_reconciliation_finding';
    targetUserId: string;
    targetTransactionId?: string | null;
    amount?: number | null;
    reason: string;
    result: 'success' | 'failure';
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  const { error } = await supabase.from('admin_action_log').insert({
    admin_user_id: entry.adminUserId,
    action_type: entry.actionType,
    target_user_id: entry.targetUserId,
    target_transaction_id: entry.targetTransactionId ?? null,
    amount: entry.amount ?? null,
    reason: entry.reason,
    result: entry.result,
    metadata: entry.metadata ?? null,
  });
  if (error) {
    // The underlying action (money movement) has already happened at this
    // point — a failed audit-log write must not silently disappear.
    logCritical('failed to write admin_action_log entry', { entry, error });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Stripe <-> wallet balance reconciliation — duplicated from
// supabase/functions/webhooks/index.ts (local imports are not supported by
// the deploy bundler, same constraint as logCritical/mapStripeTransferError
// above). Keep both copies in sync when changing the comparison logic.
//
// comparePlatformBalance/compareConnectAccountBalance are identical to the
// webhooks copies (detect + record drift, never mutate balance). This file
// additionally owns attemptRecoverableRepair and runStripeBalanceSync — the
// periodic-sweep-only repair path is deliberately not duplicated into
// webhooks/index.ts (see that file's reconciliation-section comment for why).
// ═══════════════════════════════════════════════════════════════════════════

const DRIFT_THRESHOLD_CENTS = 100; // $1 — below this, treat as float/timing noise, not a finding

function sumStripeBalanceCents(entries: Array<{ amount: number; currency: string }>): number {
  return entries.filter(e => e.currency === 'usd').reduce((sum, e) => sum + e.amount, 0);
}

async function postHogCapture(
  eventName: string,
  properties: Record<string, unknown>,
  distinctId = 'stripe-balance-reconciliation'
): Promise<void> {
  const apiKey = Deno.env.get('POSTHOG_PROJECT_API_KEY');
  if (!apiKey) return;
  const host = Deno.env.get('POSTHOG_HOST') ?? 'https://us.i.posthog.com';
  try {
    await fetch(`${host}/capture/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        event: eventName,
        distinct_id: distinctId,
        properties: { ...properties, source: 'stripe-balance-reconciliation' },
        timestamp: new Date().toISOString(),
      }),
    });
  } catch (err) {
    console.warn('[admin-withdrawals] PostHog capture failed (non-fatal)', {
      eventName,
      error: (err as { message?: string })?.message,
    });
  }
}

/**
 * Structured log for a newly-opened reconciliation finding — see the matching
 * helper/comment in supabase/functions/webhooks/index.ts (duplicated for the
 * same local-import-bundler reason as everything else in this section).
 * `stripe_balance_drift_detected` used to also fire via postHogCapture above;
 * that mixed page-worthy alerting into product analytics with no dashboard or
 * alert actually reading it there, so it's log-only now. `critical` severity
 * still goes through logCritical(), called separately where it applies.
 */
function logReconciliationFinding(
  severity: 'critical' | 'warning' | 'info',
  event: string,
  context: Record<string, unknown>
): void {
  const payload = JSON.stringify({ event, severity, ts: new Date().toISOString(), ...context });
  if (severity === 'warning') {
    console.warn(`[admin-withdrawals] ${event}`, payload);
  } else {
    console.log(`[admin-withdrawals] ${event}`, payload);
  }
}

async function comparePlatformBalance(
  stripe: Stripe,
  // deno-lint-ignore no-explicit-any
  supabase: any
): Promise<void> {
  const [balance, ledgerResult] = await Promise.all([
    stripe.balance.retrieve(),
    supabase.rpc('get_platform_ledger_balance_cents'),
  ]);
  if (ledgerResult.error) {
    console.error('[admin-withdrawals] comparePlatformBalance: failed to read ledger total', {
      error: ledgerResult.error,
    });
    return;
  }

  const stripeAvailableCents = sumStripeBalanceCents(balance.available);
  const stripePendingCents = sumStripeBalanceCents(balance.pending);
  const ledgerCents = Number(ledgerResult.data ?? 0);
  const driftCents = stripeAvailableCents + stripePendingCents - ledgerCents;

  let findingId: string | null = null;
  if (Math.abs(driftCents) > DRIFT_THRESHOLD_CENTS) {
    const severity = driftCents < 0 ? 'critical' : 'warning';

    // Dedup against an already-open finding of the same type — without this,
    // an unresolved drift re-inserts an identical row every single hour
    // forever (confirmed live: 30 of 31 unacknowledged findings at audit
    // time were hourly repeats of ~5 underlying conditions). Trend history
    // is preserved regardless via the stripe_balance_snapshots insert below,
    // which always runs.
    const { data: openFinding, error: openFindingError } = await supabase
      .from('reconciliation_findings')
      .select('id')
      .eq('finding_type', 'platform_balance_drift')
      .is('acknowledged_at', null)
      .order('run_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (openFindingError) {
      console.error('[admin-withdrawals] comparePlatformBalance: failed to check for an open finding', { error: openFindingError });
    }

    if (openFinding) {
      findingId = (openFinding as { id: string }).id;
    } else {
      const { data: finding, error: findingError } = await supabase
        .from('reconciliation_findings')
        .insert({
          finding_type: 'platform_balance_drift',
          severity,
          user_id: null,
          details: { stripe_available_cents: stripeAvailableCents, stripe_pending_cents: stripePendingCents, ledger_cents: ledgerCents, drift_cents: driftCents },
        })
        .select('id')
        .maybeSingle();
      if (findingError) {
        console.error('[admin-withdrawals] comparePlatformBalance: failed to insert finding', { error: findingError });
      } else {
        findingId = (finding as { id: string } | null)?.id ?? null;
        if (severity === 'critical') {
          logCritical('platform Stripe balance is below the ledger total', {
            stripeAvailableCents, stripePendingCents, ledgerCents, driftCents,
          });
        } else {
          logReconciliationFinding(severity, 'stripe_balance_drift_detected', {
            scope: 'platform', stripeAvailableCents, stripePendingCents, ledgerCents, driftCents,
          });
        }
      }
    }
  }

  await supabase.from('stripe_balance_snapshots').insert({
    scope: 'platform',
    user_id: null,
    stripe_account_id: null,
    stripe_available_cents: stripeAvailableCents,
    stripe_pending_cents: stripePendingCents,
    ledger_reference_cents: ledgerCents,
    drift_cents: driftCents,
    reconciliation_finding_id: findingId,
  });
}

async function compareConnectAccountBalance(
  stripe: Stripe,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  accountId: string
): Promise<void> {
  let balance: Stripe.Balance;
  try {
    balance = await stripe.balance.retrieve({ stripeAccount: accountId });
  } catch (err) {
    console.warn('[admin-withdrawals] compareConnectAccountBalance: Stripe balance retrieve failed (non-fatal)', {
      userId, accountId, error: (err as { message?: string })?.message,
    });
    return;
  }

  const stripeAvailableCents = sumStripeBalanceCents(balance.available);
  const stripePendingCents = sumStripeBalanceCents(balance.pending);

  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { data: unresolvedRows, error: unresolvedError } = await supabase
    .from('wallet_transactions')
    .select('amount, status, stripe_payout_id, created_at')
    .eq('user_id', userId)
    .eq('type', 'withdrawal')
    .or(`status.eq.pending,and(status.eq.completed,created_at.gte.${sevenDaysAgo},stripe_payout_id.is.null)`);
  if (unresolvedError) {
    console.error('[admin-withdrawals] compareConnectAccountBalance: failed to read unresolved withdrawals', {
      userId, error: unresolvedError,
    });
    return;
  }

  const ledgerCents = Math.round(
    ((unresolvedRows as Array<{ amount: number }> | null) ?? []).reduce((sum, row) => sum + Math.abs(row.amount), 0) * 100
  );
  const driftCents = stripeAvailableCents + stripePendingCents - ledgerCents;

  let findingId: string | null = null;
  if (Math.abs(driftCents) > DRIFT_THRESHOLD_CENTS) {
    const severity = driftCents > 0 ? 'warning' : 'info';

    // Dedup against an already-open finding for this same user — see the
    // matching comment in comparePlatformBalance(). Without this, the same
    // per-user condition re-inserts every hour forever.
    const { data: openFinding, error: openFindingError } = await supabase
      .from('reconciliation_findings')
      .select('id')
      .eq('finding_type', 'connect_account_balance_drift')
      .eq('user_id', userId)
      .is('acknowledged_at', null)
      .order('run_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (openFindingError) {
      console.error('[admin-withdrawals] compareConnectAccountBalance: failed to check for an open finding', { userId, error: openFindingError });
    }

    if (openFinding) {
      findingId = (openFinding as { id: string }).id;
    } else {
      const { data: finding, error: findingError } = await supabase
        .from('reconciliation_findings')
        .insert({
          finding_type: 'connect_account_balance_drift',
          severity,
          user_id: userId,
          details: { stripe_account_id: accountId, stripe_available_cents: stripeAvailableCents, stripe_pending_cents: stripePendingCents, ledger_cents: ledgerCents, drift_cents: driftCents },
        })
        .select('id')
        .maybeSingle();
      if (findingError) {
        console.error('[admin-withdrawals] compareConnectAccountBalance: failed to insert finding', { error: findingError });
      } else {
        findingId = (finding as { id: string } | null)?.id ?? null;
        logReconciliationFinding(severity, 'stripe_balance_drift_detected', {
          scope: 'connect_account', userId, accountId, stripeAvailableCents, stripePendingCents, ledgerCents, driftCents,
        });
      }
    }
  }

  await supabase.from('stripe_balance_snapshots').insert({
    scope: 'connect_account',
    user_id: userId,
    stripe_account_id: accountId,
    stripe_available_cents: stripeAvailableCents,
    stripe_pending_cents: stripePendingCents,
    ledger_reference_cents: ledgerCents,
    drift_cents: driftCents,
    reconciliation_finding_id: findingId,
  });
}

/**
 * The ONLY repair path in this system that mutates a balance without a human
 * clicking a button — deliberately narrow. It replays a specific missed
 * webhook's own idempotent effect (the exact same update_balance() refund
 * call handleTransferSetback/handleUndeliveredPayout in webhooks/index.ts
 * would have made) when Stripe's Transfer/Payout object shows an unambiguous
 * terminal failure state that a stuck-`pending` wallet_transactions row never
 * recorded. It NEVER touches a bare balance-number mismatch with no
 * corresponding Stripe object evidence — those are always left in
 * reconciliation_findings for human review (docs/withdrawals/
 * 04-automation-handler-guide.md's existing rule). Guarded by the same
 * `.eq('status', 'pending')` optimistic-lock pattern used everywhere else in
 * this codebase, so it is safe even if the real webhook arrives later.
 */
async function attemptRecoverableRepair(
  stripe: Stripe,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  accountId: string
): Promise<{ repaired: number }> {
  const { data: stuckRows, error } = await supabase
    .from('wallet_transactions')
    .select('id, amount, status, stripe_transfer_id, stripe_payout_id, metadata, created_at')
    .eq('user_id', userId)
    .eq('type', 'withdrawal')
    .eq('status', 'pending')
    .lt('created_at', new Date(Date.now() - 15 * 60 * 1000).toISOString());

  if (error || !stuckRows || stuckRows.length === 0) return { repaired: 0 };

  let repaired = 0;
  for (const row of stuckRows as Array<WalletTransaction & { stripe_transfer_id?: string | null; stripe_payout_id?: string | null }>) {
    let terminalOutcome: 'reversed' | 'failed' | 'canceled' | null = null;

    if (row.stripe_transfer_id) {
      try {
        const transfer = await stripe.transfers.retrieve(row.stripe_transfer_id);
        if (transfer.reversed) terminalOutcome = 'reversed';
      } catch (e) {
        console.warn('[admin-withdrawals] attemptRecoverableRepair: transfer lookup failed', {
          transactionId: row.id, error: (e as { message?: string })?.message,
        });
      }
    }
    if (!terminalOutcome && row.stripe_payout_id) {
      try {
        const payout = await stripe.payouts.retrieve(row.stripe_payout_id, { stripeAccount: accountId });
        if (payout.status === 'failed') terminalOutcome = 'failed';
        else if (payout.status === 'canceled') terminalOutcome = 'canceled';
      } catch (e) {
        console.warn('[admin-withdrawals] attemptRecoverableRepair: payout lookup failed', {
          transactionId: row.id, error: (e as { message?: string })?.message,
        });
      }
    }
    if (!terminalOutcome) continue;

    const metadata = (row.metadata as Record<string, unknown> | null) ?? {};
    if (metadata.payout_status === terminalOutcome) continue; // already handled by a prior run/webhook

    const { data: updatedTx, error: updErr } = await supabase
      .from('wallet_transactions')
      .update({ status: 'failed', metadata: { ...metadata, payout_status: terminalOutcome, repaired_by: 'stripe_balance_sync' } })
      .eq('id', row.id)
      .eq('status', 'pending') // optimistic lock — no-ops if a concurrent webhook already resolved this row
      .select()
      .maybeSingle();
    if (updErr || !updatedTx) continue;

    const refundAmount = Math.abs(row.amount);
    // A failed withdrawal returns earned money: it stays withdrawable.
    const { error: rpcErr } = await supabase.rpc('update_earned_balance', {
      p_user_id: userId,
      p_amount: refundAmount,
      p_transaction_id: row.id,
    });
    if (rpcErr) {
      logCritical('missed-webhook replay: update_earned_balance failed after wallet_transactions row was already marked failed', {
        transactionId: row.id, userId, refundAmount, error: rpcErr,
      });
      continue;
    }

    // The missed webhook would also have taken the transfer back.
    const { data: failedRow } = await supabase
      .from('wallet_transactions')
      .select(FAILED_PAYOUT_COLUMNS)
      .eq('id', row.id)
      .maybeSingle();
    const reversal = failedRow
      ? await reverseFailedPayoutTransfer(supabase, stripe, failedRow)
      : null;
    if (reversal?.state === 'owed') {
      logCritical('missed-webhook replay: wallet refunded but the transfer could not be reversed', {
        transactionId: row.id, userId, transferId: row.stripe_transfer_id, code: reversal.code, error: reversal.message,
      });
    }

    const { data: finding } = await supabase
      .from('reconciliation_findings')
      .insert({
        finding_type: 'missed_webhook_replayed',
        severity: 'warning',
        user_id: userId,
        details: { transaction_id: row.id, transfer_id: row.stripe_transfer_id ?? null, payout_id: row.stripe_payout_id ?? null, outcome: terminalOutcome, amount: refundAmount },
        auto_repaired: true,
        repair_wallet_transaction_id: row.id,
        resolution: `Replayed missed ${terminalOutcome} effect during hourly Stripe balance sync — Stripe object showed a terminal state this row never recorded.`,
        resolved_at: new Date().toISOString(),
      })
      .select('id')
      .maybeSingle();

    await postHogCapture('stripe_balance_auto_repaired', { outcome: terminalOutcome, amount_cents: Math.round(refundAmount * 100) });
    console.log(`[admin-withdrawals] attemptRecoverableRepair: replayed ${terminalOutcome} for transaction ${row.id} (finding ${finding?.id})`);
    repaired++;
  }

  return { repaired };
}

/**
 * Entry point for both the hourly pg_cron sweep and an admin's manual
 * "run now" from the balance-reconciliation screen. Iterates every profile
 * with a Connect account, comparing + attempting repair per account, then
 * checks the platform account once.
 */
async function runStripeBalanceSync(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  triggeredByAdminId: string | null
): Promise<Record<string, unknown>> {
  const stripeKey = Deno.env.get('STRIPE_SECRET_KEY');
  if (!stripeKey) return { success: false, error: 'Stripe not configured' };
  const stripe = new Stripe(stripeKey, { apiVersion: '2023-10-16', httpClient: Stripe.createFetchHttpClient() });

  const startedAt = new Date().toISOString();
  let accountsChecked = 0;
  let repairsApplied = 0;
  const errors: string[] = [];

  const PAGE_SIZE = 200;
  let from = 0;
  for (;;) {
    const { data: pageProfiles, error: pageErr } = await supabase
      .from('profiles')
      .select('id, stripe_connect_account_id')
      .not('stripe_connect_account_id', 'is', null)
      // Without an order, a second page can repeat or miss accounts.
      .order('id')
      .range(from, from + PAGE_SIZE - 1);
    if (pageErr) {
      errors.push(pageErr.message ?? 'failed to page profiles');
      break;
    }
    if (!pageProfiles || pageProfiles.length === 0) break;

    const accounts = pageProfiles as Array<{ id: string; stripe_connect_account_id: string }>;
    // Comparing only reads balances and records what it saw, so several run at
    // once. Repairs change balances: those stay one account at a time, and only
    // for accounts whose comparison went through.
    const compareErrors = await mapWithConcurrency(accounts, STRIPE_READ_CONCURRENCY, async p => {
      try {
        await compareConnectAccountBalance(stripe, supabase, p.id, p.stripe_connect_account_id);
        return null;
      } catch (e) {
        return (e as { message?: string })?.message ?? String(e);
      }
    });

    for (const [index, p] of accounts.entries()) {
      const compareError = compareErrors[index];
      if (compareError !== null) {
        errors.push(`user ${p.id}: ${compareError}`);
        continue;
      }
      try {
        const { repaired } = await attemptRecoverableRepair(stripe, supabase, p.id, p.stripe_connect_account_id);
        repairsApplied += repaired;
        accountsChecked++;
      } catch (e) {
        errors.push(`user ${p.id}: ${(e as { message?: string })?.message ?? String(e)}`);
      }
    }

    if (pageProfiles.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }

  try {
    await comparePlatformBalance(stripe, supabase);
  } catch (e) {
    errors.push(`platform: ${(e as { message?: string })?.message ?? String(e)}`);
  }

  // Never fails the sync: the comparisons above are already recorded.
  const durationMs = Date.now() - Date.parse(startedAt);
  const slowRun = slowRunDetails('run_stripe_balance_sync', durationMs, accountsChecked);
  if (slowRun) {
    logReconciliationFinding('warning', 'reconciliation_run_slow', slowRun);
    const { error: slowRunError } = await supabase.rpc('record_reconciliation_finding', {
      p_finding_type: 'invariant_sweep_failed',
      p_severity: 'warning',
      p_user_id: null,
      p_details: slowRun,
    });
    if (slowRunError) {
      console.error('[admin-withdrawals] failed to record the slow-run finding', { error: slowRunError });
    }
  }

  const finishedAt = new Date().toISOString();
  console.log(
    `[admin-withdrawals] run_stripe_balance_sync: checked ${accountsChecked} accounts, ${repairsApplied} auto-repairs, ${errors.length} errors, ${durationMs} ms`
  );

  if (triggeredByAdminId) {
    await logAdminAction(supabase, {
      adminUserId: triggeredByAdminId,
      actionType: 'run_stripe_balance_sync',
      targetUserId: triggeredByAdminId, // sweep has no single target — logged against the triggering admin
      reason: 'Manual on-demand Stripe balance reconciliation sweep',
      result: errors.length === 0 ? 'success' : 'failure',
      metadata: { accountsChecked, repairsApplied, errorCount: errors.length, startedAt, finishedAt },
    });
  }

  return { success: true, accountsChecked, repairsApplied, errorCount: errors.length, errors: errors.slice(0, 20), startedAt, finishedAt };
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  let body: {
    action?: string;
    transactionId?: string;
    userId?: string;
    amount?: number;
    reason?: string;
    bankAccountId?: string;
    relatedTransactionId?: string;
    /** manual_adjustment: the bounty this adjustment belongs to (shown in its money block). */
    bountyId?: string;
    idempotencyKey?: string;
    limit?: number;
    confirmedNoStripePayout?: boolean;
    note?: string;
    balanceAdjustment?: number;
    /** manual_adjustment: true = the adjustment is cash-out-able (earned). Default false. */
    withdrawable?: boolean;
    dryRun?: boolean;
    findingId?: string;
    resolution?: string;
  };
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400);
  }

  const { action } = body;
  const authHeader = req.headers.get('Authorization');

  // ─── System-triggered reconciliation sweep (pg_cron via net.http_post) ────
  // Authenticated with a dedicated secret, not a user JWT — the hourly job
  // has no human admin session to present. Checked before the admin-JWT path
  // below; every other action always requires a real admin login.
  if (action === 'run_stripe_balance_sync') {
    const cronSecret = Deno.env.get('RECONCILIATION_CRON_SECRET');
    const providedToken = bearerToken(authHeader);
    if (providedToken && secretMatches(providedToken, cronSecret)) {
      const result = await runStripeBalanceSync(supabase, null);
      return jsonResponse(result);
    }
    // Not a valid cron call — fall through to the normal admin-JWT path
    // below, so an admin can also trigger the same sweep manually from the
    // balance-reconciliation admin screen (and have it logged under their
    // identity in admin_action_log).
  }

  // Authenticate caller and verify admin role. One shared check that matches
  // public.is_admin() exactly (live record, not banned, aal2 when required).
  const adminAuth = await requireAdmin(supabase, authHeader);
  if (!adminAuth.ok) {
    return jsonResponse(adminAuth.body, adminAuth.status);
  }
  const adminUser = adminAuth.user;

  if (action === 'run_stripe_balance_sync') {
    const result = await runStripeBalanceSync(supabase, adminUser.id);
    return jsonResponse(result);
  }

  // ─── list_log ────────────────────────────────────────────────────────────────
  if (action === 'list_log') {
    const limit = Math.min(Math.max(Number(body.limit) || 50, 1), 200);
    let query = supabase
      .from('admin_action_log')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (body.userId) {
      query = query.eq('target_user_id', body.userId);
    }
    const { data, error } = await query;
    if (error) {
      console.error('[admin-withdrawals] Failed to list admin_action_log', { error });
      return jsonResponse({ error: 'Failed to list log' }, 500);
    }
    return jsonResponse({ entries: data });
  }

  // ─── force_retry ────────────────────────────────────────────────────────────
  if (action === 'force_retry') {
    const { transactionId, reason } = body;
    const requestedBankAccountId =
      typeof body.bankAccountId === 'string' && body.bankAccountId.trim()
        ? body.bankAccountId.trim()
        : undefined;

    if (!transactionId) {
      return jsonResponse({ error: 'transactionId is required' }, 400);
    }
    if (!reason || !reason.trim()) {
      return jsonResponse({ error: 'reason is required' }, 400);
    }

    // Unlike the self-service /connect/retry-transfer route, this is not
    // scoped to a specific caller's user_id (an admin is acting on behalf of
    // whichever hunter owns the transaction) and there is no retry_count>=3
    // gate — bypassing that cap is the entire point of this endpoint.
    const { data: tx, error: txError } = await supabase
      .from('wallet_transactions')
      .select('*')
      .eq('id', transactionId)
      .eq('status', 'failed')
      .single();

    if (txError || !tx) {
      return jsonResponse({ error: 'Failed transaction not found' }, 404);
    }

    const t = tx as WalletTransaction;
    const targetUserId = t.user_id;
    if (targetUserId === adminUser.id) {
      return jsonResponse({ error: 'You cannot act on your own withdrawal' }, 403);
    }
    const retryCount = ((t.metadata as Record<string, unknown> | null)?.retry_count as number) ?? 0;

    const { data: profile } = await supabase
      .from('profiles')
      .select('stripe_connect_account_id, balance, balance_on_hold')
      .eq('id', targetUserId)
      .single();

    const p = profile as Profile | null;
    if (!p?.stripe_connect_account_id) {
      await logAdminAction(supabase, {
        adminUserId: adminUser.id,
        actionType: 'force_retry_withdrawal',
        targetUserId,
        targetTransactionId: transactionId,
        reason,
        result: 'failure',
        metadata: { error: 'no_stripe_connect_account' },
      });
      return jsonResponse({ error: 'Stripe Connect account not found for this user' }, 400);
    }

    const amount = Math.abs(t.amount);
    if (!await withdrawalAccountMatches(supabase, targetUserId, t.stripe_connect_account_id, p.stripe_connect_account_id)) {
      return jsonResponse({ error: 'This transaction belongs to an old payout account. Reconcile it without retargeting its history.' }, 409);
    }

    // The state machine, consulted explicitly rather than assumed. `failed` is
    // an absorbing state for webhooks; this admin path is its single audited
    // exception, and the only legal destination is 'pending' — never
    // 'completed'. See _shared/payout-state.ts.
    if (
      !mayAdminReopenFailedWithdrawal({
        // `?? ''` rather than a cast: an absent status is not 'failed', so the
        // guard correctly refuses it instead of being coerced past the check.
        currentStatus: t.status ?? '',
        hasConnectAccount: Boolean(p.stripe_connect_account_id),
      })
    ) {
      await logAdminAction(supabase, {
        adminUserId: adminUser.id,
        actionType: 'force_retry_withdrawal',
        targetUserId,
        targetTransactionId: transactionId,
        amount,
        reason,
        result: 'failure',
        metadata: { error: 'illegal_transition', fromStatus: t.status },
      });
      return jsonResponse(
        {
          error: `A withdrawal in status '${t.status}' cannot be retried.`,
          code: 'illegal_transition',
        },
        409
      );
    }

    const stripeKey = Deno.env.get('STRIPE_SECRET_KEY');
    if (!stripeKey) {
      return jsonResponse({ error: 'Stripe not configured' }, 500);
    }
    const stripe = new Stripe(stripeKey, {
      apiVersion: '2023-10-16',
      httpClient: Stripe.createFetchHttpClient(),
    });

    const originalDestinationId = (t.metadata as Record<string, unknown> | null)
      ?.destination_bank_account_id;
    const effectiveRequestedBankAccountId =
      requestedBankAccountId ??
      (typeof originalDestinationId === 'string' ? originalDestinationId : undefined);

    let destinationAccount: ExternalAccountSummary;
    try {
      const externalAccounts = await stripe.accounts.listExternalAccounts(
        p.stripe_connect_account_id,
        { object: 'bank_account', limit: 100 }
      );
      const summaries: ExternalAccountSummary[] = externalAccounts.data.map(ba => ({
        id: ba.id,
        default_for_currency: (ba as unknown as { default_for_currency?: boolean })
          .default_for_currency,
        bank_name: (ba as unknown as { bank_name?: string }).bank_name ?? null,
        last4: (ba as unknown as { last4?: string }).last4 ?? null,
      }));

      const destination = resolveWithdrawalDestination(summaries, effectiveRequestedBankAccountId);
      if (!destination.ok) {
        await logAdminAction(supabase, {
          adminUserId: adminUser.id,
          actionType: 'force_retry_withdrawal',
          targetUserId,
          targetTransactionId: transactionId,
          reason,
          result: 'failure',
          metadata: { error: destination.code },
        });
        return jsonResponse({ error: destination.error, code: destination.code }, 400);
      }
      destinationAccount = destination.targetAccount;

      // CANNOT promote via updateExternalAccount: these Connect accounts have
      // controller.requirement_collection === "stripe", so Stripe rejects the
      // call unconditionally — same fail-closed reasoning as /connect/transfer
      // and /connect/retry-transfer. The admin must have the hunter set this
      // account as default via their Stripe payout dashboard (login-link)
      // before a force-retry to it can succeed.
      if (destination.needsDefaultUpdate) {
        await logAdminAction(supabase, {
          adminUserId: adminUser.id,
          actionType: 'force_retry_withdrawal',
          targetUserId,
          targetTransactionId: transactionId,
          reason,
          result: 'failure',
          metadata: { error: 'bank_account_not_default' },
        });
        return jsonResponse(
          {
            error:
              'This bank account is not the hunter\'s default payout method. They must set it as default via their Stripe payout dashboard before this retry can succeed.',
            code: 'bank_account_not_default',
          },
          400
        );
      }
    } catch (bankAccountError) {
      console.error('[admin-withdrawals] failed to resolve destination bank account', {
        targetUserId,
        error: (bankAccountError as { message?: string })?.message,
      });
      return jsonResponse({ error: 'Could not resolve the payout destination.' }, 503);
    }

    const available = (p.balance ?? 0) - (p.balance_on_hold ?? 0);
    if (available < amount) {
      await logAdminAction(supabase, {
        adminUserId: adminUser.id,
        actionType: 'force_retry_withdrawal',
        targetUserId,
        targetTransactionId: transactionId,
        amount,
        reason,
        result: 'failure',
        metadata: { error: 'insufficient_balance' },
      });
      return jsonResponse({ error: 'Insufficient balance for retry' }, 400);
    }

    // Never send a second transfer while the first is still out.
    const settled = await settleOwedReversals(supabase, stripe, targetUserId);
    if (!settled.ok) {
      await logAdminAction(supabase, {
        adminUserId: adminUser.id,
        actionType: 'force_retry_withdrawal',
        targetUserId,
        targetTransactionId: transactionId,
        amount,
        reason,
        result: 'failure',
        metadata: { error: 'transfer_reversal_owed', owedBy: settled.transactionId, detail: settled.message },
      });
      return jsonResponse(
        {
          error: `The transfer behind a failed payout has not been taken back yet (${settled.message}). Retrying now would send the money twice.`,
          code: 'transfer_reversal_owed',
          transactionId: settled.transactionId,
        },
        409
      );
    }

    let accountOperation: string;
    try {
      accountOperation = await reserveAccountOperation(
        supabase, targetUserId, p.stripe_connect_account_id, 'admin_retry',
        `admin_retry:${transactionId}:${retryCount + 1}:${crypto.randomUUID()}`
      );
    } catch {
      return jsonResponse({ error: 'Account operation in progress or awaiting reconciliation. Contact support before retrying.' }, 409);
    }
    const { error: rpcError } = await supabase.rpc('retry_failed_withdrawal', {
      p_transaction_id: transactionId, p_user_id: targetUserId, p_amount: amount,
    }).single();
    if (rpcError) {
      if (isDefinitiveDatabaseRejection(rpcError)) await finishAccountOperation(supabase, accountOperation);
      await logAdminAction(supabase, {
        adminUserId: adminUser.id,
        actionType: 'force_retry_withdrawal',
        targetUserId,
        targetTransactionId: transactionId,
        amount,
        reason,
        result: 'failure',
        metadata: { error: 'withdraw_balance_failed', detail: rpcError.message },
      });
      return jsonResponse({ error: 'Failed to reserve balance for retry' }, 500);
    }

    let transfer: Stripe.Transfer;
    try {
      transfer = await stripe.transfers.create(
        {
          amount: Math.round(amount * 100),
          currency: 'usd',
          destination: p.stripe_connect_account_id,
          metadata: {
            user_id: targetUserId,
            retry_of_transaction: transactionId,
            admin_retry: 'true',
            admin_user_id: adminUser.id,
          },
        },
        { idempotencyKey: `admin_retry_${transactionId}_${retryCount + 1}` }
      );
    } catch (stripeError) {
      if (!isDefinitiveStripeRejection(stripeError)) {
        await logAdminAction(supabase, {
          adminUserId: adminUser.id, actionType: 'force_retry_withdrawal',
          targetUserId, targetTransactionId: transactionId, amount, reason,
          result: 'failure', metadata: { accountOperation, outcome: 'uncertain' },
        });
        return jsonResponse({
          error: 'Transfer outcome is unknown. Withdrawal remains reserved; reconcile with Stripe before retrying or replacing the account.',
          code: 'account_operation_uncertain',
        }, 503);
      }
      const { error: retryRefundError } = await supabase.rpc('fail_legacy_withdrawal', {
        p_transaction_id: transactionId, p_user_id: targetUserId,
        p_metadata_patch: { admin_retry_failed: true },
      }).single();
      if (!retryRefundError && isDefinitiveStripeRejection(stripeError)) {
        await finishAccountOperation(supabase, accountOperation);
      }
      if (retryRefundError) {
        logCritical('balance refund after failed admin retry transfer also failed — manual reconciliation required', {
          targetUserId, amount, error: retryRefundError,
        });
      }
      const mapped = mapStripeTransferError(
        stripeError as { code?: string; type?: string; message?: string }
      );
      await logAdminAction(supabase, {
        adminUserId: adminUser.id,
        actionType: 'force_retry_withdrawal',
        targetUserId,
        targetTransactionId: transactionId,
        amount,
        reason,
        result: 'failure',
        metadata: { error: mapped.code, refunded: !retryRefundError },
      });
      return jsonResponse({ error: mapped.error, code: mapped.code }, mapped.status);
    }

    // ─── Hop two ─────────────────────────────────────────────────────────────
    // The Transfer above is hop one of two: it moves money from the platform
    // balance into the connected account. It puts nothing in a hunter's bank.
    //
    // This route used to stop here and write status:'completed' with a transfer
    // id and no payout id — the exact shape of the 2026-08-13 incident, and the
    // reason 25 rows totalling $526.65 sit outside the reach of payout.paid,
    // payout.failed and the reconciliation sweep, all of which key off
    // stripe_payout_id. The 2026-08-16 CHECK constraint did not stop it either:
    // its grandfathering clause tests the ROW's created_at, so this write
    // succeeded silently on exactly the legacy rows this endpoint targets.
    //
    // Now: create the Payout ourselves, record its id, and leave the row
    // 'pending'. Only payout.paid may promote it. Same discipline as
    // /connect/transfer.
    let retryPayout: Stripe.Payout | null = null;
    let retryPayoutError: string | null = null;
    try {
      retryPayout = await stripe.payouts.create(
        {
          amount: Math.round(amount * 100),
          currency: 'usd',
          method: 'standard',
          metadata: {
            user_id: targetUserId,
            purpose: 'admin_force_retry',
            transfer_id: transfer.id,
            retry_of_transaction: transactionId,
            admin_user_id: adminUser.id,
          },
        },
        {
          stripeAccount: p.stripe_connect_account_id,
          // Deterministic: a repeated retry at the same count replays rather
          // than paying twice.
          idempotencyKey: `admin_retry_payout_${transactionId}_${retryCount + 1}`,
        }
      );
    } catch (payoutCreateError) {
      // The transfer landed, so the funds are in the connected account and a
      // balance refund would be wrong. Completing would also be wrong: nothing
      // was delivered. The row stays 'pending' with no payout id and
      // reconciliation raises it as CRITICAL — the loud failure the old silent
      // success denied us.
      const pcInfo = payoutCreateError as { code?: string; message?: string };
      retryPayoutError = pcInfo?.code ?? pcInfo?.message ?? 'unknown';
      logCritical(
        'admin force-retry: transfer landed but payout creation failed — funds are in the connected account with no payout, manual reconciliation required',
        { targetUserId, transactionId, transferId: transfer.id, amount, error: retryPayoutError }
      );
    }

    const { error: retryUpdateError } = await supabase
      .from('wallet_transactions')
      .update({
        stripe_transfer_id: transfer.id,
        stripe_payout_id: retryPayout?.id ?? null,
        // NOT 'completed'. Only the payout.paid webhook may write that, and
        // only once Stripe says the money landed.
        status: 'pending',
        stripe_payout_status: null,
        payout_method: 'standard',
        metadata: {
          ...withoutPayoutOutcome(t.metadata as Record<string, unknown> | null),
          retry_count: retryCount + 1,
          retried_at: new Date().toISOString(),
          retried_by_admin: adminUser.id,
          transfer_id: transfer.id,
          payout_id: retryPayout?.id ?? null,
          ...(retryPayoutError ? { payout_creation_failed: retryPayoutError } : {}),
          destination_bank_account_id: destinationAccount.id,
          destination_bank_last4: destinationAccount.last4 ?? null,
          destination_bank_name: destinationAccount.bank_name ?? null,
        },
      })
      .eq('id', transactionId);

    if (retryUpdateError) {
      // A payout may already exist at this point, so there is real money in
      // flight with no ledger row describing it. Never swallow this.
      logCritical(
        'admin force-retry: ledger update failed after transfer/payout — manual reconciliation required',
        {
          targetUserId,
          transactionId,
          transferId: transfer.id,
          payoutId: retryPayout?.id ?? null,
          error: retryUpdateError,
        }
      );
    }
    if (!retryUpdateError && retryPayout) await finishAccountOperation(supabase, accountOperation);

    if (retryUpdateError) {
      // Money moved but the ledger does not say so. Not a success: the admin
      // must reconcile this row before anything else touches it.
      await logAdminAction(supabase, {
        adminUserId: adminUser.id,
        actionType: 'force_retry_withdrawal',
        targetUserId,
        targetTransactionId: transactionId,
        amount,
        reason,
        result: 'failure',
        metadata: {
          error: 'ledger_update_failed',
          transferId: transfer.id,
          payoutId: retryPayout?.id ?? null,
          retryCount: retryCount + 1,
        },
      });
      return jsonResponse(
        {
          success: false,
          error:
            'The transfer went through but the withdrawal record could not be updated. Do not retry — reconcile this transaction manually.',
          code: 'ledger_update_failed',
          transferId: transfer.id,
          payoutId: retryPayout?.id ?? null,
          transactionId,
        },
        500
      );
    }

    await logAdminAction(supabase, {
      adminUserId: adminUser.id,
      actionType: 'force_retry_withdrawal',
      targetUserId,
      targetTransactionId: transactionId,
      amount,
      reason,
      result: 'success',
      metadata: { transferId: transfer.id, retryCount: retryCount + 1 },
    });

    console.log(
      `[admin-withdrawals] Admin ${adminUser.id} force-retried transaction ${transactionId}: transfer ${transfer.id}`
    );

    return jsonResponse({
      success: true,
      transferId: transfer.id,
      payoutId: retryPayout?.id ?? null,
      transactionId,
      // 'pending', never 'completed' — the admin needs to know this is in
      // flight rather than delivered, or the tool re-teaches the very
      // assumption that caused the incident.
      status: 'pending',
      settlementState: retryPayout ? 'stripe_pending' : 'ledger_only',
      message: retryPayout
        ? 'Retry submitted. The withdrawal completes when Stripe confirms the payout landed (typically 1-2 business days).'
        : 'Transfer succeeded but the payout could not be created. Funds are in the connected account and this row needs manual reconciliation.',
      ...(retryPayoutError ? { warning: `payout_creation_failed: ${retryPayoutError}` } : {}),
    });
  }

  // ─── manual_adjustment ───────────────────────────────────────────────────────
  if (action === 'manual_adjustment') {
    const { userId, reason, relatedTransactionId } = body;
    const bountyId = typeof body.bountyId === 'string' && body.bountyId.trim() ? body.bountyId.trim() : null;
    const amount = Number(body.amount);
    const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';

    if (!userId) {
      return jsonResponse({ error: 'userId is required' }, 400);
    }
    if (!reason || !reason.trim()) {
      return jsonResponse({ error: 'reason is required' }, 400);
    }
    if (idempotencyKey.length < 8 || idempotencyKey.length > 200) {
      // Without a key a timed-out request that the admin re-submits would
      // credit the user twice.
      return jsonResponse({ error: 'idempotencyKey is required (8-200 characters)' }, 400);
    }
    if (userId === adminUser.id) {
      return jsonResponse({ error: 'You cannot adjust your own balance' }, 403);
    }
    if (bountyId && !UUID_RE.test(bountyId)) {
      return jsonResponse({ error: 'bountyId must be a bounty id (UUID)' }, 400);
    }
    if (!Number.isFinite(amount) || amount === 0) {
      return jsonResponse({ error: 'amount must be a non-zero finite number' }, 400);
    }
    if (Math.abs(amount) > MAX_ADJUSTMENT_USD) {
      return jsonResponse(
        { error: `A single adjustment cannot exceed $${MAX_ADJUSTMENT_USD.toLocaleString('en-US')}.` },
        400
      );
    }
    const amountCents = Math.round(amount * 100);
    if (Math.abs(amount * 100 - amountCents) > 1e-6) {
      return jsonResponse({ error: 'amount cannot include fractions of a cent' }, 400);
    }

    // Balance, ledger row and audit row commit together or not at all, keyed
    // by the idempotency key. This used to be update_balance() followed by a
    // separate ledger insert that prod's wallet_transactions_type_check always
    // rejected ('admin_adjustment'), so every adjustment would have moved a
    // balance with no ledger row. See 20261012120100_admin_financial_action_guards.sql.
    const { data: rows, error: rpcError } = await supabase.rpc('admin_apply_balance_adjustment', {
      p_admin_id: adminUser.id,
      p_user_id: userId,
      p_amount: amount,
      p_reason: reason.trim(),
      p_idempotency_key: idempotencyKey,
      p_related_transaction_id: relatedTransactionId ?? null,
      // Spendable only unless the admin says it is earned money.
      p_withdrawable: body.withdrawable === true,
      // FIN-02: links the ledger and audit rows to the bounty, so its money
      // block shows the adjustment.
      p_bounty_id: bountyId,
    });

    if (rpcError) {
      // The RPC rolled back, so nothing moved; record the attempt separately.
      await logAdminAction(supabase, {
        adminUserId: adminUser.id,
        actionType: 'manual_balance_adjustment',
        targetUserId: userId,
        targetTransactionId: relatedTransactionId ?? null,
        amount,
        reason,
        result: 'failure',
        metadata: { error: rpcError.message, code: rpcError.code, idempotencyKey, bounty_id: bountyId },
      });
      const status = rpcError.code === '23505' ? 409 : rpcError.code === '42501' ? 403 : 400;
      return jsonResponse({ error: rpcError.message || 'Balance adjustment failed', applied: false }, status);
    }

    const row = (Array.isArray(rows) ? rows[0] : rows) as
      | { transaction_id: string; new_balance: number | string; replayed: boolean }
      | null;

    console.log(
      `[admin-withdrawals] Admin ${adminUser.id} adjusted balance for user ${userId} by $${amount}` +
        (row?.replayed ? ' (replayed, no new effect)' : '') + `: ${reason}`
    );

    return jsonResponse({
      success: true,
      applied: true,
      replayed: row?.replayed === true,
      transactionId: row?.transaction_id ?? null,
      newBalance: row?.new_balance == null ? null : Number(row.new_balance),
    });
  }

  // ─── mark_externally_settled ────────────────────────────────
  // For a withdrawal resolved outside the normal Stripe transfer/payout flow
  // (e.g. paid by another means after confirming no Stripe payout landed).
  // Requires `confirmedNoStripePayout: true` to be passed explicitly — this
  // action does not and cannot itself verify Stripe payout state, so it fails
  // closed rather than trusting an implicit default. Idempotent: calling this
  // again on an already-manually_paid transaction is a no-op success, not an
  // error, so a retried request never double-applies a balance adjustment.
  if (action === 'mark_externally_settled') {
    const { transactionId, reason, note } = body;
    const confirmedNoStripePayout = body.confirmedNoStripePayout === true;
    const balanceAdjustment = Number(body.balanceAdjustment ?? 0);

    if (!transactionId) {
      return jsonResponse({ error: 'transactionId is required' }, 400);
    }
    if (!reason || !reason.trim()) {
      return jsonResponse({ error: 'reason is required' }, 400);
    }
    if (!confirmedNoStripePayout) {
      return jsonResponse(
        {
          error:
            'confirmedNoStripePayout must be explicitly true — verify in the Stripe Dashboard (or via the compare_stripe action) that no payout has landed for this withdrawal before marking it externally settled.',
        },
        400
      );
    }
    if (balanceAdjustment !== 0) {
      if (!Number.isFinite(balanceAdjustment) || Math.abs(balanceAdjustment) > MAX_ADJUSTMENT_USD) {
        return jsonResponse(
          { error: `balanceAdjustment must be a finite number with magnitude <= $${MAX_ADJUSTMENT_USD}` },
          400
        );
      }
    }

    const { data: tx, error: txError } = await supabase
      .from('wallet_transactions')
      .select('*')
      .eq('id', transactionId)
      .single();

    if (txError || !tx) {
      return jsonResponse({ error: 'Transaction not found' }, 404);
    }
    const t = tx as WalletTransaction;
    if (t.user_id === adminUser.id) {
      return jsonResponse({ error: 'You cannot settle your own withdrawal' }, 403);
    }

    if (t.status === 'manually_paid') {
      // Already settled — idempotent no-op, not an error.
      return jsonResponse({ success: true, alreadySettled: true, transactionId });
    }
    if (t.type !== 'withdrawal' || !['pending', 'failed'].includes(t.status ?? '')) {
      return jsonResponse(
        {
          error: `Transaction status '${t.status}' is not eligible for external settlement (must be a withdrawal currently 'pending' or 'failed').`,
        },
        400
      );
    }

    let newBalance: number | null = null;
    if (balanceAdjustment !== 0) {
      // Settling a withdrawal outside Stripe moves earned money, so both
      // balances move and the withdrawal row records it.
      const { data: adjBalance, error: adjError } = await supabase.rpc('update_earned_balance', {
        p_user_id: t.user_id,
        p_amount: balanceAdjustment,
        p_transaction_id: transactionId,
      });
      if (adjError) {
        await logAdminAction(supabase, {
          adminUserId: adminUser.id,
          actionType: 'mark_externally_settled_withdrawal',
          targetUserId: t.user_id,
          targetTransactionId: transactionId,
          amount: balanceAdjustment,
          reason,
          result: 'failure',
          metadata: { error: adjError.message },
        });
        return jsonResponse({ error: adjError.message || 'Balance adjustment failed' }, 400);
      }
      newBalance = adjBalance;
    }

    const { data: updated, error: updateError } = await supabase
      .from('wallet_transactions')
      .update({
        status: 'manually_paid',
        metadata: {
          ...((t.metadata as Record<string, unknown> | null) ?? {}),
          externally_settled: true,
          externally_settled_at: new Date().toISOString(),
          externally_settled_by: adminUser.id,
          external_settlement_reason: reason,
          external_settlement_note: note ?? null,
          previous_status: t.status,
          confirmed_no_stripe_payout: true,
          balance_adjustment: balanceAdjustment || null,
        },
      })
      .eq('id', transactionId)
      .in('status', ['pending', 'failed']) // optimistic-lock guard against a concurrent race
      .select()
      .maybeSingle();

    if (updateError || !updated) {
      logCritical('mark_externally_settled: status update failed or was raced', {
        transactionId,
        error: updateError,
        balanceAlreadyAdjusted: balanceAdjustment !== 0,
      });
      await logAdminAction(supabase, {
        adminUserId: adminUser.id,
        actionType: 'mark_externally_settled_withdrawal',
        targetUserId: t.user_id,
        targetTransactionId: transactionId,
        amount: balanceAdjustment || null,
        reason,
        result: 'failure',
        metadata: { error: updateError?.message ?? 'no_row_updated_possible_race' },
      });
      return jsonResponse(
        { error: 'Failed to mark as externally settled (possibly raced by a concurrent update).' },
        500
      );
    }

    await logAdminAction(supabase, {
      adminUserId: adminUser.id,
      actionType: 'mark_externally_settled_withdrawal',
      targetUserId: t.user_id,
      targetTransactionId: transactionId,
      amount: balanceAdjustment || null,
      reason,
      result: 'success',
      metadata: { note: note ?? null, newBalance },
    });

    if (t.user_id) {
      await writePayoutAudit(supabase, {
        userId: t.user_id,
        event: 'withdrawal_completed',
        payoutMethod: (t.payout_method as 'instant' | 'standard' | null) ?? null,
        amountCents: Math.round(Math.abs(t.amount) * 100),
        currency: 'usd',
        detail: { transactionId, source: 'mark_externally_settled', reason },
      });

      // manually_paid is the other legitimate way a withdrawal reaches a
      // paid-out terminal state (see the payout.paid branch in webhooks for
      // the primary path) — see 20260913220000_withdrawal_counter_and_backfill.sql.
      const { error: counterError } = await supabase.rpc('increment_withdrawal_counter', {
        p_user_id: t.user_id,
        p_completed_at: new Date().toISOString(),
      });
      if (counterError) {
        console.error('[admin-withdrawals] failed to increment withdrawal_count', {
          userId: t.user_id,
          transactionId,
          error: counterError,
        });
      }
    }

    console.log(
      `[admin-withdrawals] Admin ${adminUser.id} marked transaction ${transactionId} as manually_paid (externally settled): ${reason}`
    );

    return jsonResponse({ success: true, transactionId, newStatus: 'manually_paid', newBalance });
  }

  // ─── reverse_transfer ─────────────────────────────────────────────────────────
  // Pulls a completed Transfer's funds back from the connected account's
  // Stripe balance to the platform, preventing Stripe's own automatic payout
  // schedule from later sweeping it to the hunter's bank. Deliberately
  // restricted to transactions already 'manually_paid' — this ordering is
  // load-bearing: handleTransferSetback (webhooks/index.ts) unconditionally
  // refunds the balance and flips status back to 'failed' for a
  // transfer.reversed event UNLESS the row is already manually_paid. If this
  // action could fire against a still-'pending'/'completed' row, the
  // resulting reversal webhook would resurrect the debited amount into the
  // hunter's in-app balance — reopening the exact double-payment risk this
  // exists to close, just via a different path. Always call
  // mark_externally_settled first.
  if (action === 'reverse_transfer') {
    const { transactionId, reason } = body;
    if (!transactionId) {
      return jsonResponse({ error: 'transactionId is required' }, 400);
    }
    if (!reason || !reason.trim()) {
      return jsonResponse({ error: 'reason is required' }, 400);
    }

    const { data: tx, error: txError } = await supabase
      .from('wallet_transactions')
      .select('*')
      .eq('id', transactionId)
      .single();
    if (txError || !tx) {
      return jsonResponse({ error: 'Transaction not found' }, 404);
    }
    const t = tx as WalletTransaction;
    if (t.user_id === adminUser.id) {
      return jsonResponse({ error: 'You cannot reverse a transfer on your own withdrawal' }, 403);
    }
    const existingMeta = (t.metadata as Record<string, unknown> | null) ?? {};

    if (existingMeta.transfer_reversed === true) {
      return jsonResponse({ success: true, alreadyReversed: true, transactionId });
    }
    const failedPayout = owesTransferReversal(t as Parameters<typeof owesTransferReversal>[0]);
    if (t.status !== 'manually_paid' && !failedPayout) {
      return jsonResponse(
        {
          error: `Transaction status '${t.status}' is not eligible for transfer reversal — it must be a failed payout that still owes one, or already be 'manually_paid' (call mark_externally_settled first). This ordering prevents the reversal webhook from resurrecting the balance.`,
        },
        400
      );
    }
    if (!t.stripe_transfer_id) {
      return jsonResponse({ error: 'This transaction has no stripe_transfer_id to reverse.' }, 400);
    }

    const stripeKey = Deno.env.get('STRIPE_SECRET_KEY');
    if (!stripeKey) {
      return jsonResponse({ error: 'Stripe not configured' }, 500);
    }
    const stripe = new Stripe(stripeKey, {
      apiVersion: '2023-10-16',
      httpClient: Stripe.createFetchHttpClient(),
    });

    // The wallet was refunded when the payout failed; only the transfer is left.
    if (failedPayout) {
      const result = await reverseFailedPayoutTransfer(
        supabase,
        stripe,
        t as Parameters<typeof reverseFailedPayoutTransfer>[2]
      );
      const done = result.state === 'reversed';
      await logAdminAction(supabase, {
        adminUserId: adminUser.id,
        actionType: 'reverse_stripe_transfer',
        targetUserId: t.user_id,
        targetTransactionId: transactionId,
        amount: t.amount,
        reason,
        result: done ? 'success' : 'failure',
        metadata: { failedPayout: true, ...result },
      });
      if (result.state !== 'reversed') {
        return jsonResponse(
          {
            error: `Could not take the transfer back: ${result.state === 'owed' ? result.message : 'nothing is owed'}`,
            code: 'transfer_reversal_owed',
          },
          502
        );
      }
      return jsonResponse({ success: true, transactionId, reversalId: result.reversalId });
    }

    const originalTransfer = await stripe.transfers.retrieve(t.stripe_transfer_id);
    const destinationId = typeof originalTransfer.destination === 'string'
      ? originalTransfer.destination : originalTransfer.destination?.id;
    if (!destinationId) return jsonResponse({ error: 'Could not verify the historical transfer account.' }, 409);
    let accountOperation: string;
    try {
      accountOperation = await reserveAccountOperation(
        supabase, t.user_id, destinationId, 'admin_reversal',
        `admin_reversal:${transactionId}:${crypto.randomUUID()}`
      );
    } catch {
      return jsonResponse({ error: 'Account is busy or needs reconciliation. Do not reverse while replacement is pending.' }, 409);
    }
    let reversal: Stripe.TransferReversal;
    try {
      reversal = await stripe.transfers.createReversal(t.stripe_transfer_id, {
        amount: Math.round(Math.abs(t.amount) * 100),
        metadata: {
          transaction_id: transactionId,
          admin_user_id: adminUser.id,
          reason,
        },
      }, { idempotencyKey: `admin_reverse_${transactionId}` });
    } catch (stripeError) {
      const definitive = isDefinitiveStripeRejection(stripeError);
      if (definitive) await finishAccountOperation(supabase, accountOperation);
      const errMsg = (stripeError as { message?: string })?.message ?? 'Unknown Stripe error';
      const errType = (stripeError as { type?: string })?.type;
      await logAdminAction(supabase, {
        adminUserId: adminUser.id,
        actionType: 'reverse_stripe_transfer',
        targetUserId: t.user_id,
        targetTransactionId: transactionId,
        amount: t.amount,
        reason,
        result: 'failure',
        metadata: { error: errMsg, outcome: definitive ? 'rejected' : 'uncertain' },
      });
      if (errType === 'StripeIdempotencyError') {
        // A reversal for this transaction was already requested with
        // different details; it may exist. Verify, do not report failure.
        return jsonResponse(
          {
            error:
              'A reversal for this transaction was already requested with different details and may have gone through. Check the transfer in Stripe before trying again.',
            code: 'reversal_conflict',
          },
          409
        );
      }
      if (!definitive) {
        return jsonResponse(
          {
            error:
              'Could not confirm the reversal with Stripe — it may have gone through. Retry with the same reason (it replays, never reverses twice) or check the transfer in Stripe.',
            code: 'reversal_unconfirmed',
          },
          503
        );
      }
      return jsonResponse({ error: `Failed to reverse transfer: ${errMsg}` }, 502);
    }

    const { error: updateError } = await supabase
      .from('wallet_transactions')
      .update({
        metadata: {
          ...existingMeta,
          transfer_reversed: true,
          transfer_reversed_at: new Date().toISOString(),
          transfer_reversal_id: reversal.id,
          transfer_reversed_by: adminUser.id,
        },
      })
      .eq('id', transactionId);
    if (updateError) {
      logCritical('transfer reversed on Stripe but failed to record reversal metadata — manual backfill required', {
        transactionId, reversalId: reversal.id, error: updateError,
      });
      await logAdminAction(supabase, {
        adminUserId: adminUser.id,
        actionType: 'reverse_stripe_transfer',
        targetUserId: t.user_id,
        targetTransactionId: transactionId,
        amount: t.amount,
        reason,
        result: 'failure',
        metadata: { error: 'reversal_record_failed', reversalId: reversal.id },
      });
      return jsonResponse(
        {
          success: false,
          error:
            'The reversal was created in Stripe but could not be recorded on the transaction. Retry with the same reason to record it (it replays the same reversal), or backfill it manually.',
          code: 'reversal_record_failed',
          transactionId,
          reversalId: reversal.id,
        },
        500
      );
    }
    await finishAccountOperation(supabase, accountOperation);

    await logAdminAction(supabase, {
      adminUserId: adminUser.id,
      actionType: 'reverse_stripe_transfer',
      targetUserId: t.user_id,
      targetTransactionId: transactionId,
      amount: t.amount,
      reason,
      result: 'success',
      metadata: { reversalId: reversal.id },
    });

    console.log(
      `[admin-withdrawals] Admin ${adminUser.id} reversed transfer ${t.stripe_transfer_id} (reversal ${reversal.id}) for transaction ${transactionId}`
    );

    return jsonResponse({ success: true, transactionId, reversalId: reversal.id });
  }

  // ─── run_reconciliation ───────────────────────────────────────────────
  // On-demand version of the daily pg_cron job — same underlying function,
  // safe to call anytime (read-heavy, only writes diagnostic findings rows,
  // never touches balances or Stripe). Returns the current unacknowledged
  // findings so this doubles as a report generator.
  if (action === 'run_reconciliation') {
    const { data: findingCount, error: rpcError } = await supabase.rpc(
      'run_withdrawal_reconciliation'
    );
    if (rpcError) {
      return jsonResponse({ error: rpcError.message || 'Reconciliation run failed' }, 500);
    }
    const { data: unacknowledged, error: findingsError } = await supabase
      .from('reconciliation_findings')
      .select('*')
      .is('acknowledged_at', null)
      .order('run_at', { ascending: false })
      .limit(100);
    if (findingsError) {
      console.error('[admin-withdrawals] Failed to fetch findings after reconciliation run', {
        error: findingsError,
      });
    }
    console.log(
      `[admin-withdrawals] Admin ${adminUser.id} ran on-demand reconciliation: ${findingCount} findings inserted this run`
    );
    return jsonResponse({
      success: true,
      findingCountThisRun: findingCount,
      unacknowledgedFindings: unacknowledged ?? [],
    });
  }

  // ─── compare_stripe ────────────────────────────────────────────────────
  // Read-only Stripe-vs-ledger comparison for a single transaction. Uses this
  // function's own STRIPE_SECRET_KEY (full platform access), not the
  // separately-restricted key some external tooling may be limited to — this
  // is the one place in the system that can actually confirm live Payout
  // status on a connected account (Stripe's Payouts list is only queryable
  // scoped to the connected account, via the `stripeAccount` request option).
  if (action === 'compare_stripe') {
    const { transactionId } = body;
    if (!transactionId) {
      return jsonResponse({ error: 'transactionId is required' }, 400);
    }

    const { data: tx, error: txError } = await supabase
      .from('wallet_transactions')
      .select(
        'id, user_id, amount, status, stripe_transfer_id, stripe_payout_id, payout_method, instant_fee_amount, stripe_connect_account_id, created_at'
      )
      .eq('id', transactionId)
      .single();
    if (txError || !tx) {
      return jsonResponse({ error: 'Transaction not found' }, 404);
    }
    const t = tx as WalletTransaction & {
      stripe_connect_account_id?: string;
      stripe_payout_id?: string | null;
      payout_method?: string;
      instant_fee_amount?: number | null;
    };

    const stripeKey = Deno.env.get('STRIPE_SECRET_KEY');
    if (!stripeKey) {
      return jsonResponse({ error: 'Stripe not configured' }, 500);
    }
    const stripe = new Stripe(stripeKey, {
      apiVersion: '2023-10-16',
      httpClient: Stripe.createFetchHttpClient(),
    });

    const result: Record<string, unknown> = {
      transactionId,
      ledgerStatus: t.status,
      ledgerAmount: t.amount,
      ledgerPayoutMethod: t.payout_method ?? 'standard',
      ledgerStripePayoutId: t.stripe_payout_id ?? null,
      ledgerInstantFeeAmount: t.instant_fee_amount ?? null,
    };

    if (t.stripe_transfer_id) {
      try {
        const transfer = await stripe.transfers.retrieve(t.stripe_transfer_id);
        result.stripeTransfer = {
          id: transfer.id,
          amount: transfer.amount / 100,
          reversed: transfer.reversed,
          amountReversed: (transfer.amount_reversed ?? 0) / 100,
          destination: transfer.destination,
          created: new Date(transfer.created * 1000).toISOString(),
        };
      } catch (e) {
        result.stripeTransferError = (e as { message?: string })?.message ?? 'lookup failed';
      }
    } else {
      result.stripeTransfer = null;
    }

    if (t.stripe_connect_account_id) {
      try {
        const payouts = await stripe.payouts.list(
          { limit: 10 },
          { stripeAccount: t.stripe_connect_account_id }
        );
        result.recentPayoutsOnAccount = payouts.data.map(p => ({
          id: p.id,
          amount: p.amount / 100,
          status: p.status,
          method: p.method,
          arrivalDate: new Date(p.arrival_date * 1000).toISOString(),
        }));
      } catch (e) {
        result.payoutsListError = (e as { message?: string })?.message ?? 'lookup failed';
      }

      try {
        const cards = await stripe.accounts.listExternalAccounts(t.stripe_connect_account_id, {
          object: 'card',
          limit: 10,
        });
        result.linkedDebitCards = cards.data.map(c => {
          const methods =
            (c as unknown as { available_payout_methods?: string[] }).available_payout_methods ?? [];
          return {
            id: c.id,
            brand: (c as unknown as { brand?: string }).brand ?? null,
            last4: (c as unknown as { last4?: string }).last4 ?? null,
            availablePayoutMethods: methods,
            instantEligible: methods.includes('instant'),
          };
        });
      } catch (e) {
        result.linkedDebitCardsError = (e as { message?: string })?.message ?? 'lookup failed';
      }
    }

    return jsonResponse(result);
  }

  // ─── list_balance_findings ──────────────────────────────────────────────────
  // Backs the balance-reconciliation admin screen: unacknowledged findings
  // first, plus the most recent snapshots for the trend view.
  //
  // Previously hard-allowlisted to 6 balance/webhook finding_types
  // (platform_balance_drift, connect_account_balance_drift,
  // missed_webhook_replayed, dispute_funds_movement, stripe_topup,
  // external_account_change) — that excluded the highest-severity types
  // reconciliation actually emits (balance_drift, stuck_pending_withdrawal,
  // completed_withdrawal_without_payout*, orphan_*), so the acknowledge
  // mechanism below existed but nobody could ever see those findings to act
  // on them: 0 of 629 findings acknowledged in a 12-day window, across every
  // type. Now shows every non-INFO finding — INFO is reconciliation's own
  // "known, already-decided backlog" marker (see
  // splitInvariantViolations/completed_withdrawal_without_payout_grandfathered
  // in reconciliation-logic.ts) and stays excluded so it doesn't compete with
  // things that still need a human decision.
  if (action === 'list_balance_findings') {
    const limit = Math.min(Math.max(Number(body.limit) || 50, 1), 200);
    const { data: findings, error: findingsErr } = await supabase
      .from('reconciliation_findings')
      .select('*')
      // Stored lowercase in the DB (verified against live data) even though
      // reconciliation/index.ts's own literals read 'CRITICAL'/'WARNING'/'INFO'
      // — something downcases before insert. Match the stored form, not the
      // source literal.
      .neq('severity', 'info')
      .order('acknowledged_at', { ascending: true, nullsFirst: true })
      .order('severity', { ascending: true }) // 'critical' < 'warning' alphabetically
      .order('run_at', { ascending: false })
      .limit(limit);
    if (findingsErr) {
      console.error('[admin-withdrawals] Failed to list balance findings', { error: findingsErr });
      return jsonResponse({ error: 'Failed to list findings' }, 500);
    }

    const { data: snapshots, error: snapshotsErr } = await supabase
      .from('stripe_balance_snapshots')
      .select('*')
      .order('captured_at', { ascending: false })
      .limit(50);
    if (snapshotsErr) {
      console.error('[admin-withdrawals] Failed to list balance snapshots', { error: snapshotsErr });
    }

    const { data: failedEvents, error: failedEventsErr } = await supabase
      .from('stripe_events')
      .select('id, stripe_event_id, event_type, status, last_error, retry_count, last_retry_at, created_at')
      .eq('status', 'failed')
      .order('last_retry_at', { ascending: false })
      .limit(50);
    if (failedEventsErr) {
      console.error('[admin-withdrawals] Failed to list failed webhook events', { error: failedEventsErr });
    }

    return jsonResponse({
      findings: findings ?? [],
      snapshots: snapshots ?? [],
      failedWebhookEvents: failedEvents ?? [],
    });
  }

  // ─── acknowledge_finding ─────────────────────────────────────────────────────
  // Read-only-safe per the automation-authorization doctrine — acknowledging a
  // finding records that a human reviewed it, it never moves money.
  if (action === 'acknowledge_finding') {
    const { findingId, resolution } = body;
    if (!findingId) {
      return jsonResponse({ error: 'findingId is required' }, 400);
    }
    // Acknowledge only (FIN-09): this used to set resolved_at too, so
    // "acknowledge" closed the finding. It now records that someone has it and
    // leaves it open; closing is admin_resolve_reconciliation_finding (note
    // required), or automatic once a withdrawal settles in Stripe. Kept for
    // app builds that still call this action. An already-acknowledged finding
    // keeps its first acknowledgement.
    const { data: existing, error: readErr } = await supabase
      .from('reconciliation_findings')
      .select('id, acknowledged_at')
      .eq('id', findingId)
      .maybeSingle();
    if (readErr) {
      console.error('[admin-withdrawals] Failed to read finding', { findingId, error: readErr });
      return jsonResponse({ error: 'Failed to acknowledge finding' }, 500);
    }
    if (!existing) {
      return jsonResponse({ error: 'Finding not found' }, 404);
    }
    const { data: updated, error: ackErr } = (existing as { acknowledged_at?: string | null }).acknowledged_at
      ? await supabase.from('reconciliation_findings').select().eq('id', findingId).maybeSingle()
      : await supabase
          .from('reconciliation_findings')
          .update({
            acknowledged_at: new Date().toISOString(),
            acknowledged_by: adminUser.id,
            acknowledge_note: resolution ?? null,
          })
          .eq('id', findingId)
          .select()
          .maybeSingle();
    if (ackErr) {
      console.error('[admin-withdrawals] Failed to acknowledge finding', { findingId, error: ackErr });
      return jsonResponse({ error: 'Failed to acknowledge finding' }, 500);
    }
    if (!updated) {
      return jsonResponse({ error: 'Finding not found' }, 404);
    }
    await logAdminAction(supabase, {
      adminUserId: adminUser.id,
      actionType: 'acknowledge_reconciliation_finding',
      targetUserId: (updated as { user_id?: string }).user_id ?? adminUser.id,
      targetTransactionId: null,
      reason: resolution || 'Acknowledged without a written resolution',
      result: 'success',
      metadata: { findingId, findingType: (updated as { finding_type?: string }).finding_type },
    });
    return jsonResponse({ success: true, finding: updated });
  }

  return jsonResponse({ error: 'Unknown action' }, 400);
});
