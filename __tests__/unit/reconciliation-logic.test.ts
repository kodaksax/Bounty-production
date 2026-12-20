/**
 * Unit tests for the Phase 8 reconciliation decision logic.
 *
 * These rules decide whether an automated process may rewrite a financial
 * record. The bar for "safe repair" is the single most important thing in the
 * reconciliation system: too permissive and it silently destroys evidence of
 * real problems; too strict and drift accumulates unnoticed.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  PAYOUT_PENDING_CRITICAL_HOURS,
  PAYOUT_PENDING_WARN_HOURS,
  STALE_PENDING_WARN_HOURS,
  TRANSFER_PENDING_WARN_HOURS,
  computeHealth,
  isSafeStatusRepair,
  ledgerAmountCents,
  normalizeStripeStatus,
  payoutAgeSeverity,
  stalePendingSeverity,
  transferAgeSeverity,
} from '../../supabase/functions/reconciliation/reconciliation-logic';

describe('normalizeStripeStatus', () => {
  it.each([
    ['paid', 'completed'],
    ['pending', 'pending'],
    ['in_transit', 'pending'],
    ['failed', 'failed'],
    ['canceled', 'cancelled'],
  ])('maps Stripe %s to ledger %s', (stripe, ledger) => {
    expect(normalizeStripeStatus(stripe)).toBe(ledger);
  });

  it('never maps in_transit to completed', () => {
    // Money in flight is not money delivered. This is the legacy bug the
    // whole migration exists to remove.
    expect(normalizeStripeStatus('in_transit')).not.toBe('completed');
  });

  it('passes an unknown status through instead of guessing', () => {
    // A new Stripe status must surface as a mismatch, not be coerced into a
    // plausible-looking known value.
    expect(normalizeStripeStatus('some_future_status')).toBe('some_future_status');
  });
});

describe('isSafeStatusRepair', () => {
  it('allows advancing a pending ledger row to paid', () => {
    expect(isSafeStatusRepair('paid', 'pending')).toBe(true);
  });

  it.each(['failed', 'canceled'])(
    'allows failed/canceled auto-repair only for Connect-native payouts (%s)',
    stripeStatus => {
      expect(isSafeStatusRepair(stripeStatus, 'pending', { connect_native: true })).toBe(true);
      expect(isSafeStatusRepair(stripeStatus, 'pending')).toBe(false);
    }
  );

  it.each(['pending', 'in_transit'])(
    'refuses to repair while Stripe is still in flight (%s)',
    stripeStatus => {
      expect(isSafeStatusRepair(stripeStatus, 'pending')).toBe(false);
    }
  );

  it('refuses to overwrite a ledger row that already claims completed', () => {
    // Ledger says done, Stripe says failed. That is a genuine conflict —
    // overwriting it would erase the evidence of whichever side is wrong.
    expect(isSafeStatusRepair('failed', 'completed')).toBe(false);
  });

  it('refuses to overwrite a ledger row that already claims failed', () => {
    expect(isSafeStatusRepair('paid', 'failed')).toBe(false);
  });

  it('refuses to overwrite a cancelled ledger row', () => {
    expect(isSafeStatusRepair('paid', 'cancelled')).toBe(false);
  });

  it('never repairs away from a terminal ledger state, for any Stripe status', () => {
    const terminalLedger = ['completed', 'failed', 'cancelled'];
    const allStripe = ['pending', 'in_transit', 'paid', 'failed', 'canceled', 'weird'];
    for (const ledger of terminalLedger) {
      for (const stripe of allStripe) {
        expect(isSafeStatusRepair(stripe, ledger)).toBe(false);
      }
    }
  });

  it('refuses an unknown Stripe status even from pending', () => {
    // We cannot know a novel status is terminal.
    expect(isSafeStatusRepair('some_future_status', 'pending')).toBe(false);
  });
});

describe('computeHealth', () => {
  const clean = {
    mismatched: 0,
    orphanStripe: 0,
    orphanLedger: 0,
    stalePending: 0,
    deltaCents: 0,
    criticalFindings: 0,
  };

  it('is GREEN when nothing was found', () => {
    expect(computeHealth(clean)).toBe('GREEN');
  });

  it('is RED on an orphan Stripe payout — real money with no record', () => {
    expect(computeHealth({ ...clean, orphanStripe: 1 })).toBe('RED');
  });

  it('is RED on an orphan ledger withdrawal', () => {
    expect(computeHealth({ ...clean, orphanLedger: 1 })).toBe('RED');
  });

  it('is RED on any non-zero amount delta, in either direction', () => {
    expect(computeHealth({ ...clean, deltaCents: 1 })).toBe('RED');
    expect(computeHealth({ ...clean, deltaCents: -1 })).toBe('RED');
  });

  it('is RED on any critical finding', () => {
    expect(computeHealth({ ...clean, criticalFindings: 1 })).toBe('RED');
  });

  it('is YELLOW on status mismatch alone', () => {
    expect(computeHealth({ ...clean, mismatched: 1 })).toBe('YELLOW');
  });

  it('is YELLOW on stale pending alone', () => {
    expect(computeHealth({ ...clean, stalePending: 1 })).toBe('YELLOW');
  });

  it('reports the worst signal, not the most recent', () => {
    expect(computeHealth({ ...clean, mismatched: 5, orphanStripe: 1 })).toBe('RED');
  });
});

describe('ledgerAmountCents', () => {
  it('a payout both sides agree on leaves no delta, and reads GREEN', () => {
    // $64.01, 2026-12-20: the report was refused for "-9.094947017729282e-13".
    expect(6401 - 64.01 * 100).not.toBe(0);
    const deltaCents = 6401 - ledgerAmountCents(64.01);
    expect(deltaCents).toBe(0);
    expect(computeHealth({ mismatched: 0, orphanStripe: 0, orphanLedger: 0, stalePending: 0, deltaCents, criticalFindings: 0 })).toBe('GREEN');
  });

  it('is whole cents for every amount up to $1,000', () => {
    for (let cents = 0; cents <= 100_000; cents++) if (ledgerAmountCents(cents / 100) !== cents) throw new Error(String(cents));
  });

  it('reads withdrawals, numeric strings and missing amounts', () => {
    expect([ledgerAmountCents(-64.01), ledgerAmountCents('64.01'), ledgerAmountCents(null), ledgerAmountCents(undefined)]).toEqual([6401, 6401, 0, 0]);
  });

  it('still shows a real one-cent difference', () => {
    expect(6402 - ledgerAmountCents(64.01)).toBe(1);
  });
});

describe('age-based severities', () => {
  it('does not warn on a fresh payout', () => {
    expect(payoutAgeSeverity(1)).toBeNull();
    expect(payoutAgeSeverity(PAYOUT_PENDING_WARN_HOURS)).toBeNull();
  });

  it('warns past the payout threshold', () => {
    expect(payoutAgeSeverity(PAYOUT_PENDING_WARN_HOURS + 1)).toBe('WARNING');
  });

  it('escalates a long-stuck payout to critical', () => {
    expect(payoutAgeSeverity(PAYOUT_PENDING_CRITICAL_HOURS + 1)).toBe('CRITICAL');
  });

  it('allows a standard payout its normal 1-2 business days without alarming', () => {
    // 24h is normal for a standard payout; alerting at that point would make
    // the alerts meaningless.
    expect(payoutAgeSeverity(20)).toBeNull();
  });

  it('warns on stale pending far sooner than on a real payout', () => {
    expect(stalePendingSeverity(STALE_PENDING_WARN_HOURS + 1)).toBe('WARNING');
    expect(stalePendingSeverity(1)).toBeNull();
    // A row with no payout id at all is suspicious much earlier than a payout
    // that Stripe has acknowledged and is working on.
    expect(STALE_PENDING_WARN_HOURS).toBeLessThan(PAYOUT_PENDING_WARN_HOURS);
  });

  it('warns quickly on an unsettled transfer', () => {
    expect(transferAgeSeverity(TRANSFER_PENDING_WARN_HOURS + 1)).toBe('WARNING');
    expect(transferAgeSeverity(1)).toBeNull();
  });
});

/**
 * Wiring assertions, not logic assertions.
 *
 * normalizeStripeStatus / isSafeStatusRepair are exercised directly at the top
 * of this file. index.ts now imports them from ./reconciliation-logic.ts rather
 * than carrying a copy, so "do the two implementations agree?" is no longer a
 * question that can be asked — there is one. What remains here are facts about
 * how the edge function is assembled, which Jest cannot reach any other way:
 * index.ts is a Deno module importing `https://` URLs and cannot be loaded.
 */
