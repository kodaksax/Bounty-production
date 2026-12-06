/**
 * /wallet/release and /wallet/refund: one settlement per bounty, and a lost
 * apply_*_tx response is verified rather than undone.
 *
 * Two defects this locks down:
 *   - check-then-insert race: two concurrent releases could both pass the
 *     "existing settlement" read and both credit. Migration
 *     20261204150000_wallet_one_settlement_per_bounty makes the rule binding;
 *     the function reads its 23505 as "another request holds the settlement".
 *   - an apply_*_tx error whose response was lost after the RPC committed used
 *     to delete the (by then completed) ledger row and invite a retry that
 *     credited again.
 *
 * rpcOutcomeUnknown is exercised directly. The handler itself takes live
 * Supabase clients, so — as in financial-invariants.test.ts — the enforcement
 * points are asserted at source level. scripts/verify-wallet-one-settlement-pglite.mjs
 * proves the index rejects the duplicate shapes on a real Postgres.
 */
import * as fs from 'fs';
import * as path from 'path';

import { rpcOutcomeUnknown } from '../../supabase/functions/_shared/db-outcome';

const read = (p: string) => fs.readFileSync(path.join(__dirname, '../../', p), 'utf8');
const walletSource = read('supabase/functions/wallet/index.ts');
const migration = read('supabase/migrations/20261204150000_wallet_one_settlement_per_bounty.sql');

function between(source: string, start: string, end: string): string {
  const s = source.indexOf(start);
  if (s === -1) throw new Error(`${start} not found`);
  const e = source.indexOf(end, s + start.length);
  if (e === -1) throw new Error(`${end} not found`);
  return source.slice(s, e);
}

const refundRoute = between(walletSource, "subPath === '/refund'", "subPath === '/release'");
const releaseRoute = between(walletSource, "subPath === '/release'", "return jsonResponse(errorPayload('Not found'");

describe('rpcOutcomeUnknown', () => {
  it.each([
    [{ message: 'TypeError: fetch failed', code: '' }],
    [{ message: '<html>504 Gateway Time-out</html>' }],
    [{ message: 'upstream connect error', code: undefined }],
    [{ code: 'ECONNRESET' }],
  ])('treats a transport failure as unknown: %j', err => {
    expect(rpcOutcomeUnknown(err)).toBe(true);
  });

  it.each([['23505'], ['23514'], ['P0001'], ['P0002'], ['57014'], ['40001'], ['PGRST202'], ['PGRST116']])(
    'treats a database answer (%s) as a definite non-commit',
    code => {
      expect(rpcOutcomeUnknown({ code, message: 'x' })).toBe(false);
    }
  );
});

describe.each([
  ['release', releaseRoute, 'apply_release_tx', 'releaseRpcErr', 'release_unconfirmed', 'releaseTxErr'],
  ['refund', refundRoute, 'apply_refund_tx', 'refundRpcErr', 'refund_unconfirmed', 'refundTxErr'],
])('/wallet/%s settlement', (_name, route, rpc, errVar, unconfirmedCode, insertErrVar) => {
  const afterRpc = route.slice(route.indexOf(`'${rpc}',\n`));

  it('verifies a lost response by calling the idempotent RPC once more', () => {
    const verify = afterRpc.indexOf(`if (${errVar} && rpcOutcomeUnknown(${errVar}))`);
    expect(verify).toBeGreaterThan(-1);
    const retry = afterRpc.indexOf(`await supabase.rpc(\n            '${rpc}'`, verify);
    expect(retry).toBeGreaterThan(verify);
  });

  it('never deletes the ledger row when the outcome is still unknown', () => {
    const failure = afterRpc.slice(afterRpc.indexOf(`if (${errVar}) {`));
    const unknownBranch = failure.slice(0, failure.indexOf('.delete()'));
    expect(unknownBranch).toContain(`if (rpcOutcomeUnknown(${errVar}))`);
    expect(unknownBranch).toContain(`'${unconfirmedCode}'`);
    // The unknown branch returns before the delete is reached.
    expect(unknownBranch.indexOf('return jsonResponse(')).toBeGreaterThan(
      unknownBranch.indexOf(`if (rpcOutcomeUnknown(${errVar}))`)
    );
  });

  it('only ever deletes a row that is still pending', () => {
    const deleteAt = afterRpc.indexOf('.delete()');
    expect(deleteAt).toBeGreaterThan(-1);
    const deleteCall = afterRpc.slice(deleteAt, afterRpc.indexOf(';', deleteAt));
    expect(deleteCall).toContain(".eq('status', 'pending')");
  });

  it('reads a unique-index conflict on insert as a concurrent settlement', () => {
    const insertFailure = route.slice(route.indexOf(`if (${insertErrVar}) {`));
    const conflict = insertFailure.slice(0, insertFailure.indexOf('return jsonResponse(errorPayload('));
    expect(conflict).toContain("code === '23505'");
    expect(conflict).toContain('readConflictingSettlement(supabase, bountyId)');
  });
});

describe('migration 20261204150000 matches the function and fails loudly', () => {
  it('indexes exactly the rows the wallet pre-check treats as a settlement', () => {
    expect(migration).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_tx_one_settlement_per_bounty\s+ON public\.wallet_transactions \(bounty_id\)\s+WHERE bounty_id IS NOT NULL\s+AND type IN \('release', 'refund'\)\s+AND status IN \('pending', 'completed'\);/
    );
    expect(releaseRoute).toContain(".in('type', ['release', 'refund'])");
    expect(releaseRoute).toContain(".in('status', ['completed', 'pending'])");
  });

  it('refuses to build over existing duplicates instead of editing financial rows', () => {
    expect(migration).toContain('LOCK TABLE public.wallet_transactions IN SHARE MODE');
    expect(migration).toContain('RAISE EXCEPTION');
    expect(migration).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(migration).not.toMatch(/\bUPDATE\s+public\.wallet_transactions\b/i);
  });
});
