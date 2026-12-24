/**
 * Two wallet balances (supabase/migrations/20261203120000_wallet_two_balances.sql).
 *
 * The SQL itself is exercised end to end by
 * scripts/verify-wallet-two-balances-pglite.mjs (135 checks: every
 * transaction type, the escrow split and its exact reversal, withdrawal
 * limits, the 72 h rule, the linked-pair hold, velocity, refund-to-card
 * limits, grants, backfill, reconciliation, rollback). The last test here
 * runs it when @electric-sql/pglite is installed (or PGLITE_DIR points at it).
 *
 * This file covers the TypeScript decisions around the SQL and pins the
 * contracts between the migration and the edge functions. No Stripe call is
 * made: nothing here creates a charge, refund or payout.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  CARD_REFUND_WINDOW_DAYS,
  WALLET_CARD_REFUND_PURPOSE,
  cashOutAvailable,
  isDefinitiveRefundFailure,
  isFraudDecline,
  refundableToCard,
  selfServeCardRefundEnabled,
  walletCardRefundTxId,
} from '../../supabase/functions/_shared/wallet-balances';
import { mapWithdrawBalanceError } from '../../supabase/functions/connect/withdrawal-validation';

jest.mock('../../lib/supabase', () => ({ supabase: { auth: { getSession: jest.fn() }, from: jest.fn() } }));
jest.mock('../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn(async () => {}) } }));
// eslint-disable-next-line import/first
import {
  WALLET_COPY,
  cashOutExplanation,
  describeRefundToCard,
  parseBalanceSplit,
} from '../../lib/services/wallet-balance-split';

const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const MIGRATION = read('supabase/migrations/20261203120000_wallet_two_balances.sql');
const BACKFILL = read('supabase/migrations/20261203120100_wallet_withdrawable_backfill.sql');
const VELOCITY = read('supabase/migrations/20261206120000_wallet_velocity_five_topups.sql');
const WEBHOOKS = read('supabase/functions/webhooks/index.ts');
const WALLET = read('supabase/functions/wallet/index.ts');
const CONNECT = read('supabase/functions/connect/index.ts');
const ADMIN_WD = read('supabase/functions/admin-withdrawals/index.ts');

// Words that would name the anti-fraud rules to a person.
const RULE_WORDS = /fraud|linked|fingerprint|same card|device|\bIP\b|velocity|suspicious/i;

/** The body of one SQL function definition in the migration. */
function fnBody(sql: string, name: string): string {
  const start = sql.indexOf(`FUNCTION public.${name}(`);
  if (start < 0) throw new Error(`${name} not defined`);
  const end = sql.indexOf('$function$;', start);
  return sql.slice(start, end);
}

describe('cash-out and card-refund limits', () => {
  it('cash out = withdrawable - dispute hold, never negative', () => {
    expect(cashOutAvailable({ balance: 50, withdrawable_balance: 30, balance_on_hold: 5 })).toBe(25);
    expect(cashOutAvailable({ balance: 50, withdrawable_balance: 3, balance_on_hold: 5 })).toBe(0);
    expect(cashOutAvailable({ balance: '45.00', withdrawable_balance: '0.00' })).toBe(0);
    expect(cashOutAvailable(null)).toBe(0);
  });

  it('refundable to card = balance - withdrawable - hold, and 0 unless active', () => {
    expect(refundableToCard({ balance: 50, withdrawable_balance: 5, balance_on_hold: 0, account_status: 'active' })).toBe(45);
    expect(refundableToCard({ balance: 50, withdrawable_balance: 5, balance_on_hold: 5 })).toBe(40);
    expect(refundableToCard({ balance: 50, withdrawable_balance: 0, account_status: 'suspended' })).toBe(0);
    expect(refundableToCard({ balance: 50, withdrawable_balance: 0, account_status: 'banned' })).toBe(0);
  });

  it('earnings under an uncleared hold never count as refundable to a card', () => {
    // 500 held + 20 added: only the 20 the user added can go back.
    expect(refundableToCard({ balance: 520, withdrawable_balance: 0, account_status: 'active' }, 500)).toBe(20);
    // All held: nothing.
    expect(refundableToCard({ balance: 500, withdrawable_balance: 0, account_status: 'active' }, 500)).toBe(0);
    // Held amount larger than what is left after spending: never negative.
    expect(refundableToCard({ balance: 100, withdrawable_balance: 0, balance_on_hold: 0 }, 500)).toBe(0);
    // Default (no held earnings) is unchanged.
    expect(refundableToCard({ balance: 50, withdrawable_balance: 5 })).toBe(45);
  });

  it('GET /wallet/balance subtracts held earnings and offers no refund if it cannot read them', () => {
    expect(WALLET).toContain("supabase.rpc('wallet_uncleared_earnings_hold'");
    expect(WALLET).toContain('refundableToCard: heldEarnings === null ? 0 : refundableToCard(typedProfile, heldEarnings)');
  });

  it('the refund window is 180 days', () => {
    expect(CARD_REFUND_WINDOW_DAYS).toBe(180);
  });
});

