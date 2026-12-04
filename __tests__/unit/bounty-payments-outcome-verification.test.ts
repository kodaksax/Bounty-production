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
