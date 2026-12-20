/**
 * Static contract tests for supabase/functions/webhooks/index.ts.
 *
 * The webhook handlers aren't structured as pure, exported functions (no
 * local-import support in the Supabase bundler applies here too, plus they
 * take live Supabase/Stripe clients), so — matching the existing convention
 * in withdrawal-validation.test.ts's "connect edge function contract" suite
 * — these are source-level regression guards, not behavioral tests.
 */
import * as fs from 'fs';
import * as path from 'path';

const webhooksSource = fs.readFileSync(
  path.join(__dirname, '../../supabase/functions/webhooks/index.ts'),
  'utf8'
);

function extractFunctionBody(source: string, functionName: string): string {
  const start = source.indexOf(`function ${functionName}(`);
  if (start === -1) throw new Error(`function ${functionName} not found`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(bodyStart, i + 1);
    }
  }
  throw new Error(`unterminated body for ${functionName}`);
}

describe("case 'payout.created'", () => {
  test('is handled, and its backfill never throws (payout.paid/failed/canceled remain the source of truth)', () => {
    const start = webhooksSource.indexOf("case 'payout.created':");
    expect(start).toBeGreaterThan(-1);
    const nextCase = webhooksSource.indexOf("case 'payout.paid':", start);
    expect(nextCase).toBeGreaterThan(start);
    const body = webhooksSource.slice(start, nextCase);
    expect(body).toContain('findCandidateWithdrawalTx');
    expect(body).toContain('catch (backfillError)');
    expect(body).not.toMatch(/throw\s+backfillError/);
  });
});

