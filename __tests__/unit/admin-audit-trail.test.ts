/**
 * SEC-03 + FIN-02 (Admin Operations Audit 2026-12-01):
 *   20261207220000_admin_log_select_grants.sql
 *   20261207220100_admin_adjustment_actor_and_bounty.sql
 *   20261207220200_admin_action_log_notes.sql
 * plus admin-withdrawals (bountyId pass-through) and the audit-log service.
 *
 * The SQL runs end to end in scripts/verify-admin-audit-trail-pglite.js; the
 * last test runs it when @electric-sql/pglite is installed (or PGLITE_DIR is
 * set). The rest pins the contracts.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const mockRpc = jest.fn();
jest.mock('../../lib/supabase', () => ({
  supabase: { rpc: (...args: unknown[]) => mockRpc(...args), from: jest.fn() },
}));

import { auditLogService } from '../../lib/services/audit-log-service';
import { mapFinancialSummary } from '../../lib/admin/commandCenterClient';

const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const GRANTS = read('supabase/migrations/20261207220000_admin_log_select_grants.sql');
const ADJ = read('supabase/migrations/20261207220100_admin_adjustment_actor_and_bounty.sql');
const NOTES = read('supabase/migrations/20261207220200_admin_action_log_notes.sql');
const WITHDRAWALS = read('supabase/functions/admin-withdrawals/index.ts');

describe('SEC-03: admin logs readable by admins only', () => {
  it('grants SELECT to authenticated and nothing to anon', () => {
    expect(GRANTS).toContain('REVOKE ALL ON public.admin_action_log FROM anon, authenticated;');
    expect(GRANTS).toContain('REVOKE ALL ON public.payout_audit_log FROM anon, authenticated;');
    expect(GRANTS).toContain('GRANT SELECT ON public.admin_action_log TO authenticated;');
    expect(GRANTS).toContain('GRANT SELECT ON public.payout_audit_log TO authenticated;');
    expect(GRANTS).not.toMatch(/GRANT [^;]*TO anon/);
  });

  it('refuses to grant unless RLS and the is_admin() policies are in place', () => {
    expect(GRANTS).toContain('relrowsecurity');
    expect(GRANTS).toContain("policyname = 'admin_action_log_select_admin' AND qual ILIKE '%is_admin()%'");
  });
});

describe('FIN-02: adjustment actor must be a live admin; bounty link', () => {
  it('checks p_admin_id against auth.users before anything is written', () => {
    const check = ADJ.indexOf("RAISE EXCEPTION 'p_admin_id is not an admin' USING ERRCODE = '42501'");
    const firstInsert = ADJ.indexOf('INSERT INTO public.wallet_transactions');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(firstInsert);
    expect(ADJ).toContain("COALESCE(u.raw_app_meta_data ->> 'role', '') = 'admin'");
    expect(ADJ).toContain('u.deleted_at IS NULL');
    expect(ADJ).toContain('(u.banned_until IS NULL OR u.banned_until <= now())');
  });

  it('drops the 7-argument version and keeps the 8-argument one service-role only', () => {
    expect(ADJ).toContain(
      'DROP FUNCTION IF EXISTS public.admin_apply_balance_adjustment(uuid, uuid, numeric, text, text, uuid, boolean);'
    );
    const sig = 'public.admin_apply_balance_adjustment(uuid, uuid, numeric, text, text, uuid, boolean, uuid)';
    expect(ADJ).toContain(`REVOKE EXECUTE ON FUNCTION ${sig} FROM anon, authenticated;`);
    expect(ADJ).toContain(`GRANT EXECUTE ON FUNCTION ${sig} TO service_role;`);
  });

  it('stores the bounty on the ledger and audit rows, and replays stay replays', () => {
    expect(ADJ).toContain('p_bounty_id              uuid    DEFAULT NULL');
    expect(ADJ).toContain('(user_id, bounty_id, type, amount, status, description, idempotency_key, metadata)');
    expect(ADJ).toContain("p_related_transaction_id, p_bounty_id,\n    p_amount, v_reason, 'success',");
    expect(ADJ).toContain('RETURN QUERY SELECT v_existing.id, v_balance, true;');
    expect(ADJ).toContain('OR v_existing.bounty_id IS DISTINCT FROM p_bounty_id THEN');
  });

  it('keeps admin_bounty_detail gated by admin_assert_role() and adds the adjustment list', () => {
    const detail = ADJ.slice(ADJ.indexOf('CREATE OR REPLACE FUNCTION public.admin_bounty_detail'));
    expect(detail.indexOf('PERFORM public.admin_assert_role();')).toBeGreaterThan(0);
    expect(detail.indexOf('PERFORM public.admin_assert_role();')).toBeLessThan(detail.indexOf('SELECT jsonb_build_object('));
    expect(detail).toContain("'adjustments', COALESCE((");
  });

  it('admin-withdrawals passes bountyId as p_bounty_id', () => {
    expect(WITHDRAWALS).toContain('p_bounty_id: bountyId,');
    expect(WITHDRAWALS).toContain("bountyId must be a bounty id (UUID)");
  });

  it('maps adjustments into the bounty money block', () => {
    const f = mapFinancialSummary({
      bounty_id: 'b1',
      poster_id: 'p1',
      hunter_id: 'h1',
      release_amount: '503.50',
      adjustment_count: 2,
      adjustment_amount: '26.50',
      adjustments: [
        { transaction_id: 't1', user_id: 'h1', username: 'helper', amount: '-503.50', reason: 'clawback' },
        { transaction_id: 't2', user_id: 'p1', amount: 530, reason: 'return' },
      ],
    })!;
    expect(f.releaseAmount).toBe(503.5);
    expect(f.adjustmentCount).toBe(2);
    expect(f.adjustmentAmount).toBe(26.5);
    expect(f.adjustments.map((a) => a.amount)).toEqual([-503.5, 530]);
    expect(f.hunterId).toBe('h1');
    expect(mapFinancialSummary({ bounty_id: 'b2' })!.adjustments).toEqual([]);
  });
});

describe('Correction notes', () => {
  it('admin_add_action_log_note is admin-gated, append-only and takes no actor parameter', () => {
    const fn = NOTES.slice(NOTES.indexOf('CREATE OR REPLACE FUNCTION public.admin_add_action_log_note'));
    expect(fn.indexOf('PERFORM public.admin_assert_role();')).toBeGreaterThan(0);
    expect(fn).toContain("SET search_path TO 'public', 'pg_temp'");
    expect(fn).toContain('auth.uid(), \'correction_note\'');
    expect(fn).not.toMatch(/UPDATE public\.admin_action_log/);
    expect(NOTES).toContain('REVOKE EXECUTE ON FUNCTION public.admin_add_action_log_note(uuid, text) FROM anon;');
    expect(NOTES).toContain("CHECK ((action_type = 'correction_note') = (corrects_action_id IS NOT NULL))");
  });

  it('writes no notes itself', () => {
    expect(NOTES).not.toMatch(/INSERT INTO public\.admin_action_log[\s\S]*VALUES[\s\S]*'7fe2d00b/);
    expect(NOTES).not.toMatch(/^\s*SELECT public\.admin_add_action_log_note/m);
  });

  it('the service calls the RPC and reports a refusal without a raw error', async () => {
    mockRpc.mockResolvedValueOnce({ data: 'note-1', error: null });
    await expect(auditLogService.addCorrectionNote('entry-1', '  who ran it  ')).resolves.toEqual({
      success: true,
      noteId: 'note-1',
    });
    expect(mockRpc).toHaveBeenCalledWith('admin_add_action_log_note', { p_action_id: 'entry-1', p_note: 'who ran it' });

    mockRpc.mockResolvedValueOnce({ data: null, error: { code: '42501', message: 'admin role required' } });
    await expect(auditLogService.addCorrectionNote('entry-1', 'x')).resolves.toEqual({
      success: false,
      error: 'Only admins can add notes.',
    });
    await expect(auditLogService.addCorrectionNote('entry-1', '   ')).resolves.toMatchObject({ success: false });
  });
});

describe('PGlite end-to-end', () => {
  let pgliteDir: string | null = null;
  try {
    pgliteDir = process.env.PGLITE_DIR ?? path.dirname(require.resolve('@electric-sql/pglite/package.json'));
  } catch {
    pgliteDir = null;
  }
  const run = pgliteDir && fs.existsSync(pgliteDir) ? it : it.skip;

  run('scripts/verify-admin-audit-trail-pglite.js passes', () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/verify-admin-audit-trail-pglite.js')], {
      env: process.env,
      encoding: 'utf8',
      timeout: 280_000,
    });
    expect(out).toMatch(/All checks passed/);
  }, 300_000);
});