describe('velocity: fraud declines', () => {
  it.each(['fraudulent', 'merchant_blacklist', 'stolen_card', 'lost_card', 'FRAUDULENT'])('%s counts', code => {
    expect(isFraudDecline({ code: 'card_declined', decline_code: code })).toBe(true);
  });
  it.each(['insufficient_funds', 'generic_decline', 'expired_card', undefined])('%s does not', code => {
    expect(isFraudDecline({ code: 'card_declined', decline_code: code })).toBe(false);
  });
  it('no error, no count', () => {
    expect(isFraudDecline(null)).toBe(false);
  });
});

describe('card refunds: routing and failure handling', () => {
  const TX = '0d4c8b6e-2f6a-4c37-9b1e-5d3c2a1b0f9e';
  it('recognises a wallet card refund by its metadata', () => {
    expect(walletCardRefundTxId({ id: 're_1', metadata: { purpose: WALLET_CARD_REFUND_PURPOSE, wallet_tx_id: TX } })).toBe(TX);
    expect(walletCardRefundTxId({ id: 're_2', metadata: { purpose: 'other', wallet_tx_id: TX } })).toBeNull();
    expect(walletCardRefundTxId({ id: 're_3', metadata: { purpose: WALLET_CARD_REFUND_PURPOSE, wallet_tx_id: 'x' } })).toBeNull();
    expect(walletCardRefundTxId({ id: 're_4' })).toBeNull();
  });

  it('puts money back only when Stripe definitely did not refund', () => {
    expect(isDefinitiveRefundFailure({ type: 'StripeInvalidRequestError', statusCode: 400 })).toBe(true);
    expect(isDefinitiveRefundFailure({ type: 'StripeCardError', statusCode: 402 })).toBe(true);
    // The first refund may exist: never re-credit on these.
    expect(isDefinitiveRefundFailure({ type: 'StripeIdempotencyError', statusCode: 400 })).toBe(false);
    expect(isDefinitiveRefundFailure({ type: 'StripeConnectionError' })).toBe(false);
    expect(isDefinitiveRefundFailure({ type: 'StripeAPIError', statusCode: 500 })).toBe(false);
    expect(isDefinitiveRefundFailure({ type: 'StripeRateLimitError', statusCode: 429 })).toBe(false);
    expect(isDefinitiveRefundFailure({ statusCode: 409 })).toBe(false);
    expect(isDefinitiveRefundFailure(null)).toBe(false);
  });
});

describe('self-serve card refunds (Dec 24 owner decision)', () => {
  it('are off unless the secret is exactly true', () => {
    expect(selfServeCardRefundEnabled(undefined)).toBe(false);
    expect(selfServeCardRefundEnabled(null)).toBe(false);
    expect(selfServeCardRefundEnabled('')).toBe(false);
    expect(selfServeCardRefundEnabled('false')).toBe(false);
    expect(selfServeCardRefundEnabled('1')).toBe(false);
    expect(selfServeCardRefundEnabled('true')).toBe(true);
    expect(selfServeCardRefundEnabled(' TRUE ')).toBe(true);
  });

  it('the endpoint refuses before reserving or touching Stripe', () => {
    const src = read('supabase/functions/wallet/index.ts');
    const route = src.indexOf("subPath === '/refund-to-card'");
    const gate = src.indexOf("selfServeCardRefundEnabled(Deno.env.get('WALLET_SELF_REFUND_ENABLED'))", route);
    expect(route).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(route);
    expect(gate).toBeLessThan(src.indexOf('begin_wallet_card_refund', route));
    expect(gate).toBeLessThan(src.indexOf("Deno.env.get('STRIPE_SECRET_KEY')", route));
  });
});

