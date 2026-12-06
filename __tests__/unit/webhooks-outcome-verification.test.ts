/**
 * webhooks: an event is only acknowledged once its effect is recorded.
 *
 *   - v3 transfer.created can arrive before /bounty-payments/release has
 *     written the transfer id onto bounty_v3_funding. The 0-row update used to
 *     be acknowledged, so the bounty never left 'capturing'.
 *   - charge.refunded ignored a failed deposit lookup (read as "no deposit")
 *     and swallowed a failed insert of the insufficient-funds record, so the
 *     event was marked processed with nothing applied or recorded.
 *
 * Source-level, like webhooks-contract.test.ts: the handler takes live Stripe
 * and Supabase clients.
 */
import * as fs from 'fs';
import * as path from 'path';

const source = fs.readFileSync(
  path.join(__dirname, '../../supabase/functions/webhooks/index.ts'),
  'utf8'
);

function caseBlock(name: string): string {
  const start = source.indexOf(`case '${name}': {`);
  if (start === -1) throw new Error(`case ${name} not found`);
  const next = source.indexOf('\n      case ', start + 10);
  return source.slice(start, next);
}

describe('v3 transfer.created', () => {
  const block = caseBlock('transfer.created');
  const v3 = block.slice(block.indexOf("purpose === 'bounty_release_v3'"), block.indexOf('// Phase 2 transfers'));

  it('checks how many funding rows the release update actually moved', () => {
    expect(v3).toMatch(/\.eq\('state', 'capturing'\)\s*\.select\('bounty_id'\);/);
    expect(v3).toContain('if (!v3Released?.length) {');
  });

  it('asks Stripe to retry while the funding row has not recorded the transfer', () => {
    const gap = v3.slice(v3.indexOf('if (!v3Released?.length) {'));
    expect(gap).toContain('if (awaitingRecord) {');
    const retry = gap.slice(gap.indexOf('if (awaitingRecord) {'));
    expect(retry.indexOf('throw new Error(')).toBeGreaterThan(-1);
    expect(retry.indexOf('throw new Error(')).toBeLessThan(retry.indexOf('break;'));
  });

  it('still acknowledges a redelivery of an already released transfer', () => {
    expect(v3).toContain("v3Row?.state === 'released' && v3Row.stripe_transfer_id === transfer.id");
  });

  it('pages on a transfer that matches no funding row instead of confirming it', () => {
    expect(v3).toContain("logCritical('v3 transfer.created does not match its funding row");
  });
});

describe('charge.refunded (v1 wallet deposit)', () => {
  const block = caseBlock('charge.refunded');

  it('throws on a failed deposit lookup instead of treating it as "no deposit"', () => {
    const lookup = block.slice(block.indexOf(".from('wallet_transactions')"));
    expect(lookup.slice(0, 400)).toContain('.maybeSingle();');
    expect(block).toMatch(/if \(originalTxErr\) \{[\s\S]{0,300}throw originalTxErr;/);
  });

  it('does not acknowledge an unapplied refund that could not be recorded', () => {
    const record = block.slice(block.indexOf("description: `Stripe refund ${refund.id} failed due to insufficient funds`"));
    const handling = record.slice(0, record.indexOf('continue;'));
    expect(handling).toContain("code !== '23505'");
    expect(handling).toContain('throw insertErr;');
    expect(handling).toContain('throw insErr;');
  });
});