describe('reconciliation edge function wiring', () => {
  const indexSource = fs.readFileSync(
    path.join(__dirname, '../../supabase/functions/reconciliation/index.ts'),
    'utf8'
  );

  it('imports the status/repair rules rather than redefining them', () => {
    expect(indexSource).toMatch(/from '\.\/reconciliation-logic\.ts'/);
    expect(indexSource).toMatch(/normalizeStripeStatus/);
    expect(indexSource).toMatch(/isSafeStatusRepair/);
    expect(indexSource).not.toMatch(/^(export )?function normalizeStripeStatus/m);
    expect(indexSource).not.toMatch(/^(export )?function isSafeStatusRepair/m);
  });

  it('only ever repairs a row that is still pending (compare-and-set)', () => {
    // The UPDATE must re-assert status='pending' so a concurrent webhook that
    // already advanced the row cannot be clobbered.
    expect(indexSource).toContain(".eq('status', 'pending')");
  });

  it('never writes to profiles.balance', () => {
    expect(indexSource).not.toContain("from('profiles').update");
    expect(indexSource).not.toContain('update_balance');
    expect(indexSource).not.toContain('withdraw_balance');
  });

  it('never creates Stripe objects', () => {
    expect(indexSource).not.toContain('stripe.payouts.create');
    expect(indexSource).not.toContain('stripe.transfers.create');
    expect(indexSource).not.toContain('stripe.paymentIntents.create');
  });

  it('writes a report even when the run throws', () => {
    const catchIdx = indexSource.indexOf('catch (runError)');
    expect(catchIdx).toBeGreaterThan(-1);
    const catchBlock = indexSource.slice(catchIdx, catchIdx + 900);
    expect(catchBlock).toContain('reconciliation_reports');
    expect(catchBlock).toContain("health: 'RED'");
  });

  it('treats orphans on both sides as CRITICAL', () => {
    expect(indexSource).toContain("findingType: 'orphan_stripe_payout'");
    expect(indexSource).toContain("findingType: 'orphan_ledger_withdrawal'");
    const orphanStripeIdx = indexSource.indexOf("findingType: 'orphan_stripe_payout'");
    expect(indexSource.slice(orphanStripeIdx, orphanStripeIdx + 200)).toContain("'CRITICAL'");
  });

  it('adds up only whole cents, so the report can be saved', () => {
    const added = indexSource.match(/total(Ledger|Stripe)AmountCents \+= [^;]+;/g);
    expect(added).toEqual(['totalStripeAmountCents += payout.amount;', 'totalLedgerAmountCents += ledgerCents;']);
    expect(indexSource).toContain('const ledgerCents = ledgerAmountCents(local.amount);');
  });

  it('never auto-repairs an amount mismatch', () => {
    const idx = indexSource.indexOf("findingType: 'amount_mismatch'");
    expect(idx).toBeGreaterThan(-1);
    const block = indexSource.slice(idx, idx + 600);
    expect(block).toContain("'CRITICAL'");
    expect(block).not.toContain('.update(');
  });

  it('requires cron secret or admin role', () => {
    expect(indexSource).toContain('RECONCILIATION_CRON_SECRET');
    // The cron secret is compared in constant time; the admin check is the one
    // shared with every admin function (_shared/admin-auth.ts, matches is_admin()).
    expect(indexSource).toContain('secretMatches(bearer, cronSecret)');
    expect(indexSource).toContain('requireAdmin(supabase, authHeader)');
    expect(indexSource).not.toMatch(/bearer === cronSecret/);
    expect(indexSource).toContain("jsonResponse({ error: 'Unauthorized' }, 401)");
  });

  it('treats a stale job as RED rather than reporting GREEN without evidence', () => {
    expect(indexSource).toContain('jobStale');
    expect(indexSource).toContain("if (jobStale) health = 'RED'");
  });

  it('treats unreadable health inputs as RED rather than "no open findings"', () => {
    expect(indexSource).toMatch(/const \{ data: openFindings, error: findingsErr \}/);
    expect(indexSource).toContain('const healthUnreadable = !!latestErr || !!findingsErr;');
    expect(indexSource).toContain("else if (healthUnreadable) health = 'RED';");
  });

  it('alerts when a run report cannot be written', () => {
    expect(indexSource).toContain("let { error: reportWriteErr } = await supabase.from('reconciliation_reports').insert(reportRow);");
    // FIN-09: what the run compared is stored with the report.
    expect(indexSource).toMatch(/compared_items: comparedItems,\s*accounts_checked: accountsChecked,/);
    expect(indexSource).toMatch(/if \(reportWriteErr\) \{\s*[\s\S]{0,200}alert\('CRITICAL', 'reconciliation_report_write_failed'/);
  });
});