describe('app copy', () => {
  it('uses the agreed wording', () => {
    expect(WALLET_COPY.cashOutLabel).toBe('Available to cash out');
    expect(WALLET_COPY.walletBalanceLabel).toBe('Wallet balance');
    expect(WALLET_COPY.topUpNote).toBe(
      'Money you add is for posting bounties. Only money you earn can be cashed out. If you need money you added and never spent back on your card, contact support.'
    );
    expect(WALLET_COPY.refundAction).toBe('Need unspent money back? Contact support');
  });

  it('the withdraw line appears only when part of the wallet cannot be cashed out', () => {
    expect(cashOutExplanation(50, 50)).toBeNull();
    expect(cashOutExplanation(0, 0)).toBeNull();
    const line = cashOutExplanation(45, 0)!;
    expect(line).toContain("$45.00 of your wallet can't be cashed out");
    expect(line).not.toMatch(RULE_WORDS);
  });

  it('no user-facing refusal names a fraud rule', () => {
    for (const msg of ['account_too_new: withdrawals are not available yet', 'Insufficient withdrawable balance: balance=50']) {
      expect(mapWithdrawBalanceError(msg).error).not.toMatch(RULE_WORDS);
    }
    expect(describeRefundToCard({ refundedAmount: 0, pendingAmount: 0, failedAmount: 5, supportAmount: 10, newBalance: null, withdrawableBalance: null })).not.toMatch(RULE_WORDS);
  });

  it('maps the two new withdraw_balance refusals', () => {
    expect(mapWithdrawBalanceError('account_too_new: withdrawals are not available yet for profile x')).toMatchObject({
      code: 'cash_out_not_available_yet',
      status: 403,
    });
    expect(mapWithdrawBalanceError('Insufficient withdrawable balance: balance=50 withdrawable=0')).toMatchObject({
      code: 'insufficient_withdrawable',
      status: 400,
    });
    // Unchanged paths.
    expect(mapWithdrawBalanceError('Balance is frozen for profile x').code).toBe('balance_frozen');
    expect(mapWithdrawBalanceError('Insufficient available balance').code).toBe('insufficient_balance');
  });

  it('connect keeps its inline copy of the mapper in sync', () => {
    expect(CONNECT).toContain("code: 'cash_out_not_available_yet'");
    expect(CONNECT).toContain("code: 'insufficient_withdrawable'");
  });

  it('describes refund results in plain words', () => {
    expect(describeRefundToCard({ refundedAmount: 15, pendingAmount: 5, failedAmount: 0, supportAmount: 0, newBalance: 0, withdrawableBalance: 0 }))
      .toBe('$20.00 is on its way back to your card. Card refunds usually show up in 5–10 business days.');
    expect(describeRefundToCard({ refundedAmount: 0, pendingAmount: 0, failedAmount: 0, supportAmount: 10, newBalance: 0, withdrawableBalance: 0 }))
      .toContain('our support team will send it back');
  });

  it('reads the split from GET /wallet/balance, and an older server as all 0', () => {
    expect(parseBalanceSplit({ withdrawableBalance: 30, cashOutAvailable: 25, refundableToCard: 20 }))
      .toEqual({ withdrawableBalance: 30, cashOutAvailable: 25, refundableToCard: 20 });
    expect(parseBalanceSplit({ balance: 50 })).toEqual({ withdrawableBalance: 0, cashOutAvailable: 0, refundableToCard: 0 });
    expect(parseBalanceSplit(null)).toEqual({ withdrawableBalance: 0, cashOutAvailable: 0, refundableToCard: 0 });
  });
});

