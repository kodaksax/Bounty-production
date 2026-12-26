// Supabase Edge Function: reconciliation
//
// Phase 8 of the Stripe Connect native wallet migration.
//
// Continuously verifies that Stripe and the local ledger agree, and makes the
// disagreements visible. Three rules govern everything in this file:
//
//   1. Stripe is the source of truth. The ledger mirrors it. Where they
//      disagree, Stripe is right and the ledger is stale or wrong.
//   2. Never silently repair. A repair is only performed when it is provably
//      safe (see isSafeStatusRepair), it only ever moves the LEDGER toward
//      what Stripe already did, and every repair is recorded as a finding.
//   3. Never fabricate. No Stripe object is created here, no money moves, and
//      nothing is marked complete unless Stripe has already completed it.
//
// Routes:
//   POST /reconciliation          { action: 'run' }     — the 15-minute job (cron secret)
//   POST /reconciliation          { action: 'health' }  — admin dashboard summary (admin JWT)
//
// @ts-ignore: Allow runtime URL import for Deno/edge function.
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
// @ts-ignore: Allow runtime npm import for Deno/edge function.
import Stripe from 'https://esm.sh/stripe@14.21.0?target=deno';
// @ts-ignore: Allow runtime URL import for Deno/edge function.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { requireAdmin } from '../_shared/admin-auth.ts';
import { secretMatches } from '../_shared/secret-compare.ts';
import {
  listAllPages,
  mapWithConcurrency,
  STRIPE_READ_CONCURRENCY,
} from '../_shared/bounded-reads.ts';
// The pure decision logic, imported rather than copied. Supabase bundles the whole
// function directory, and relative local imports resolve fine -- eight other functions in
// this repo already use them (e.g. notifications/index.ts imports './handler.ts',
// connect/index.ts imports '../_shared/types.ts'). An earlier revision kept an inlined
// duplicate here, guarded by a Jest test that string-matched this file's source; that test
// could pass while the two copies diverged in behaviour, and broke on reformatting. One
// implementation, imported, removes both problems.
import {
    INVARIANT_GRANDFATHER_CUTOFF_ISO,
    PAYOUT_PENDING_CRITICAL_HOURS,
    PAYOUT_PENDING_WARN_HOURS,
    STALE_PENDING_WARN_HOURS,
    computeHealth,
    correlatePayoutToPendingWithdrawal,
    isSafeStatusRepair,
    normalizeStripeStatus,
    splitInvariantViolations,
    type Health,
    type Severity,
  ledgerAmountCents,
} from './reconciliation-logic.ts';
import { findStrandedMoney } from './stranded-money.ts';
import {
  FAILED_PAYOUT_COLUMNS,
  owesTransferReversal,
  type FailedPayoutRow,
} from '../_shared/failed-payout-reversal.ts';
import { slowRunDetails } from '../_shared/run-duration.ts';

// @ts-ignore: Deno global is not present in the Node typecheck environment.
declare const Deno: { env: { get(key: string): string | undefined } };

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// ---------------------------------------------------------------------------
// Thresholds
// ---------------------------------------------------------------------------
// The staleness thresholds and the Severity/Health vocabularies are imported
// from ./reconciliation-logic.ts above, so this function and its unit tests
// agree by construction rather than by a copy staying in sync. They are tuned
// to Stripe's own timings rather than round numbers: a standard payout
// legitimately takes 1-2 business days, so 24h pending is normal and only
// becomes suspicious well beyond that.
//
// TRANSFER_PENDING_WARN_HOURS is defined in that module but deliberately not
// imported here: nothing in this file checks transfer staleness yet. Payouts
// and generic stale-pending withdrawals are covered; pending transfers are the
// remaining gap.

/** How far back each run looks. Generous overlap so nothing falls between runs. */
const RECONCILE_WINDOW_HOURS = 72;

const HOUR_MS = 60 * 60 * 1000;

interface Finding {
  findingType: string;
  severity: Severity;
  userId: string | null;
  details: Record<string, unknown>;
}

interface UnreconciledEntry {
  kind: string;
  payoutId?: string;
  transactionId?: string;
  userId?: string | null;
  stripeStatus?: string;
  ledgerStatus?: string;
  amountCents?: number;
  ageHours?: number;
}

interface DriftReport {
  timestamp: string;
  durationMs: number;
  reconciled: number;
  mismatched: number;
  orphanStripe: number;
  orphanLedger: number;
  stalePending: number;
  totalStripeAmountCents: number;
  totalLedgerAmountCents: number;
  deltaCents: number;
  safeRepairs: number;
  /** Withdrawals asserting completion with no Stripe payout behind them. */
  completedWithoutPayout: number;
  /** Withdrawals still pending long past normal payout settlement. */
  paidButNotCompleted: number;
  /**
   * Objects this run actually examined: Stripe payouts and transfers listed,
   * ledger withdrawals in the window, and v3 release rows. A GREEN with 0 here
   * means nothing was compared, not that everything agreed (FIN-09).
   */
  comparedItems: number;
  /** Connected accounts whose payouts Stripe returned. */
  accountsChecked: number;
  health: Health;
  unreconciled: UnreconciledEntry[];
}

/**
 * Emits an alert through the project's existing structured-logging convention:
 * console.error for CRITICAL (picked up as an error by the log drain), warn
 * for WARNING. The [reconciliation-alert] prefix is the searchable key.
 */
function alert(severity: Severity, findingType: string, details: Record<string, unknown>): void {
  const payload = JSON.stringify({ severity, findingType, ...details });
  if (severity === 'CRITICAL') {
    console.error(`[reconciliation-alert][CRITICAL] ${findingType}`, payload);
  } else if (severity === 'WARNING') {
    console.warn(`[reconciliation-alert][WARNING] ${findingType}`, payload);
  } else {
    console.log(`[reconciliation-alert][INFO] ${findingType}`, payload);
  }
}

