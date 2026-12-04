/**
 * bounty-payments: ambiguous or refused Stripe calls are resolved from what
 * Stripe actually holds, never inferred from the error.
 *
 * The handler takes live Stripe and Supabase clients, so — following
 * bounty-payments-edge-function-contract.test.ts and financial-invariants —
 * the enforcement points are asserted at source level.
 */
import * as fs from 'fs';
import * as path from 'path';

const source = fs.readFileSync(
  path.join(__dirname, '../../supabase/functions/bounty-payments/index.ts'),
  'utf8'
);

function between(text: string, start: string, end: string): string {
  const s = text.indexOf(start);
  if (s === -1) throw new Error(`${start} not found`);
  const e = text.indexOf(end, s + start.length);
  if (e === -1) throw new Error(`${end} not found`);
  return text.slice(s, e);
}

const cancelRoute = between(
  source,
  "if (req.method === 'POST' && subPath === '/cancel')",
  "return reply({ error: 'Not found'"
);

describe('/bounty-payments/cancel resolves a refused or unconfirmed cancel', () => {
  const afterCancel = cancelRoute.slice(cancelRoute.indexOf('stripe.paymentIntents.cancel('));

  it('reads the intent back instead of assuming it was canceled', () => {
    expect(afterCancel).toContain('stripe.paymentIntents.retrieve(bp.stripe_payment_intent_id)');
    // The old shape: any unexpected_state fell through to the canceled write.
    expect(cancelRoute).not.toContain(
      "if (cancelErr?.code !== 'payment_intent_unexpected_state') {"
    );
  });

  it("refunds an intent that already succeeded instead of writing 'canceled'", () => {
    const succeeded = afterCancel.indexOf("liveStatus === 'succeeded'");
    expect(succeeded).toBeGreaterThan(-1);
    const branch = afterCancel.slice(succeeded, afterCancel.indexOf('} else if', succeeded));
    expect(branch).toContain("status: 'captured'");
    expect(branch).toContain("bp.status = 'captured'");
    expect(branch).toContain('capturedBeforeCancel = true');
    // The refund branch runs after, in the same request.
    expect(cancelRoute.indexOf("bp.status = 'captured'")).toBeLessThan(
      cancelRoute.indexOf("if (bp.status === 'captured' || bp.status === 'refund_pending')")
    );
  });

  it("writes 'canceled' only when no capture was found", () => {
    const write = cancelRoute.indexOf(".update({ status: 'canceled'");
    const guard = cancelRoute.lastIndexOf('!capturedBeforeCancel', write);
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(write);
  });

  it('keeps the refund claim and says "unconfirmed" when the outcome is unknown', () => {
    const at = cancelRoute.indexOf("code: 'cancel_unconfirmed'");
    expect(at).toBeGreaterThan(-1);
    const branchStart = cancelRoute.lastIndexOf('// Outcome unknown', at);
    const branch = cancelRoute.slice(branchStart, at + 80);
    expect(branch).not.toContain('releaseOwnerRefundClaim');
    expect(branch).toContain('retryable: false');
  });

  it('releases the claim only when Stripe definitively changed nothing', () => {
    const at = cancelRoute.indexOf("code: 'payment_processing'");
    expect(at).toBeGreaterThan(-1);
    const branch = cancelRoute.slice(cancelRoute.lastIndexOf('if (notCancelable && liveStatus)', at), at);
    expect(branch).toContain('releaseOwnerRefundClaim(supabaseAdmin, bountyId, userId)');
  });
});

const createRoute = between(
  source,
  "if (req.method === 'POST' && subPath === '/create')",
  '// POST /bounty-payments/release'
);
const releaseRoute = between(
  source,
  "if (req.method === 'POST' && subPath === '/release')",
  '// POST /bounty-payments/cancel'
);
const v3Release = releaseRoute.slice(0, releaseRoute.indexOf("from('bounty_payments').select('*')"));

/** The argument text of every `<call>(` up to its idempotency key. */
function keyedCalls(text: string, call: string): string[] {
  const out: string[] = [];
  let at = text.indexOf(call);
  while (at !== -1) {
    const key = text.indexOf('idempotencyKey', at);
    out.push(text.slice(at, key === -1 ? at + 1500 : key + 120));
    at = text.indexOf(call, at + call.length);
  }
  return out;
}