describe('migration contract', () => {
  it('adds the column with both bounds and the per-row delta', () => {
    expect(MIGRATION).toMatch(/ADD COLUMN IF NOT EXISTS withdrawable_balance numeric\(10,2\) NOT NULL DEFAULT 0/);
    expect(MIGRATION).toContain('CHECK (withdrawable_balance >= 0 AND withdrawable_balance <= balance)');
    expect(MIGRATION).toMatch(/ADD COLUMN IF NOT EXISTS withdrawable_delta numeric\(10,2\)/);
  });

  it('every balance writer goes through the primitive', () => {
    expect(fnBody(MIGRATION, 'apply_deposit')).toContain('public.wallet_move(p_user_id, p_amount, 0)');
    expect(fnBody(MIGRATION, 'apply_escrow')).toContain('public.wallet_debit_spend(v_tx_id, p_user_id, p_amount)');
    expect(fnBody(MIGRATION, 'fn_reserve_bounty_escrow')).toContain('public.wallet_debit_spend(v_tx_id, v_poster_id, v_amount)');
    expect(fnBody(MIGRATION, 'apply_release_tx')).toContain('public.wallet_credit_release(p_tx_id, p_hunter_id, p_amount)');
    expect(fnBody(MIGRATION, 'fn_release_wallet_escrow_for_dispute')).toContain('public.wallet_credit_release(');
    expect(fnBody(MIGRATION, 'apply_refund_tx')).toContain('public.wallet_credit_escrow_refund(');
    expect(fnBody(MIGRATION, 'fn_refund_wallet_escrow_for_dispute')).toContain('public.wallet_credit_escrow_refund(');
    expect(fnBody(MIGRATION, 'admin_approve_bounty_cancellation')).toContain('public.wallet_credit_escrow_refund(');
    expect(fnBody(MIGRATION, 'fail_legacy_withdrawal')).toContain('public.wallet_move(p_user_id, refund_amount, refund_amount)');
    expect(fnBody(MIGRATION, 'withdraw_balance')).toContain('public.wallet_move(p_user_id, -p_amount, -p_amount)');
    // No rewritten function writes profiles.balance directly any more.
    for (const name of ['apply_deposit', 'apply_release_tx', 'apply_refund_tx', 'apply_refund', 'withdraw_balance', 'update_balance']) {
      expect(fnBody(MIGRATION, name)).not.toMatch(/SET\s+balance\s*=/i);
    }
  });

  it('withdrawal: only earned money, less the hold, and not before 72 h', () => {
    const body = fnBody(MIGRATION, 'withdraw_balance');
    expect(body).toContain("v_available := COALESCE(v_withdrawable, 0) - COALESCE(v_balance_on_hold, 0);");
    expect(body).toContain("interval '72 hours'");
    expect(body).toContain('account_created_at(p_user_id)');
  });

  it('admin adjustment takes an explicit withdrawable flag, default false', () => {
    expect(MIGRATION).toContain('p_withdrawable boolean DEFAULT false');
    expect(MIGRATION).toContain('DROP FUNCTION IF EXISTS public.admin_apply_balance_adjustment(uuid, uuid, numeric, text, text, uuid);');
  });

  it('the linked-pair hold checks card, device, first IP and a new poster', () => {
    const body = fnBody(MIGRATION, 'wallet_release_hold_reasons');
    for (const r of ['shared_card', 'shared_device', 'shared_signup_ip', 'poster_account_new']) expect(body).toContain(`'${r}'`);
    expect(fnBody(MIGRATION, 'wallet_credit_release')).toContain("'wallet_earnings_hold'");
  });

  it('velocity: 2 fraud declines or 5 failed top-ups in 24 h suspend (latest definition)', () => {
    const body = fnBody(VELOCITY, 'record_payment_failure');
    expect(body).toContain("interval '24 hours'");
    expect(body).toContain('v_fraud >= 2 OR v_topups >= 5');
    expect(body).toContain("SET account_status = 'suspended'");
    expect(body).toContain("'payment_velocity'");
  });

  it('client writes to withdrawable_balance are blocked and new profiles start at 0', () => {
    expect(fnBody(MIGRATION, 'prevent_client_writes_to_protected_profile_columns'))
      .toContain('NEW.withdrawable_balance IS DISTINCT FROM OLD.withdrawable_balance');
    expect(fnBody(MIGRATION, 'fn_profiles_withdrawable_follow_balance')).toContain('NEW.withdrawable_balance := 0;');
  });

  it('card refunds exclude earnings under an uncleared hold; clearing stamps the release row', () => {
    const refund = fnBody(MIGRATION, 'begin_wallet_card_refund');
    expect(refund).toContain('- public.wallet_uncleared_earnings_hold(p_user_id)');
    const held = fnBody(MIGRATION, 'wallet_uncleared_earnings_hold');
    expect(held).toContain("t.metadata ? 'earnings_hold'");
    expect(held).toContain("NOT ((t.metadata -> 'earnings_hold') ? 'cleared_at')");
    expect(fnBody(MIGRATION, 'admin_clear_earnings_hold')).toContain("'{earnings_hold,cleared_at}'");
    for (const env of ['production', 'staging']) {
      expect(read(`supabase/rollbacks/${env}/20261203120000_wallet_two_balances.down.sql`))
        .toContain('DROP FUNCTION IF EXISTS public.wallet_uncleared_earnings_hold(uuid);');
    }
  });

  it('the production deploy gate knows every new function and table, so functions cannot ship first', () => {
    // deploy-edge-functions.yml runs scripts/check-rls-policies.js against
    // production before deploying; a manifest function or table missing from
    // the database fails it.
    const manifest = JSON.parse(read('supabase/security/rls-manifest.json'));
    const sigs = new Set(manifest.functions.map((f: { signature: string }) => f.signature));
    for (const sig of [
      'wallet_move(uuid,numeric,numeric)', 'update_earned_balance(uuid,numeric,uuid)',
      'record_payment_failure(uuid,text,text,text,text,text,boolean)', 'begin_wallet_card_refund(uuid,numeric,integer)',
      'complete_wallet_card_refund(uuid,text,text)', 'wallet_uncleared_earnings_hold(uuid)',
      // 20261207220100 (FIN-02) added p_bounty_id; the gate checks the live signature.
      'admin_apply_balance_adjustment(uuid,uuid,numeric,text,text,uuid,boolean,uuid)',
      'wallet_withdrawable_backfill(boolean)', 'admin_clear_earnings_hold(uuid,text)',
    ]) {
      expect(sigs.has(sig)).toBe(true);
    }
    for (const t of ['account_signup_ips', 'wallet_payment_failures', 'wallet_withdrawable_backfill']) {
      expect(manifest.protected[t]).toEqual({ policies: [], grants: { anon: [], authenticated: [] } });
    }
  });

  it('backend-only functions are revoked from anon and authenticated', () => {
    for (const f of ['wallet_move(uuid, numeric, numeric)', 'update_earned_balance(uuid, numeric, uuid)', 'begin_wallet_card_refund(uuid, numeric, integer)', 'withdraw_balance(uuid, numeric)', 'wallet_uncleared_earnings_hold(uuid)']) {
      expect(MIGRATION).toContain(`'public.${f}'`);
    }
    expect(MIGRATION).toContain("EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f);");
  });

  it('backfill has a dry-run default, refuses a second apply, and can be reverted', () => {
    expect(BACKFILL).toContain('wallet_withdrawable_backfill(p_apply boolean DEFAULT false)');
    expect(BACKFILL).toContain('already applied; revert it first');
    expect(BACKFILL).toContain('FUNCTION public.wallet_withdrawable_backfill_revert()');
    expect(BACKFILL).toContain("WHEN p.account_status IN ('suspended', 'banned') THEN 0");
    expect(BACKFILL).toContain('FUNCTION public.wallet_withdrawable_reconciliation()');
  });

  it('both rollbacks restore all 17 rewritten functions and drop the new columns', () => {
    for (const env of ['production', 'staging']) {
      const rb = read(`supabase/rollbacks/${env}/20261203120000_wallet_two_balances.down.sql`);
      expect((rb.match(/CREATE OR REPLACE FUNCTION/g) ?? []).length).toBe(17);
      expect(rb).toContain('DROP COLUMN IF EXISTS withdrawable_balance');
      expect(rb).toContain('DROP COLUMN IF EXISTS withdrawable_delta');
      expect(rb).not.toMatch(/GRANT EXECUTE ON FUNCTION public\.\w+\([^)]*\) TO anon;/);
      expect(fs.existsSync(path.join(ROOT, `supabase/rollbacks/${env}/20261203120100_wallet_withdrawable_backfill.down.sql`))).toBe(true);
    }
  });
});