describe("case 'transfer.created'", () => {
  test('matches and updates only pending withdrawals while preserving existing metadata', () => {
    const start = webhooksSource.indexOf("case 'transfer.created':");
    expect(start).toBeGreaterThan(-1);
    const nextCase = webhooksSource.indexOf("case 'transfer.paid':", start);
    expect(nextCase).toBeGreaterThan(start);
    const body = webhooksSource.slice(start, nextCase);
    expect(body.match(/\.eq\('status', 'pending'\)/g)).toHaveLength(2);
    expect(body).toMatch(
      /metadata:\s*\{\s*\.\.\.\(candidate\.metadata\s*\?\?\s*\{\}\),\s*transfer_status:\s*'created'/
    );
  });
});

describe('handleUndeliveredPayout (payout.failed / payout.canceled)', () => {
  const body = extractFunctionBody(webhooksSource, 'handleUndeliveredPayout');

  test('does not reference payoutAmountDollars — that identifier only exists inside findCandidateWithdrawalTx and throws a ReferenceError here', () => {
    expect(body).not.toContain('payoutAmountDollars');
  });

  test('logs the payout amount by recomputing it from the Stripe Payout object in scope', () => {
    expect(body).toContain('payout.amount / 100');
  });

  test('still applies legacy-path refunds through one atomic RPC', () => {
    expect(body).toContain("rpc('fail_legacy_withdrawal'");
    expect(body).not.toContain("rpc('update_balance'");
  });

  test('connect-native payouts are marked failed without refunding profiles.balance', () => {
    expect(body).toContain('candidateMetadata.connect_native === true');
    expect(body).toContain("status: 'failed'");
    expect(body).toContain('connect-native row already advanced');
  });
});

describe("case 'payout.paid'", () => {
  test('still reconciles instant-payout fees when the completion action is a noop', () => {
    const start = webhooksSource.indexOf("case 'payout.paid':");
    expect(start).toBeGreaterThan(-1);
    const nextCase = webhooksSource.indexOf("case 'payout.updated':", start);
    expect(nextCase).toBeGreaterThan(start);
    const body = webhooksSource.slice(start, nextCase);
    expect(body).toContain('shouldReconcileInstantFee');
    expect(body).toContain('reconcileInstantPayoutFee');
  });

  describe("case 'payout.closed'", () => {
    test('handles terminal closures through the failed payout reconciliation path', () => {
      const start = webhooksSource.indexOf("case 'payout.closed':");
      expect(start).toBeGreaterThan(-1);
      const nextCase = webhooksSource.indexOf("case 'charge.dispute.created':", start);
      expect(nextCase).toBeGreaterThan(start);
      const body = webhooksSource.slice(start, nextCase);
      expect(body).toContain("handleUndeliveredPayout(supabase, stripe, payout, closedAccountId, 'failed', event.created)");
      expect(body).toContain("payout.closed is missing the connected account");
    });
  });
});

describe('webhook event finalization', () => {
  test('fails closed when the processed marker cannot be written', () => {
    const start = webhooksSource.indexOf('const { error: markError } = await supabase');
    const end = webhooksSource.indexOf('return jsonResponse({ received: true });', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = webhooksSource.slice(start, end);
    expect(block).toMatch(
      /if\s*\(\s*markError\s*\)\s*{[\s\S]*?logCritical\([\s\S]*?event handled but could not be marked processed[\s\S]*?throw new Error\([\s\S]*?could not be marked processed[\s\S]*?\)/
    );
  });
});

describe("case 'charge.refunded' (refunds are not embedded under apiVersion 2023-10-16)", () => {
  const start = webhooksSource.indexOf("case 'charge.refunded':");
  const end = webhooksSource.indexOf("case 'transfer.created':", start);
  const body = webhooksSource.slice(start, end);

  test('reads the refunds from Stripe instead of trusting the payload', () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(body).toContain('resolveChargeRefunds(');
    expect(body).toMatch(/stripe\.refunds\.list\(\{\s*charge:\s*chargeId/);
    // The read that silently produced [] for every production event.
    expect(body).not.toMatch(/charge\.refunds\?\.data\s*\?\?\s*\[\]/);
  });

  test('debits the v1 wallet only for live refunds, and routes v2 through the shared reflection', () => {
    expect(body).toContain('liveRefunds(chargeRefunds)');
    expect(body).toContain('reflectRefundIntoBountyPayment(supabase, paymentIntentId, chargeRefunds, charge.id)');
  });
});

describe("case 'refund.created' / 'refund.updated'", () => {
  test('advances a v2 payment once Stripe reports the refund succeeded', () => {
    const start = webhooksSource.indexOf("case 'refund.created':");
    const end = webhooksSource.indexOf("case 'refund.failed':", start);
    expect(start).toBeGreaterThan(-1);
    const body = webhooksSource.slice(start, end);
    expect(body).toMatch(/refundObj\.status === 'succeeded'/);
    expect(body).toContain('reflectRefundIntoBountyPayment(');
    expect(body).toMatch(/stripe\.refunds\.list\(\{\s*payment_intent:\s*refundPI/);
    // No wallet mutation here: charge.refunded owns apply_refund.
    expect(body).not.toMatch(/rpc\(\s*'apply_refund'/);
  });
});

describe('reflectRefundIntoBountyPayment', () => {
  const body = extractFunctionBody(webhooksSource, 'reflectRefundIntoBountyPayment');

  test('only ever advances captured / refund_pending rows, on read and on write', () => {
    expect(body.match(/\.in\('status', \['captured', 'refund_pending'\]\)/g)).toHaveLength(2);
    expect(body).toContain('bountyPaymentRefundUpdate(Number(row.amount), resolved)');
  });

  test('throws on DB errors so Stripe retries', () => {
    expect(body).toContain('throw readErr');
    expect(body).toContain('throw updErr');
  });
});

// FIN-05: a release is verified only by a confirmed, unreversed transfer.
describe('transfer.* release proof (FIN-05)', () => {
  function caseBody(name: string): string {
    const start = webhooksSource.indexOf(`case '${name}': {`);
    expect(start).toBeGreaterThan(-1);
    const next = webhooksSource.indexOf("\n      case '", start + 10);
    return webhooksSource.slice(start, next);
  }

  test('a partly reversed transfer counts as reversed', () => {
    const body = extractFunctionBody(webhooksSource, 'transferWasReversed');
    expect(body).toContain('transfer.reversed === true');
    expect(body).toContain('amount_reversed');
  });

  test('transfer.created never confirms a v2 or v3 release that Stripe shows reversed', () => {
    const body = caseBody('transfer.created');
    expect(body.match(/if \(transferWasReversed\(transfer\)\)/g)?.length).toBe(2);
    expect(body).not.toContain('transfer.reversed === true');
  });

  test('transfer.reversed and transfer.updated share the v3 reversal helper', () => {
    expect(caseBody('transfer.reversed')).toContain('await markV3ReleaseReversed(supabase, transfer)');
    expect(caseBody('transfer.updated')).toContain('await markV3ReleaseReversed(supabase, transfer)');
  });

  test('transfer.updated acts only on a reversal and never touches withdrawal transfers', () => {
    const body = caseBody('transfer.updated');
    expect(body).toContain('if (!transferWasReversed(transfer)) break;');
    expect(body).toContain("reconcilePhase2Transfer(supabase, transfer, 'reversed')");
    // handleTransferSetback refunds balances; it must run once, from transfer.reversed.
    expect(body).not.toMatch(/handleTransferSetback\(/);
  });
});
