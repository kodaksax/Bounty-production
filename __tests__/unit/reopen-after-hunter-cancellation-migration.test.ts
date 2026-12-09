import { readFileSync } from 'fs';
import { join } from 'path';

// #1112: a poster can answer a hunter's cancellation by reopening the bounty
// for other hunters, escrow kept. Behaviour is proven on PGlite against the
// real lifecycle guard, escrow-hold rule and hire RPC
// (scripts/verify-reopen-after-hunter-cancellation-pglite.mjs, 31 checks).
// This pins the contract.
const root = join(__dirname, '../..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

const sql = read('supabase/migrations/20261209120000_reopen_bounty_after_hunter_cancellation.sql');
const down = read('supabase/rollbacks/production/20261209120000_reopen_bounty_after_hunter_cancellation.down.sql');
const fn = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.reopen_bounty_after_hunter_cancellation('));

describe('reopen after hunter cancellation migration (#1112)', () => {
  it('does not loosen the lifecycle guard', () => {
    expect(sql).not.toContain('fn_bounties_guard_lifecycle()');
  });

  it('is SECURITY DEFINER with a fixed search_path, callable by signed-in users only', () => {
    expect(fn).toContain('SECURITY DEFINER');
    expect(fn).toContain("SET search_path TO 'public', 'pg_temp'");
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.reopen_bounty_after_hunter_cancellation(UUID, TEXT) FROM PUBLIC, anon;');
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.reopen_bounty_after_hunter_cancellation\(UUID, TEXT\)\s+TO authenticated, service_role;/);
  });

  it('locks the bounty, then checks who is asking and what was asked', () => {
    expect(fn).toMatch(/FROM public\.bounties WHERE id = v_bounty_id FOR UPDATE/);
    expect(fn).toContain('v_caller IS DISTINCT FROM COALESCE(v_bounty.poster_id, v_bounty.user_id)');
    expect(fn).toContain("v_cancel.status IS DISTINCT FROM 'pending'");
    expect(fn).toContain("v_cancel.requester_type IS DISTINCT FROM 'hunter'");
    expect(fn).toContain('v_cancel.requester_id IS DISTINCT FROM v_bounty.accepted_by');
  });

  it('only reopens a v1 wallet escrow that is still held, with nothing else in flight', () => {
    for (const refusal of [
      'reopen_blocked_by_open_dispute',
      'reopen_blocked_refund_in_progress',
      'reopen_blocked_work_submitted',
      'reopen_not_supported_for_card_payment',
      'reopen_requires_held_escrow',
    ]) {
      expect(fn).toContain(refusal);
    }
    expect(fn).toContain("v_hold IS DISTINCT FROM 'wallet_escrow_held'");
    expect(fn).toContain('COALESCE(v_bounty.payment_architecture_version, 1) <> 1');
  });

  it('moves no money', () => {
    expect(fn).not.toMatch(/wallet_transactions\s+(SET|\()/i);
    expect(fn).not.toMatch(/INSERT INTO public\.wallet_transactions/i);
    expect(fn).toContain('refund_amount    = 0');
  });

  it("closes the hunter's application as a non-poster outcome", () => {
    expect(sql).toContain("'system_hunter_cancelled'");
    expect(fn).toContain("rejection_source = 'system_hunter_cancelled'");
    expect(sql).toContain("WHEN br.rejection_source = 'system_hunter_cancelled'             THEN 'hunter_cancelled'");
  });

  it('never lets the ledger row or the notice undo the reopen', () => {
    expect(fn).toMatch(/EXCEPTION WHEN OTHERS THEN\s+RAISE WARNING/);
  });

  it('the rollback drops the function and restores the CHECK without the new value', () => {
    expect(down).toContain('DROP FUNCTION IF EXISTS public.reopen_bounty_after_hunter_cancellation(UUID, TEXT);');
    const check = down.slice(down.indexOf('ADD CONSTRAINT bounty_requests_rejection_source_check'));
    expect(check).not.toContain('system_hunter_cancelled');
  });
});