const hoursSince = (epochSecondsOrIso: number | string): number => {
  const ms =
    typeof epochSecondsOrIso === 'number'
      ? epochSecondsOrIso * 1000
      : new Date(epochSecondsOrIso).getTime();
  return (Date.now() - ms) / HOUR_MS;
};

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  const stripeKey = Deno.env.get('STRIPE_SECRET_KEY');
  if (!stripeKey) return jsonResponse({ error: 'Stripe not configured' }, 500);
  const stripe = new Stripe(stripeKey, {
    apiVersion: '2023-10-16',
    httpClient: Stripe.createFetchHttpClient(),
  });

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );

  const body = await req.json().catch(() => ({}));
  const action = typeof body.action === 'string' ? body.action : 'run';

  const authHeader = req.headers.get('Authorization') ?? '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  const cronSecret = Deno.env.get('RECONCILIATION_CRON_SECRET') ?? '';

  // ---------------------------------------------------------------------
  // Auth. The cron job presents a shared secret; a human presents an admin
  // JWT. Health is readable by either; running is restricted to cron/admin
  // so a reconciliation pass cannot be triggered as a denial-of-service.
  // ---------------------------------------------------------------------
  const isCron = secretMatches(bearer, cronSecret);
  if (!isCron) {
    // Same admin check as every other admin function (matches is_admin()).
    const adminAuth = await requireAdmin(supabase, authHeader);
    if (!adminAuth.ok) {
      // A real admin who only needs MFA, or a failed settings read, is told
      // so; everyone else keeps the uniform 401 this function always gave.
      if (adminAuth.body.code) return jsonResponse(adminAuth.body, adminAuth.status);
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }
  }

  // =====================================================================
  // action: health — admin dashboard summary
  // =====================================================================
  if (action === 'health') {
    const { data: latest, error: latestErr } = await supabase
      .from('reconciliation_reports')
      .select('*')
      .order('run_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const { data: openFindings, error: findingsErr } = await supabase
      .from('reconciliation_findings')
      .select('id, finding_type, severity, user_id, details, run_at')
      .is('resolved_at', null)
      .order('run_at', { ascending: false })
      .limit(100);
    // Fail closed: an unreadable findings list must not read as "no open
    // findings" (which let the last report's GREEN stand).
    const healthUnreadable = !!latestErr || !!findingsErr;
    if (healthUnreadable) {
      console.error('[reconciliation] health inputs unreadable', {
        reportsError: latestErr?.message ?? null,
        findingsError: findingsErr?.message ?? null,
      });
    }

    const findings = (openFindings ?? []) as Array<Record<string, unknown>>;
    // Severity is stored lowercased — reconciliation_findings carries
    // CHECK (severity IN ('info','warning','critical')) and every writer
    // lowercases on the way in. These two filters compared against uppercase
    // literals, so criticalOpen and warningOpen were ALWAYS 0 and the health
    // endpoint could never escalate on an open finding: it reported whatever
    // the last run's report row said, no matter how many critical findings
    // were sitting unresolved. Found 2026-09-01. Same class of bug as the
    // findings-insert CHECK violation noted at the persist site below.
    const sev = (f: Record<string, unknown>) => String(f.severity ?? '').toLowerCase();
    const criticalOpen = findings.filter(f => sev(f) === 'critical').length;
    const warningOpen = findings.filter(f => sev(f) === 'warning').length;

    const report = latest as Record<string, unknown> | null;

    // A stale job is itself a health problem: if reconciliation has not run,
    // GREEN would be a claim we have no evidence for.
    const lastRunAt = report?.run_at ? new Date(report.run_at as string) : null;
    const minutesSinceRun = lastRunAt ? (Date.now() - lastRunAt.getTime()) / 60000 : null;
    const jobStale = minutesSinceRun === null || minutesSinceRun > 45;

    let health: Health = (report?.health as Health) ?? 'RED';
    if (jobStale) health = 'RED';
    else if (healthUnreadable) health = 'RED';
    else if (criticalOpen > 0) health = 'RED';
    else if (warningOpen > 0 && health === 'GREEN') health = 'YELLOW';

    // GREEN over nothing is not a pass: say "not checked" (FIN-09). NULL
    // means the run predates compared_items being recorded.
    const comparedItems =
      typeof report?.compared_items === 'number' ? (report.compared_items as number) : null;
    const notChecked = health === 'GREEN' && comparedItems === 0;

    return jsonResponse({
      health,
      notChecked,
      comparedItems,
      jobStale,
      healthUnreadable,
      minutesSinceLastRun: minutesSinceRun,
      lastReport: report,
      openFindings: {
        critical: criticalOpen,
        warning: warningOpen,
        total: findings.length,
        items: findings.slice(0, 25),
      },
    });
  }

  // =====================================================================
  // action: migration_report — Phase 7 Stage B
  //
  // Per-user comparison of the legacy ledger balance against the money
  // actually held in Stripe, classified Clean / Mismatch / Needs Review.
  // Strictly read-only: this decides nothing and changes nothing, it only
  // tells us whether profiles.balance can ever be retired.
  //
  // Note the two figures are NOT expected to be equal in general. Under the
  // legacy model profiles.balance is money the platform custodies on the
  // user's behalf and has NOT sent to Stripe; under the Connect-native model
  // the money is in the connected account and profiles.balance is 0. A user
  // with balance in both places is mid-migration, which is the case that
  // needs a human.
  // =====================================================================
  if (action === 'migration_report') {
    const { data: allProfiles } = await supabase
      .from('profiles')
      .select('id, username, balance, balance_on_hold, stripe_connect_account_id')
      .or('balance.gt.0,stripe_connect_account_id.not.is.null');

    const rows = (allProfiles ?? []) as Array<{
      id: string;
      username: string | null;
      balance: number | null;
      balance_on_hold: number | null;
      stripe_connect_account_id: string | null;
    }>;

    const entries: Array<Record<string, unknown>> = [];
    let clean = 0;
    let mismatch = 0;
    let needsReview = 0;

    for (const r of rows) {
      const legacyCents = Math.round(Number(r.balance ?? 0) * 100);
      const holdCents = Math.round(Number(r.balance_on_hold ?? 0) * 100);

      let stripeAvailableCents: number | null = null;
      let stripePendingCents: number | null = null;
      let readError: string | null = null;

      if (r.stripe_connect_account_id) {
        try {
          const bal = await stripe.balance.retrieve({
            stripeAccount: r.stripe_connect_account_id,
          });
          stripeAvailableCents = (bal.available ?? [])
            .filter((b: { currency: string }) => b.currency === 'usd')
            .reduce((t: number, b: { amount: number }) => t + (b.amount ?? 0), 0);
          stripePendingCents = (bal.pending ?? [])
            .filter((b: { currency: string }) => b.currency === 'usd')
            .reduce((t: number, b: { amount: number }) => t + (b.amount ?? 0), 0);
        } catch (e) {
          readError = (e as { message?: string })?.message ?? 'balance read failed';
        }
      }

      // Classification:
      //   Clean        — legacy balance drained to zero; nothing to migrate.
      //   Mismatch     — legacy balance remains and the user CAN be paid out
      //                  (has an onboarded Connect account) — actionable.
      //   Needs Review — legacy balance remains with no way to pay it out, or
      //                  we could not read Stripe. A human must decide.
      let status: 'Clean' | 'Mismatch' | 'Needs Review';
      if (readError) {
        status = 'Needs Review';
      } else if (legacyCents === 0 && holdCents === 0) {
        status = 'Clean';
      } else if (r.stripe_connect_account_id) {
        status = 'Mismatch';
      } else {
        status = 'Needs Review';
      }

      if (status === 'Clean') clean++;
      else if (status === 'Mismatch') mismatch++;
      else needsReview++;

      // Only report rows that matter — a Clean row with no Connect account and
      // no balance is just an ordinary user, not migration state.
      if (status !== 'Clean' || legacyCents !== 0) {
        entries.push({
          userId: r.id,
          username: r.username,
          legacyBalanceCents: legacyCents,
          legacyOnHoldCents: holdCents,
          hasConnectAccount: !!r.stripe_connect_account_id,
          stripeAvailableCents,
          stripePendingCents,
          // Difference is informational only. These are different pots of
          // money, so a non-zero value is expected mid-migration.
          differenceCents:
            stripeAvailableCents === null ? null : legacyCents - stripeAvailableCents,
          status,
          readError,
        });
      }
    }

    const totalLegacyCents = entries.reduce(
      (t, e) => t + ((e.legacyBalanceCents as number) ?? 0),
      0
    );

    const retirementReady = mismatch === 0 && needsReview === 0;

    console.log('[reconciliation] migration report', {
      clean,
      mismatch,
      needsReview,
      totalLegacyCents,
      retirementReady,
    });

    return jsonResponse({
      timestamp: new Date().toISOString(),
      summary: { clean, mismatch, needsReview, totalLegacyCents },
      // profiles.balance may only be retired once every account reconciles.
      retirementReady,
      entries,
    });
  }

  if (action !== 'run') {
    return jsonResponse({ error: `Unknown action: ${action}`, code: 'unknown_action' }, 400);
  }

  // =====================================================================
  // action: run — the reconciliation pass
  // =====================================================================
  const startedAt = Date.now();
  const findings: Finding[] = [];
  const unreconciled: UnreconciledEntry[] = [];
  let reconciled = 0;
  let mismatched = 0;
  let orphanStripe = 0;
  let orphanLedger = 0;
  let stalePending = 0;
  let safeRepairs = 0;
  let completedWithoutPayout = 0;
  let paidButNotCompleted = 0;
  let totalStripeAmountCents = 0;
  let totalLedgerAmountCents = 0;
  // What this run compared (see DriftReport.comparedItems).
  let payoutsCompared = 0;
  let transfersCompared = 0;
  let v3Compared = 0;
  let ledgerCompared = 0;
  let accountsChecked = 0;

  try {
    const windowStart = new Date(Date.now() - RECONCILE_WINDOW_HOURS * HOUR_MS);
    const windowStartEpoch = Math.floor(windowStart.getTime() / 1000);

    // -----------------------------------------------------------------
    // Gather: every Connect account we know about, and every ledger
    // withdrawal in the window. Reconciliation is per-account because
    // payouts live on the connected account, not the platform.
    // -----------------------------------------------------------------
    const { data: profiles } = await supabase
      .from('profiles')
      .select('id, stripe_connect_account_id')
      .not('stripe_connect_account_id', 'is', null);

    const accounts = (profiles ?? []) as Array<{ id: string; stripe_connect_account_id: string }>;

    const { data: ledgerRows } = await supabase
      .from('wallet_transactions')
      .select(
        'id, user_id, amount, status, stripe_payout_id, stripe_transfer_id, payout_method, metadata, created_at'
      )
      .eq('type', 'withdrawal')
      .gte('created_at', windowStart.toISOString());

    const ledger = (ledgerRows ?? []) as Array<Record<string, unknown>>;
    ledgerCompared = ledger.length;
    const ledgerByPayoutId = new Map<string, Record<string, unknown>>();
    for (const row of ledger) {
      if (typeof row.stripe_payout_id === 'string') {
        ledgerByPayoutId.set(row.stripe_payout_id, row);
      }
    }

    const seenPayoutIds = new Set<string>();

    // Failed payouts whose wallet refund is recorded. "Both sides say failed"
    // is not the end of it: until the transfer is reversed the money is in the
    // connected account and in the wallet. Not limited to the window, because
    // nothing else would ever find an old one.
    const takenBackTransferIds = new Set<string>();
    const { data: failedPayoutRows, error: failedPayoutError } = await supabase
      .from('wallet_transactions')
      .select(`${FAILED_PAYOUT_COLUMNS}, user_id, amount, stripe_payout_id`)
      .eq('type', 'withdrawal')
      .eq('status', 'failed')
      .not('stripe_transfer_id', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1000);
    if (failedPayoutError) {
      findings.push({
        findingType: 'invariant_sweep_failed',
        severity: 'WARNING',
        userId: null,
        details: { stage: 'failed_payout_transfers', error: failedPayoutError.message },
      });
    }
    for (const row of (failedPayoutRows ?? []) as unknown as Array<
      FailedPayoutRow & { user_id: string; amount: number; stripe_payout_id: string | null }
    >) {
      const takenBack = row.metadata?.reversed_transfer_id;
      if (typeof takenBack === 'string') takenBackTransferIds.add(takenBack);
      if (!owesTransferReversal(row)) continue;
      const details = {
        transactionId: row.id,
        transferId: row.stripe_transfer_id,
        payoutId: row.stripe_payout_id,
        amount: row.amount,
        note: 'The payout failed and the wallet was refunded, but the transfer was not reversed, so this money exists twice. Use Reverse Stripe Transfer in Withdrawal Recovery.',
      };
      findings.push({
        findingType: 'failed_payout_transfer_not_reversed',
        severity: 'CRITICAL',
        userId: row.user_id,
        details,
      });
      alert('CRITICAL', 'failed_payout_transfer_not_reversed', details);
      unreconciled.push({
        kind: 'failed_payout_transfer_not_reversed',
        transactionId: row.id,
        userId: row.user_id,
        amountCents: Math.round(Math.abs(Number(row.amount)) * 100),
      });
    }

    // Pending withdrawals that completed hop 1 (transfer) but carry no payout
    // id. These are the rows an "orphan" Stripe payout is most likely to
    // actually belong to — see correlatePayoutToPendingWithdrawal.
    //
    // Deliberately NOT limited to RECONCILE_WINDOW_HOURS, unlike `ledger`
    // above. The whole point of this population is that it is stuck: the two
    // payouts reported as orphans on 2026-08-31 settled 66 hours old against
    // withdrawals 96 hours old, so a 72-hour ledger window excluded exactly
    // the rows that explained them. The set is small by construction (a
    // healthy system has none) and shrinks as rows resolve.
    const { data: hopTwoRows, error: hopTwoError } = await supabase
      .from('wallet_transactions')
      .select('id, user_id, amount, created_at')
      .eq('type', 'withdrawal')
      .eq('status', 'pending')
      .is('stripe_payout_id', null)
      .not('stripe_transfer_id', 'is', null)
      .order('created_at', { ascending: false })
      .limit(500);

    if (hopTwoError) {
      // Report rather than proceed silently: without this list every stuck
      // hop-2 settlement is misreported as an unexplained orphan.
      findings.push({
        findingType: 'invariant_sweep_failed',
        severity: 'WARNING',
        userId: null,
        details: {
          stage: 'hop_two_candidates',
          error: hopTwoError.message,
          note: 'Could not load pending transfer-only withdrawals; orphan payouts this run may be misclassified.',
        },
      });
    }

    const pendingHopTwoCandidates = ((hopTwoRows ?? []) as Array<Record<string, unknown>>).map(
      r => ({
        id: r.id as string,
        userId: (r.user_id as string) ?? '',
        amountCents: Math.round(Math.abs(Number(r.amount ?? 0)) * 100),
        createdAtMs: Date.parse(String(r.created_at ?? '')) || 0,
        hasPayoutId: false,
        hasTransferId: true,
      })
    );

    // Transaction ids already explained as an unrecorded hop-2 settlement, so
    // the stale-pending sweep below does not report the same event a second
    // time under a different name.
    const correlatedTxIds = new Set<string>();

    // -----------------------------------------------------------------
    // Stripe payouts, per connected account.
    // -----------------------------------------------------------------
    // Stripe is read for several accounts at once; everything decided from it
    // below, including the repairs, still runs one account at a time.
    const created = { gte: windowStartEpoch };
    const stripeReads = await mapWithConcurrency(accounts, STRIPE_READ_CONCURRENCY, async acct => {
      const accountId = acct.stripe_connect_account_id;
      let payouts: { data: Stripe.Payout[]; truncated: boolean };
      try {
        payouts = await listAllPages<Stripe.Payout>(page =>
          stripe.payouts.list({ limit: 100, created, ...page }, { stripeAccount: accountId })
        );
      } catch (listError) {
        return { listError };
      }
      try {
        const transfers = await listAllPages<Stripe.Transfer>(page =>
          stripe.transfers.list({ destination: accountId, limit: 100, created, ...page })
        );
        return { payouts, transfers };
      } catch (transferError) {
        return { payouts, transferError };
      }
    });

    for (const [acctIndex, acct] of accounts.entries()) {
      const { payouts, listError, transfers, transferError } = stripeReads[acctIndex];
      if (!payouts) {
        // An account we cannot read is a gap in coverage, not a clean pass.
        findings.push({
          findingType: 'stripe_account_unreadable',
          severity: 'WARNING',
          userId: acct.id,
          details: {
            accountId: acct.stripe_connect_account_id,
            error: (listError as { message?: string })?.message ?? 'unknown',
          },
        });
        continue;
      }
      accountsChecked++;
      payoutsCompared += payouts.data.length;
      if (payouts.truncated || transfers?.truncated) {
        findings.push({
          findingType: 'invariant_sweep_failed',
          severity: 'WARNING',
          userId: acct.id,
          details: {
            stage: 'stripe_list_truncated',
            accountId: acct.stripe_connect_account_id,
            payoutsRead: payouts.data.length,
            transfersRead: transfers?.data.length ?? 0,
            note: 'This account has more payouts or transfers in the window than one run reads. The rest were not checked.',
          },
        });
      }

      for (const payout of payouts.data) {
        seenPayoutIds.add(payout.id);
        totalStripeAmountCents += payout.amount;

        const local = ledgerByPayoutId.get(payout.id);
        const ageH = hoursSince(payout.created);

        // --- Orphan Stripe payout: real money moved, we have no record ---
        if (!local) {
          orphanStripe++;

          // Before calling it an orphan, check whether it is the hop-2
          // settlement of a withdrawal we DO know about whose payout id was
          // never backfilled. That is a materially different problem with a
          // different fix (webhook delivery), and reporting it as an orphan
          // sends an operator hunting for a payout with no owner.
          const correlation = correlatePayoutToPendingWithdrawal(
            {
              userId: acct.id,
              amountCents: payout.amount,
              createdAtMs: payout.created * 1000,
            },
            pendingHopTwoCandidates
          );

          if (correlation.kind === 'unique') {
            correlatedTxIds.add(correlation.transactionId);
            unreconciled.push({
              kind: 'payout_id_never_recorded',
              payoutId: payout.id,
              transactionId: correlation.transactionId,
              userId: acct.id,
              stripeStatus: payout.status,
              amountCents: payout.amount,
              ageHours: Math.round(ageH),
            });
            findings.push({
              findingType: 'payout_id_never_recorded',
              severity: 'CRITICAL',
              userId: acct.id,
              details: {
                payoutId: payout.id,
                transactionId: correlation.transactionId,
                accountId: acct.stripe_connect_account_id,
                amountCents: payout.amount,
                status: payout.status,
                ageHours: Math.round(ageH),
                note:
                  'Stripe settled this payout but the ledger withdrawal it appears to belong to still has no payout id and is still pending. ' +
                  'Correlated by user + exact amount + transfer-shape + ordering, UNIQUELY. This is a correlation for human review, NOT a verified link: ' +
                  'confirm in Stripe that this payout corresponds to this withdrawal before resolving, and never write the payout id from this finding alone. ' +
                  'Root cause to check first: payout.created/payout.paid webhook delivery for Connect accounts.',
              },
            });
            alert('CRITICAL', 'payout_id_never_recorded', {
              payoutId: payout.id,
              transactionId: correlation.transactionId,
              userId: acct.id,
              amountCents: payout.amount,
            });
            continue;
          }

          unreconciled.push({
            kind: 'orphan_stripe_payout',
            payoutId: payout.id,
            userId: acct.id,
            stripeStatus: payout.status,
            amountCents: payout.amount,
            ageHours: Math.round(ageH),
          });
          findings.push({
            findingType: 'orphan_stripe_payout',
            severity: 'CRITICAL',
            userId: acct.id,
            details: {
              payoutId: payout.id,
              accountId: acct.stripe_connect_account_id,
              amountCents: payout.amount,
              status: payout.status,
              ageHours: Math.round(ageH),
              // An ambiguous correlation is deliberately NOT resolved. Picking
              // between two equally-plausible withdrawals is the failure mode
              // that made amount-matching unsafe in the first place.
              ambiguousCandidates:
                correlation.kind === 'ambiguous' ? correlation.transactionIds : undefined,
              note:
                correlation.kind === 'ambiguous'
                  ? 'Stripe paid out money with no corresponding ledger row. More than one pending withdrawal could explain it (see ambiguousCandidates) — resolve by hand; do not guess.'
                  : 'Stripe paid out money with no corresponding ledger row. Do not create one automatically — investigate why it is missing.',
            },
          });
          alert('CRITICAL', 'orphan_stripe_payout', {
            payoutId: payout.id,
            userId: acct.id,
            amountCents: payout.amount,
          });
          continue;
        }

        const ledgerStatus = local.status as string;
        const expected = normalizeStripeStatus(payout.status);
        const ledgerCents = ledgerAmountCents(local.amount);
        totalLedgerAmountCents += ledgerCents;

        // --- Amount mismatch: never repairable, always critical ---
        if (ledgerCents !== payout.amount) {
          mismatched++;
          unreconciled.push({
            kind: 'amount_mismatch',
            payoutId: payout.id,
            transactionId: local.id as string,
            userId: acct.id,
            stripeStatus: payout.status,
            ledgerStatus,
            amountCents: payout.amount,
          });
          findings.push({
            findingType: 'amount_mismatch',
            severity: 'CRITICAL',
            userId: acct.id,
            details: {
              payoutId: payout.id,
              transactionId: local.id,
              stripeAmountCents: payout.amount,
              ledgerAmountCents: ledgerCents,
              note: 'Amounts disagree. Never auto-corrected — one of the two records is wrong about real money.',
            },
          });
          alert('CRITICAL', 'amount_mismatch', {
            payoutId: payout.id,
            stripeAmountCents: payout.amount,
            ledgerAmountCents: ledgerCents,
          });
          continue;
        }

        // --- Status agreement ---
        if (ledgerStatus === expected) {
          reconciled++;

          // Agreement is not the end of it: a payout both sides agree is
          // pending can still be pending for far too long.
          if (expected === 'pending' && ageH > PAYOUT_PENDING_WARN_HOURS) {
            const severity: Severity =
              ageH > PAYOUT_PENDING_CRITICAL_HOURS ? 'CRITICAL' : 'WARNING';
            findings.push({
              findingType: 'payout_pending_too_long',
              severity,
              userId: acct.id,
              details: {
                payoutId: payout.id,
                transactionId: local.id,
                ageHours: Math.round(ageH),
                stripeStatus: payout.status,
              },
            });
            alert(severity, 'payout_pending_too_long', {
              payoutId: payout.id,
              ageHours: Math.round(ageH),
            });
            unreconciled.push({
              kind: 'payout_pending_too_long',
              payoutId: payout.id,
              transactionId: local.id as string,
              userId: acct.id,
              stripeStatus: payout.status,
              ledgerStatus,
              ageHours: Math.round(ageH),
            });
          }
          continue;
        }

        // --- Statuses disagree ---
        const localMeta =
          typeof local.metadata === 'object' &&
          local.metadata !== null &&
          !Array.isArray(local.metadata)
            ? (local.metadata as Record<string, unknown>)
            : null;
        if (isSafeStatusRepair(payout.status, ledgerStatus, localMeta)) {
          // Provably safe: Stripe reached a terminal state, our row is still
          // pending. Move the ledger to match what Stripe already did. This
          // moves no money and invents nothing.
          const { error: repairError } = await supabase
            .from('wallet_transactions')
            .update({
              status: expected,
              updated_at: new Date().toISOString(),
              // `completed` only follows a Stripe-observed `paid` payout
              // (isSafeStatusRepair). Stamp that evidence in the same write:
              // the derive trigger reads stripe_payout_status, and
              // wallet_transactions_completed_withdrawal_requires_settlement
              // (20260911000100) rejects a completed withdrawal without it.
              // Leaving it out is exactly how 7 paid rows got stranded at
              // settlement_state='stripe_pending'.
              ...(expected === 'completed'
                ? { completed_at: new Date().toISOString(), stripe_payout_status: 'paid' }
                : {}),
            })
            .eq('id', local.id as string)
            .eq('status', 'pending'); // CAS: only if still pending

          if (repairError) {
            findings.push({
              findingType: 'safe_repair_failed',
              severity: 'WARNING',
              userId: acct.id,
              details: { payoutId: payout.id, transactionId: local.id, error: repairError.message },
            });
          } else {
            safeRepairs++;
            // A repair is still a finding: it records that we were out of
            // sync, which is information worth keeping even once fixed.
            findings.push({
              findingType: 'ledger_status_repaired',
              severity: 'INFO',
              userId: acct.id,
              details: {
                payoutId: payout.id,
                transactionId: local.id,
                from: ledgerStatus,
                to: expected,
                stripeStatus: payout.status,
              },
            });
            alert('INFO', 'ledger_status_repaired', {
              payoutId: payout.id,
              from: ledgerStatus,
              to: expected,
            });
          }
          continue;
        }

        // Not safely repairable — the ledger claims something Stripe does not
        // corroborate. Surface it and leave it alone.
        mismatched++;
        unreconciled.push({
          kind: 'status_mismatch',
          payoutId: payout.id,
          transactionId: local.id as string,
          userId: acct.id,
          stripeStatus: payout.status,
          ledgerStatus,
          amountCents: payout.amount,
        });
        findings.push({
          findingType: 'status_mismatch',
          severity: 'CRITICAL',
          userId: acct.id,
          details: {
            payoutId: payout.id,
            transactionId: local.id,
            stripeStatus: payout.status,
            ledgerStatus,
            note: 'Ledger claims a state Stripe does not corroborate. Not auto-repaired — requires investigation.',
          },
        });
        alert('CRITICAL', 'status_mismatch', {
          payoutId: payout.id,
          stripeStatus: payout.status,
          ledgerStatus,
        });
      }

      // ---------------------------------------------------------------
      // Transfers into this account. Transfers are effectively immediate,
      // so one sitting unsettled is a much earlier warning sign than a
      // slow payout.
      // ---------------------------------------------------------------
      if (transfers) {
        transfersCompared += transfers.data.length;
        for (const tr of transfers.data) {
          const ageH = hoursSince(tr.created);
          // A reversed transfer that the ledger still treats as money in
          // hand is a real correctness problem. One we took back after a failed
          // payout is not: the ledger already says so.
          if (
            tr.reversed &&
            tr.amount_reversed >= tr.amount &&
            !takenBackTransferIds.has(tr.id)
          ) {
            findings.push({
              findingType: 'transfer_fully_reversed',
              severity: 'CRITICAL',
              userId: acct.id,
              details: { transferId: tr.id, amountCents: tr.amount, ageHours: Math.round(ageH) },
            });
            alert('CRITICAL', 'transfer_fully_reversed', { transferId: tr.id, userId: acct.id });
            unreconciled.push({
              kind: 'transfer_fully_reversed',
              userId: acct.id,
              amountCents: tr.amount,
              ageHours: Math.round(ageH),
            });
          }
        }
      } else {
        findings.push({
          findingType: 'stripe_transfers_unreadable',
          severity: 'WARNING',
          userId: acct.id,
          details: { error: (transferError as { message?: string })?.message ?? 'unknown' },
        });
      }
    }

    // -----------------------------------------------------------------
    // Ledger-side sweep: rows Stripe never accounted for.
    // -----------------------------------------------------------------
    for (const row of ledger) {
      const payoutId = row.stripe_payout_id;
      const status = row.status as string;
      const ageH = hoursSince(row.created_at as string);

      if (typeof payoutId === 'string') {
        if (!seenPayoutIds.has(payoutId)) {
          // We recorded a payout id Stripe did not return in the window.
          orphanLedger++;
          unreconciled.push({
            kind: 'orphan_ledger_withdrawal',
            payoutId,
            transactionId: row.id as string,
            userId: (row.user_id as string) ?? null,
            ledgerStatus: status,
            ageHours: Math.round(ageH),
          });
          findings.push({
            findingType: 'orphan_ledger_withdrawal',
            severity: 'CRITICAL',
            userId: (row.user_id as string) ?? null,
            details: {
              payoutId,
              transactionId: row.id,
              ledgerStatus: status,
              ageHours: Math.round(ageH),
              note: 'Ledger references a Stripe payout Stripe did not return. Never fabricate the payout — verify in the Stripe dashboard.',
            },
          });
          alert('CRITICAL', 'orphan_ledger_withdrawal', { payoutId, transactionId: row.id });
        }
        continue;
      }

      // No payout id at all.
      //
      // THE 2026-08-13 BLIND SPOT. This branch used to be guarded by
      // `status === 'pending'` alone, so a withdrawal marked 'completed' with
      // a null payout id — the exact shape the instant-payout fallback
      // produced 13 times — fell off the end of this loop untouched. 25 such
      // rows ($526.65) passed through this job every night for a month
      // without raising anything. A completed withdrawal with no payout is
      // the most serious state this system can be in: it asserts a hunter was
      // paid while holding no evidence that anyone was.
      if (status === 'completed') {
        completedWithoutPayout++;
        unreconciled.push({
          kind: 'completed_withdrawal_without_payout',
          transactionId: row.id as string,
          userId: (row.user_id as string) ?? null,
          ledgerStatus: status,
          ageHours: Math.round(ageH),
        });
        findings.push({
          findingType: 'completed_withdrawal_without_payout',
          severity: 'CRITICAL',
          userId: (row.user_id as string) ?? null,
          details: {
            transactionId: row.id,
            amount: row.amount,
            ageHours: Math.round(ageH),
            note: 'Withdrawal is completed but references no Stripe payout. Completion is unverifiable — a Transfer alone is not payment. Do not resolve by inventing a payout id; confirm delivery in Stripe first.',
          },
        });
        alert('CRITICAL', 'completed_withdrawal_without_payout', {
          transactionId: row.id,
          userId: row.user_id,
          amount: row.amount,
        });
        continue;
      }

      // manually_paid is an explicit human decision recorded via
      // mark_externally_settled and is expected to have no Stripe payout.
      if (status === 'manually_paid') continue;

      // Pending with no payout id: either the payout was never created (the
      // /connect routes log CRITICAL when payouts.create throws) or the id was
      // never recorded. Fine briefly, a problem if it persists.
      if (status === 'pending' && ageH > STALE_PENDING_WARN_HOURS) {
        // Already reported as payout_id_never_recorded: Stripe HAS settled a
        // payout that uniquely matches this row, we simply never recorded the
        // id. Reporting it again here as "the payout was never created" would
        // describe the same event twice, with contradictory causes — which is
        // precisely how one webhook-delivery gap presented as two independent
        // classes of finding.
        if (correlatedTxIds.has(row.id as string)) continue;

        stalePending++;
        unreconciled.push({
          kind: 'stale_pending_withdrawal',
          transactionId: row.id as string,
          userId: (row.user_id as string) ?? null,
          ledgerStatus: status,
          ageHours: Math.round(ageH),
        });
        findings.push({
          findingType: 'stale_pending_withdrawal',
          severity: ageH > PAYOUT_PENDING_CRITICAL_HOURS ? 'CRITICAL' : 'WARNING',
          userId: (row.user_id as string) ?? null,
          details: {
            transactionId: row.id,
            ageHours: Math.round(ageH),
            note: 'Withdrawal pending with no Stripe payout id. Either the payout was never created or the id was never recorded.',
          },
        });
        alert(
          ageH > PAYOUT_PENDING_CRITICAL_HOURS ? 'CRITICAL' : 'WARNING',
          'stale_pending_withdrawal',
          { transactionId: row.id, ageHours: Math.round(ageH) }
        );
      }
    }

    // -----------------------------------------------------------------
    // Invariant sweep — deliberately NOT limited to the reconcile window.
    //
    // "No completed withdrawal may exist without a settled Stripe payout id"
    // is the invariant the 2026-08-13 incident violated 13 times, and the DB
    // CHECK constraint now enforces it going forward. This sweep is the
    // detection half: it reports every existing violation regardless of age,
    // so the historical rows the constraint grandfathers stay visible instead
    // of quietly aging out of a 72-hour window.
    //
    // It reports. It does not repair. Resolving one of these requires
    // confirming in Stripe whether money actually reached the hunter, which
    // is a human decision and never a job's.
    // -----------------------------------------------------------------
    const { data: invariantRows, error: invariantError } = await supabase
      .from('wallet_transactions')
      .select('id, user_id, amount, status, created_at, stripe_transfer_id')
      .eq('type', 'withdrawal')
      .eq('status', 'completed')
      .is('stripe_payout_id', null)
      .order('created_at', { ascending: false })
      .limit(500);

    if (invariantError) {
      findings.push({
        findingType: 'invariant_sweep_failed',
        severity: 'WARNING',
        userId: null,
        details: { error: invariantError.message },
      });
    } else {
      const violations = (invariantRows ?? []) as Array<Record<string, unknown>>;

      // Split the known historical set from genuinely new violations.
      //
      // Previously this emitted ONE CRITICAL rollup covering both, so the 25
      // grandfathered rows from the instant-payout fallback incident re-raised
      // a critical every run, forever — 96 times a day once the 15-minute cron
      // landed. That is the whole of the "96 completed_withdrawal_without_
      // payout_total mismatches" in the 2026-08-31 brief: one already-known,
      // already-decided backlog, recounted every 15 minutes.
      //
      // Both halves stay reported. Only a violation NEWER than the cutoff
      // means the invariant is actively being bypassed, and only that is
      // CRITICAL. The historical set stays permanently visible as INFO so it
      // cannot be forgotten, but it no longer competes with live incidents.
      const split = splitInvariantViolations(
        violations.map(r => ({
          id: String(r.id ?? ''),
          createdAtMs: Date.parse(String(r.created_at ?? '')) || 0,
          amountCents: Math.round(Math.abs(Number(r.amount ?? 0)) * 100),
        }))
      );

      const summarise = (entries: typeof split.current) => {
        return {
          count: entries.length,
          totalCents: entries.reduce((sum, entry) => sum + entry.amountCents, 0),
          oldest:
            entries.length > 0
              ? new Date(entries[entries.length - 1].createdAtMs).toISOString()
              : null,
          newest: entries.length > 0 ? new Date(entries[0].createdAtMs).toISOString() : null,
          transactionIds: entries.slice(0, 50).map(entry => entry.id),
        };
      };

      if (split.current.length > 0) {
        const summary = summarise(split.current);
        findings.push({
          findingType: 'completed_withdrawal_without_payout_total',
          severity: 'CRITICAL',
          userId: null,
          details: {
            ...summary,
            grandfatherCutoff: INVARIANT_GRANDFATHER_CUTOFF_ISO,
            note: 'Withdrawals marked completed with no Stripe payout id, created AFTER the grandfather cutoff. The invariant is being bypassed — a Transfer alone is not payment. Investigate the writer before resolving; never resolve by inventing a payout id.',
          },
        });
        alert('CRITICAL', 'completed_withdrawal_without_payout_total', {
          count: summary.count,
          totalCents: summary.totalCents,
        });
      }

      if (split.grandfathered.length > 0) {
        const summary = summarise(split.grandfathered);
        findings.push({
          findingType: 'completed_withdrawal_without_payout_grandfathered',
          severity: 'INFO',
          userId: null,
          details: {
            ...summary,
            grandfatherCutoff: INVARIANT_GRANDFATHER_CUTOFF_ISO,
            note: 'Known historical set from the instant-payout fallback incident, predating the DB CHECK constraint and grandfathered by it. These are real unverified-payment records and still need a per-row decision, but they are a standing backlog, not a live incident — reported as INFO so they do not mask a new violation. Tracked in docs/withdrawals/.',
          },
        });
      }
    }

    // Reverse direction: a payout Stripe has settled while the ledger still
    // says pending. The safe-repair path above fixes these when the payout is
    // inside the window; this catches the ones that have aged past it, where a
    // hunter has been paid but their history still shows a withdrawal in
    // progress.
    const { data: stuckRows, error: stuckError } = await supabase
      .from('wallet_transactions')
      .select('id, user_id, amount, status, created_at, stripe_payout_id')
      .eq('type', 'withdrawal')
      .eq('status', 'pending')
      .not('stripe_payout_id', 'is', null)
      .lt(
        'created_at',
        new Date(Date.now() - PAYOUT_PENDING_CRITICAL_HOURS * HOUR_MS).toISOString()
      )
      .limit(200);

    if (!stuckError && (stuckRows ?? []).length > 0) {
      for (const row of (stuckRows ?? []) as Array<Record<string, unknown>>) {
        paidButNotCompleted++;
        findings.push({
          findingType: 'pending_withdrawal_past_payout_deadline',
          severity: 'WARNING',
          userId: (row.user_id as string) ?? null,
          details: {
            transactionId: row.id,
            payoutId: row.stripe_payout_id,
            amount: row.amount,
            ageHours: Math.round(hoursSince(row.created_at as string)),
            note: 'Withdrawal still pending well past normal payout settlement. Check the payout in Stripe: if it is paid, payout.paid was missed and the row needs promoting; if it failed, the balance was never refunded.',
          },
        });
      }
      alert('WARNING', 'pending_withdrawal_past_payout_deadline', {
        count: (stuckRows ?? []).length,
      });
    }

    // -----------------------------------------------------------------
    // Repeated webhook failures.
    // -----------------------------------------------------------------
    try {
      const { count: failedWebhooks } = await supabase
        .from('stripe_events')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'failed')
        .gte('created_at', new Date(Date.now() - 24 * HOUR_MS).toISOString());

      if ((failedWebhooks ?? 0) > 0) {
        const severity: Severity = (failedWebhooks ?? 0) >= 5 ? 'CRITICAL' : 'WARNING';
        findings.push({
          findingType: 'repeated_webhook_failures',
          severity,
          userId: null,
          details: { failedCount: failedWebhooks, windowHours: 24 },
        });
        alert(severity, 'repeated_webhook_failures', { failedCount: failedWebhooks });
      }
    } catch {
      // stripe_events may not carry a status column in every environment;
      // absence of this check must not fail the whole run.
    }

    // =====================================================================
    // v3 release reconciliation — same run, same counters, same findings
    // table. Deliberately NOT a second job: the v1 lesson was that parallel
    // reconciliation mechanisms each go quiet without the others noticing.
    //
    // Diffs ledger_entries(leg='capture_release') against the real Stripe
    // Transfer, applying the identical rule v1 payouts use: a ledger row may
    // only claim confirmation when Stripe itself says so.
    // =====================================================================
    try {
      // MUST filter on the write source, not on leg alone. The Phase 1
      // backfill mirrored every v1 wallet_transactions row into
      // ledger_entries, and a v1 'release' maps to leg='capture_release'.
      // Those rows are app_state='succeeded' with no stripe_transfer_id
      // (v1 releases never created a Stripe object), so selecting by leg
      // alone reports each one as a CRITICAL v3_release_without_transfer.
      // At the time of writing that is 21 rows of legitimate v1 history
      // that would be flagged as missing money on the first run.
      const { data: v3Rows, error: v3Err } = await supabase
        .from('ledger_entries')
        .select(
          'id, bounty_id, user_id, amount_cents, app_state, stripe_state, stripe_transfer_id, created_at'
        )
        .eq('leg', 'capture_release')
        .filter('metadata->>source', 'eq', 'bounty_payments_v3_release');

      if (v3Err) {
        console.error('[reconciliation] v3 ledger read failed', v3Err);
      } else {
        v3Compared = (v3Rows ?? []).length;
        for (const row of v3Rows ?? []) {
          const ageH = Math.max(
            0,
            (Date.now() - new Date(row.created_at as string).getTime()) / 3_600_000
          );
          const transferId = row.stripe_transfer_id as string | null;

          // Claims succeeded but carries no Transfer at all: the v3 analogue
          // of a completed withdrawal with no payout.
          if (!transferId) {
            if (row.app_state === 'succeeded') {
              orphanLedger++;
              unreconciled.push({
                kind: 'v3_release_without_transfer',
                transactionId: row.id as string,
                userId: (row.user_id as string) ?? null,
                ledgerStatus: `${row.app_state}/${row.stripe_state}`,
                ageHours: Math.round(ageH),
              });
              findings.push({
                findingType: 'v3_release_without_transfer',
                severity: 'CRITICAL',
                userId: (row.user_id as string) ?? null,
                details: {
                  bountyId: row.bounty_id,
                  ledgerEntryId: row.id,
                  amountCents: row.amount_cents,
                  note: 'A v3 capture_release row claims success but references no Stripe Transfer. Do not resolve by inventing a transfer id — verify in Stripe first.',
                },
              });
              alert('CRITICAL', 'v3_release_without_transfer', {
                bountyId: row.bounty_id,
                ledgerEntryId: row.id,
              });
            }
            continue;
          }

          let transfer: Stripe.Transfer | null = null;
          try {
            transfer = await stripe.transfers.retrieve(transferId);
          } catch (retrErr) {
            const code = (retrErr as { code?: string })?.code;
            if (code === 'resource_missing') {
              orphanLedger++;
              unreconciled.push({
                kind: 'v3_orphan_ledger_transfer',
                transactionId: row.id as string,
                userId: (row.user_id as string) ?? null,
                ledgerStatus: `${row.app_state}/${row.stripe_state}`,
                ageHours: Math.round(ageH),
              });
              findings.push({
                findingType: 'v3_orphan_ledger_transfer',
                severity: 'CRITICAL',
                userId: (row.user_id as string) ?? null,
                details: {
                  bountyId: row.bounty_id,
                  transferId,
                  note: 'Ledger references a Stripe Transfer that Stripe does not return.',
                },
              });
              alert('CRITICAL', 'v3_orphan_ledger_transfer', { transferId });
            } else {
              console.error('[reconciliation] v3 transfer retrieve failed', {
                transferId,
                retrErr,
              });
            }
            continue;
          }

          // A reversed Transfer paid nobody. If the ledger still says
          // confirmed, that is an active false claim of payment.
          if (transfer?.reversed) {
            mismatched++;
            unreconciled.push({
              kind: 'v3_transfer_reversed',
              transactionId: row.id as string,
              userId: (row.user_id as string) ?? null,
              ledgerStatus: `${row.app_state}/${row.stripe_state}`,
              ageHours: Math.round(ageH),
            });
            findings.push({
              findingType: 'v3_transfer_reversed',
              severity: 'CRITICAL',
              userId: (row.user_id as string) ?? null,
              details: {
                bountyId: row.bounty_id,
                transferId,
                amountReversed: transfer.amount_reversed,
                ledgerStripeState: row.stripe_state,
                note: 'Stripe reversed this Transfer. The hunter was not paid; the bounty needs manual review.',
              },
            });
            alert('CRITICAL', 'v3_transfer_reversed', { transferId, bountyId: row.bounty_id });
            continue;
          }

          // Amounts must agree exactly.
          if (Number(transfer?.amount) !== Number(row.amount_cents)) {
            mismatched++;
            unreconciled.push({
              kind: 'v3_transfer_amount_mismatch',
              transactionId: row.id as string,
              userId: (row.user_id as string) ?? null,
              ledgerStatus: `${row.app_state}/${row.stripe_state}`,
              ageHours: Math.round(ageH),
            });
            findings.push({
              findingType: 'v3_transfer_amount_mismatch',
              severity: 'CRITICAL',
              userId: (row.user_id as string) ?? null,
              details: {
                bountyId: row.bounty_id,
                transferId,
                stripeAmountCents: transfer?.amount,
                ledgerAmountCents: row.amount_cents,
              },
            });
            alert('CRITICAL', 'v3_transfer_amount_mismatch', { transferId });
            continue;
          }

          // Stripe confirms it, the ledger does not: the transfer.created
          // webhook was missed or failed. Flag rather than self-heal.
          if (row.stripe_state !== 'confirmed') {
            if (ageH > STALE_PENDING_WARN_HOURS) {
              stalePending++;
              unreconciled.push({
                kind: 'v3_release_unconfirmed',
                transactionId: row.id as string,
                userId: (row.user_id as string) ?? null,
                ledgerStatus: `${row.app_state}/${row.stripe_state}`,
                ageHours: Math.round(ageH),
              });
              findings.push({
                findingType: 'v3_release_unconfirmed',
                severity: 'WARNING',
                userId: (row.user_id as string) ?? null,
                details: {
                  bountyId: row.bounty_id,
                  transferId,
                  ageHours: Math.round(ageH),
                  note: 'Stripe shows a healthy Transfer but the ledger never received transfer.created. Likely a missed webhook.',
                },
              });
              alert('WARNING', 'v3_release_unconfirmed', {
                transferId,
                ageHours: Math.round(ageH),
              });
            }
            continue;
          }

          reconciled++;
        }
      }
    } catch (v3PassErr) {
      // The v3 pass must never take down the v1 reconciliation run.
      console.error('[reconciliation] v3 pass threw (non-fatal)', v3PassErr);
    }

    // Jobs, not withdrawals: card releases Stripe finished and never told us
    // about, refunds nobody recorded, and money left on a finished job. Each
    // part reports its own failure, so this never takes down the run.
    const stranded = await findStrandedMoney(supabase, stripe);
    findings.push(...stranded.findings);
    safeRepairs += stranded.confirmed;
    for (const f of stranded.findings) alert(f.severity, f.findingType, f.details);

    // First in the batch: invariant_sweep_failed keeps one open row, and a
    // check that actually failed this run should be the one it describes.
    const slowRun = slowRunDetails('reconciliation', Date.now() - startedAt, accountsChecked);
    if (slowRun) {
      findings.unshift({ findingType: 'invariant_sweep_failed', severity: 'WARNING', userId: null, details: slowRun });
      alert('WARNING', 'reconciliation_run_slow', slowRun);
    }

    const deltaCents = totalStripeAmountCents - totalLedgerAmountCents;
    const comparedItems = payoutsCompared + transfersCompared + ledgerCompared + v3Compared + stranded.compared;
    const criticalFindings = findings.filter(f => f.severity === 'CRITICAL').length;
    const health = computeHealth({
      mismatched,
      orphanStripe,
      orphanLedger,
      // YELLOW is "something needs a human eventually", which money on a
      // finished job is. Not added to the report's stale_pending column: that
      // one counts withdrawals.
      stalePending: stalePending + stranded.waiting,
      deltaCents,
      criticalFindings,
    });

    // Persist findings (skip INFO-level repairs already captured above? no —
    // keep everything; the audit value is in the complete picture).
    //
    // severity is lowercased on the way in: reconciliation_findings carries
    // CHECK (severity IN ('info','warning','critical')) while this file's
    // Severity type is uppercase. Every findings insert from this function had
    // been failing that constraint since it shipped — and because the error is
    // logged and swallowed below, the job reported healthy counts while
    // writing nothing. The findings visible in the table all came from the
    // separate run_withdrawal_reconciliation() DB function, which masked it.
    // Found 2026-08-16 while verifying that the new invariant sweep actually
    // recorded anything.
    //
    // IDEMPOTENT since 2026-09-01. This was a plain INSERT, and production runs
    // this function every 15 minutes (cron `stripe-payout-reconciliation-15min`),
    // so every unresolved problem wrote 96 rows a day. The "288 critical
    // financial mismatches" in the 2026-08-31 brief was 96 runs x 3 underlying
    // issues; the 08-28 -> 08-31 "climb" was the cron reaching a full day. The
    // backlog counter was measuring the schedule, not the system.
    //
    // record_reconciliation_finding() keys each finding on the durable
    // identity of the problem and UPDATEs on repeat, bumping last_seen_at and
    // occurrence_count. The critical-alert trigger is AFTER INSERT only, so an
    // operator is paged when a problem APPEARS and not every 15 minutes while
    // it stays open. See migration 20260901140000.
    //
    // Persisted in ONE round trip. This was a per-finding loop, i.e. one
    // sequential PostgREST call each — the cost scaled with the size of the
    // backlog the sweep exists to find, inside a function with a 55s cron
    // timeout. record_reconciliation_findings() applies each element in its own
    // subtransaction, so a single malformed finding still cannot discard the
    // rest, and per-element failures come back in `errors` rather than raising.
    if (findings.length > 0) {
      let persisted = 0;
      const persistErrors: string[] = [];

      const { data: persistResult, error: batchError } = await supabase.rpc(
        'record_reconciliation_findings',
        {
          p_findings: findings.map(f => ({
            finding_type: f.findingType,
            severity: f.severity.toLowerCase(),
            user_id: f.userId,
            details: f.details,
            auto_repaired:
              f.findingType === 'ledger_status_repaired' || f.findingType === 'card_release_confirmed_from_stripe',
          })),
        }
      );

      if (batchError) {
        // The whole call failed (permissions, function missing, transport).
        // Report every finding as unpersisted so the alert below is accurate.
        persistErrors.push(...findings.map(f => `${f.findingType}: ${batchError.message}`));
      } else {
        const result = (persistResult ?? {}) as {
          recorded?: number;
          errors?: Array<{ finding_type?: string; error?: string }>;
        };
        persisted = result.recorded ?? 0;
        for (const e of result.errors ?? []) {
          persistErrors.push(`${e.finding_type ?? 'unknown'}: ${e.error ?? 'unknown error'}`);
        }
      }

      if (persistErrors.length > 0) {
        // Loud: a reconciliation run whose findings vanish is worse than one
        // that did not run, because it looks like a clean pass.
        console.error(
          '[reconciliation-alert][CRITICAL] findings_persist_failed',
          JSON.stringify({
            errors: persistErrors.slice(0, 10),
            failed: persistErrors.length,
            persisted,
            findingCount: findings.length,
          })
        );
      }
    }

    const report: DriftReport = {
      timestamp: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      reconciled,
      mismatched,
      orphanStripe,
      orphanLedger,
      stalePending,
      totalStripeAmountCents,
      totalLedgerAmountCents,
      deltaCents,
      safeRepairs,
      completedWithoutPayout,
      paidButNotCompleted,
      comparedItems,
      accountsChecked,
      health,
      unreconciled,
    };

    const reportRow = {
      duration_ms: report.durationMs,
      reconciled,
      mismatched,
      orphan_stripe: orphanStripe,
      orphan_ledger: orphanLedger,
      stale_pending: stalePending,
      total_stripe_amount_cents: totalStripeAmountCents,
      total_ledger_amount_cents: totalLedgerAmountCents,
      delta_cents: deltaCents,
      health,
      safe_repairs: safeRepairs,
      unreconciled,
      compared_items: comparedItems,
      accounts_checked: accountsChecked,
    };
    let { error: reportWriteErr } = await supabase.from('reconciliation_reports').insert(reportRow);
    if (reportWriteErr && /compared_items|accounts_checked/.test(reportWriteErr.message ?? '')) {
      // Deployed ahead of the migration that adds the columns: keep writing
      // the report (a missing row reads as a dead job) and say so.
      console.error('[reconciliation] compared_items column missing; report written without it');
      const { compared_items: _c, accounts_checked: _a, ...legacyRow } = reportRow;
      ({ error: reportWriteErr } = await supabase.from('reconciliation_reports').insert(legacyRow));
    }
    if (reportWriteErr) {
      // Without the row, health reads this run as missing and goes RED once
      // stale; say why now rather than leave it to look like a skipped job.
      alert('CRITICAL', 'reconciliation_report_write_failed', {
        error: reportWriteErr.message,
        health,
      });
    }

    console.log('[reconciliation] run complete', {
      health,
      reconciled,
      mismatched,
      orphanStripe,
      orphanLedger,
      stalePending,
      safeRepairs,
      completedWithoutPayout,
      paidButNotCompleted,
      comparedItems,
      accountsChecked,
      deltaCents,
      durationMs: report.durationMs,
    });

    return jsonResponse(report);
  } catch (runError) {
    const message = (runError as { message?: string })?.message ?? 'unknown error';
    console.error('[reconciliation] run failed', message);

    // Write a report even on failure. A crashed job that leaves no row is
    // indistinguishable from a job that never ran, and both look like silence.
    const { error: failureReportErr } = await supabase.from('reconciliation_reports').insert({
      duration_ms: Date.now() - startedAt,
      health: 'RED',
      error: message,
      unreconciled: [],
    });
    alert('CRITICAL', 'reconciliation_run_failed', {
      error: message,
      reportWritten: !failureReportErr,
    });

    return jsonResponse(
      { error: 'Reconciliation run failed', detail: message, health: 'RED' },
      500
    );
  }
});