describe('keyed Stripe calls carry no per-request values', () => {
  // Stripe replays a reused key only when the parameters match exactly; a
  // fresh request id in metadata made every retry an idempotency error.
  it.each([
    ['stripe.paymentIntents.create('],
    ['stripe.transfers.create('],
    ['stripe.customers.create('],
  ])('%s', call => {
    const calls = keyedCalls(source, call);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c).toContain('idempotencyKey');
      expect(c).not.toMatch(/request_id|requestId|Date\.now|randomUUID/);
    }
  });

  it('still logs the request id next to the Stripe object', () => {
    expect(createRoute).toMatch(
      /console\.log\('\[bounty-payments\] v3 authorization requested', \{\s*bountyId,\s*requestId,/
    );
    expect(createRoute).toMatch(
      /console\.log\('\[bounty-payments\] payment intent requested', \{\s*bountyId,\s*requestId,/
    );
  });
});

describe('an idempotency conflict is "verify", never "retry"', () => {
  it('maps StripeIdempotencyError to 409 idempotency_conflict in the outer handler', () => {
    const outer = source.slice(source.lastIndexOf('} catch (err: any) {'));
    const branch = outer.slice(outer.indexOf("err?.type === 'StripeIdempotencyError'"));
    expect(branch).toContain("code: 'idempotency_conflict'");
    expect(branch).toContain('retryable: false');
    expect(branch.indexOf('409')).toBeLessThan(branch.indexOf('Payment service temporarily unavailable'));
  });

  it('maps it to 409 on the v2 transfer and the v3 capture/transfer', () => {
    const v2 = releaseRoute.slice(releaseRoute.indexOf('} catch (transferErr: any) {'));
    expect(v2.slice(0, 1500)).toMatch(
      /StripeIdempotencyError'\) \{[\s\S]{0,500}code: 'idempotency_conflict'[\s\S]{0,80}409/
    );
    expect(v3Release).toContain("capErr?.type === 'StripeIdempotencyError' ? 409 : 503");
    expect(v3Release).toContain("trErr?.type === 'StripeIdempotencyError' ? 409 : 502");
  });
});

describe('v3 release never captures twice', () => {
  it('reads the intent instead of capturing when a charge is already recorded', () => {
    const guard = v3Release.indexOf('if (v3Funding.stripe_charge_id) {');
    const capture = v3Release.indexOf('stripe.paymentIntents.capture(');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(capture);
    expect(v3Release.slice(guard, capture)).toContain('stripe.paymentIntents.retrieve(');
  });

  it('continues to the transfer when unexpected_state hides an earlier capture', () => {
    const refused = v3Release.slice(
      v3Release.indexOf("capErr?.code === 'payment_intent_unexpected_state'")
    );
    const succeeded = refused.indexOf("livePi?.status === 'succeeded'");
    expect(succeeded).toBeGreaterThan(-1);
    expect(refused.slice(succeeded, succeeded + 120)).toContain('v3Captured = livePi');
    // Expiry (and with it re-authorization) only for an intent that really
    // cannot be charged any more.
    expect(refused).toContain("['canceled', 'requires_payment_method'].includes(livePi.status)");
  });

  it('does not report success when the transfer could not be recorded', () => {
    const at = v3Release.indexOf('if (v3FundingUpdateError) {');
    expect(at).toBeGreaterThan(-1);
    const branch = v3Release.slice(at, v3Release.indexOf('503', at) + 3);
    expect(branch).toContain("code: 'record_update_failed'");
    expect(branch).toContain('return reply(');
  });

  it("treats the ledger row's unique conflict on a retry as already recorded", () => {
    expect(v3Release).toContain("(v3RelLedgerErr as { code?: string }).code === '23505'");
  });
});

describe('v3 notices', () => {
  it('only tells the poster their card was not charged when the capture was refused', () => {
    const fail = v3Release.slice(v3Release.indexOf('const failCapture = async ('));
    const body = fail.slice(0, fail.indexOf('// 1. Capture'));
    const cardText = body.indexOf('We could not charge your card');
    expect(cardText).toBeGreaterThan(body.indexOf("if (outcome === 'card') {"));
    expect(body.indexOf('} else {')).toBeGreaterThan(cardText);
    for (const call of v3Release.match(/failCapture\([\s\S]*?\);/g) ?? []) {
      if (call.includes("'capture_uncertain'")) {
        expect(call).toContain("'unconfirmed'");
      }
      if (call.includes("'transfer_failed_after_capture'")) {
        expect(call).toMatch(/'transfer' : 'unconfirmed'/);
      }
    }
  });

  it('writes only notification types the latest notifications_type_check allows', () => {
    const dir = path.join(__dirname, '../../supabase/migrations');
    const latest = fs
      .readdirSync(dir)
      .filter(f => f.endsWith('.sql'))
      .sort()
      .map(f => fs.readFileSync(path.join(dir, f), 'utf8'))
      .filter(sql => sql.includes('ADD CONSTRAINT notifications_type_check'))
      .pop() as string;
    const list = latest.slice(latest.indexOf('ADD CONSTRAINT notifications_type_check'));
    const allowed = new Set(
      Array.from(list.slice(0, list.indexOf(']::text[]')).matchAll(/'([a-z_]+)'/g), m => m[1])
    );
    const fallbackBlock = source.slice(source.indexOf('const NOTIFICATION_ROW_TYPE_FALLBACK'));
    const fallback: Record<string, string> = Object.fromEntries(
      Array.from(fallbackBlock.slice(0, fallbackBlock.indexOf('};')).matchAll(/(\w+): '(\w+)'/g), m => [
        m[1],
        m[2],
      ])
    );
    const used = Array.from(source.matchAll(/notifyV3\(\s*[\w.]+,\s*'([a-z_]+)'/g), m => m[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const type of used) {
      expect([type, allowed.has(fallback[type] ?? type)]).toEqual([type, true]);
    }
    expect(source).toContain('type: rowType,');
    expect(source).toContain('const { error: inAppErr }');
    expect(source).toContain('const { error: outboxErr }');
  });
});

describe('Stripe customers are created once per person', () => {
  const paymentsSource = fs.readFileSync(
    path.join(__dirname, '../../supabase/functions/payments/index.ts'),
    'utf8'
  );
  const expectedKey = "idempotencyKey: `stripe_customer_${userId}_${replacedCustomerId ?? 'none'}`";
  it.each([
    ['bounty-payments', source],
    ['payments', paymentsSource],
  ])('%s keys customers.create on the user and the customer it replaces', (_name, text) => {
    const [call] = keyedCalls(text, 'stripe.customers.create(');
    expect(call).toContain(expectedKey);
    // Same parameters in both functions, or one would break the other's key.
    expect(call).toMatch(/email: resolvedEmail,\s*metadata: \{ user_id: userId \},/);
  });
});