describe('edge function contract', () => {
  it('no edge function credits a failed withdrawal as spendable-only money', () => {
    expect(WEBHOOKS).not.toContain("rpc('update_balance'");
    expect(ADMIN_WD).not.toContain("rpc('update_balance'");
    expect(WEBHOOKS).toContain("supabase.rpc('update_earned_balance'");
    expect((ADMIN_WD.match(/rpc\('update_earned_balance'/g) ?? []).length).toBe(2);
  });

  it('admin adjustments pass the withdrawable flag', () => {
    expect(ADMIN_WD).toContain('p_withdrawable: body.withdrawable === true');
  });

  it('deposits record the card fingerprint (purpose wallet_deposit)', () => {
    const start = WEBHOOKS.indexOf("paymentIntent.metadata?.purpose !== 'wallet_deposit'");
    const block = WEBHOOKS.slice(start, start + 6000);
    expect(block).toContain('stripe.paymentMethods.retrieve(pmId)');
    expect(block).toContain('card_fingerprint: cardFingerprint');
    expect(block).toContain('p_metadata: depositMetadata');
  });

  it('payment_intent.payment_failed records velocity before anything else', () => {
    const start = WEBHOOKS.indexOf("case 'payment_intent.payment_failed':");
    const block = WEBHOOKS.slice(start, WEBHOOKS.indexOf("case 'payment_intent.requires_action':"));
    expect(block).toContain("supabase.rpc('record_payment_failure'");
    expect(block).toContain('p_stripe_event_id: event.id');
    expect(block).toContain('p_is_fraud: isFraudDecline(');
    expect(block.indexOf('record_payment_failure')).toBeLessThan(block.indexOf('bounty_escrow_v3'));
  });

  it('charge.refunded settles a wallet card refund instead of debiting it again', () => {
    const start = WEBHOOKS.indexOf("case 'charge.refunded':");
    const block = WEBHOOKS.slice(start, start + 6000);
    const settle = block.indexOf("rpc('complete_wallet_card_refund'");
    expect(settle).toBeGreaterThan(-1);
    expect(settle).toBeLessThan(block.indexOf("rpc('apply_refund'"));
    expect(block.slice(settle, block.indexOf("rpc('apply_refund'"))).toContain('continue;');
  });

  it('refund.failed returns a failed card refund to the wallet', () => {
    const start = WEBHOOKS.indexOf("case 'refund.failed':");
    expect(WEBHOOKS.slice(start, start + 2500)).toContain("p_status: 'failed'");
  });

  it('refund to card: own deposit PaymentIntent, platform refund, one idempotency key per row', () => {
    const start = WALLET.indexOf("subPath === '/refund-to-card'");
    const block = WALLET.slice(start, WALLET.indexOf("subPath === '/transactions'"));
    expect(block.indexOf("rpc('begin_wallet_card_refund'")).toBeLessThan(block.indexOf('stripe.refunds.create('));
    expect(block).toContain('payment_intent: a.payment_intent_id');
    expect(block).toContain('idempotencyKey: `wallet_card_refund_${a.tx_id}`');
    // Never through Connect, never to another card.
    expect(block).not.toMatch(/stripeAccount|reverse_transfer|transfer_data|destination|payment_method:/);
    expect(block).toContain("kind: 'wallet_card_refund'");
  });

  it('connect checks cash-out against withdrawable, not balance', () => {
    expect(CONNECT).not.toContain('(p.balance ?? 0) - (p.balance_on_hold ?? 0)');
    expect((CONNECT.match(/const available = cashOutAvailable\(p\);/g) ?? []).length).toBe(3);
    expect(CONNECT).toContain('const availableBalance = cashOutAvailable(p);');
  });

  it('server payout events carry withdrawable_balance_after', () => {
    expect((WEBHOOKS.match(/withdrawableBalanceAfter: await readWithdrawableBalance\(/g) ?? []).length).toBe(2);
  });
});

describe('SQL, end to end on PGlite', () => {
  let pgliteDir: string | null = null;
  try {
    pgliteDir = process.env.PGLITE_DIR ?? path.dirname(require.resolve('@electric-sql/pglite/package.json'));
  } catch {
    pgliteDir = null;
  }
  const run = pgliteDir && fs.existsSync(pgliteDir) ? it : it.skip;

  run('scripts/verify-wallet-two-balances-pglite.mjs passes', () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/verify-wallet-two-balances-pglite.mjs')], {
      env: process.env,
      encoding: 'utf8',
      timeout: 280_000,
    });
    expect(out).toMatch(/\d+ passed, 0 failed/);
  }, 300_000);
});
