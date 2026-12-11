/**
 * Contract for the Support inbox and recorded-decision migrations
 * (20261211150000..150700): COM-03, COM-04, SEC-07, OBS-08.
 *
 * Source-level checks that hold whatever database the file is applied to:
 *  - every admin_* RPC defined here calls admin_assert_role() before anything
 *    else, pins search_path, and is revoked from anon;
 *  - the cancellation approval is #1120's body plus one admin_action_log
 *    INSERT and nothing else (logging must not change what it does with money);
 *  - the threshold and trust-review bodies only gain a read of the old row and
 *    a log INSERT;
 *  - the console no longer writes reports / blocked_users / admin_warnings
 *    decisions directly.
 */
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const MIG = 'supabase/migrations/';
const FILES = [
  '20261211150200_admin_support_inbox.sql',
  '20261211150300_admin_decide_report.sql',
  '20261211150400_admin_remove_block.sql',
  '20261211150500_admin_warnings_append_only.sql',
  '20261211150700_admin_decisions_logged.sql',
];

/** CREATE OR REPLACE FUNCTION public.<name>(...) ... AS $tag$ body $tag$ */
function functions(sql: string): { name: string; header: string; body: string }[] {
  const out: { name: string; header: string; body: string }[] = [];
  const re = /CREATE OR REPLACE FUNCTION public\.(\w+)\(([\s\S]*?)\bAS (\$\w*\$)([\s\S]*?)\3/g;
  for (const m of sql.matchAll(re)) out.push({ name: m[1], header: m[2], body: m[4] });
  return out;
}

describe('admin RPCs in the new migrations', () => {
  const all = FILES.flatMap((f) => functions(read(MIG + f)).map((fn) => ({ ...fn, file: f, sql: read(MIG + f) })));
  const rpcs = all.filter((f) => f.name.startsWith('admin_'));

  it('finds the RPCs', () => {
    expect(rpcs.map((r) => r.name).sort()).toEqual(
      [
        'admin_add_support_case_note',
        'admin_approve_bounty_cancellation',
        'admin_assign_support_case',
        'admin_decide_report',
        'admin_remove_block',
        'admin_reply_support_case',
        'admin_resolve_support_case',
        'admin_revoke_warning',
        'admin_support_case_notes',
        'admin_support_cases',
        'admin_support_feedback',
        'admin_update_moderation_threshold',
        'admin_update_trust_review_item',
      ].sort()
    );
  });

  it.each(rpcs.map((r) => [r.name, r] as const))('%s: gate first, SECURITY DEFINER, search_path pinned', (_n, r) => {
    const begin = r.body.indexOf('BEGIN');
    const firstStatement = r.body.slice(begin + 'BEGIN'.length).trim().split('\n')[0];
    expect(firstStatement).toBe('PERFORM public.admin_assert_role();');
    expect(r.header).toMatch(/SECURITY DEFINER/);
    expect(r.header).toMatch(/SET search_path TO 'public', 'pg_temp'/);
  });

  it.each(rpcs.filter((r) => r.file !== '20261211150700_admin_decisions_logged.sql').map((r) => [r.name, r] as const))(
    '%s: no anon EXECUTE',
    (name, r) => {
      expect(r.sql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}\\([^)]*\\) FROM PUBLIC, anon;`));
    }
  );
});

describe('decision logging changes nothing else (150700)', () => {
  const logged = functions(read(MIG + '20261211150700_admin_decisions_logged.sql'));
  const before = functions(read('supabase/rollbacks/staging/20261211150700_admin_decisions_logged.down.sql'));
  const byName = (list: typeof logged, n: string) => list.find((f) => f.name === n)!;

  it('the down file holds #1120\'s cancellation body exactly', () => {
    const v1120 = functions(read(MIG + '20261211120000_bounty_event_real_actor.sql')).find(
      (f) => f.name === 'admin_approve_bounty_cancellation'
    )!;
    expect(byName(before, 'admin_approve_bounty_cancellation').body.trim()).toBe(v1120.body.trim());
  });

  it('cancellation approval = the old body + one admin_action_log INSERT before RETURN QUERY', () => {
    const now = byName(logged, 'admin_approve_bounty_cancellation').body;
    const old = byName(before, 'admin_approve_bounty_cancellation').body;
    const start = now.indexOf('  -- OBS-08 / SEC-07: who approved');
    const end = now.indexOf("  RETURN QUERY SELECT 'cancelled'::TEXT");
    expect(start).toBeGreaterThan(0);
    const added = now.slice(start, end);
    expect(now.slice(0, start) + now.slice(end)).toBe(old);
    // The added block writes the log and nothing else.
    expect(added.match(/INSERT INTO public\.\w+/g)).toEqual(['INSERT INTO public.admin_action_log']);
    expect(added).not.toMatch(/\bUPDATE\b|\bDELETE\b|wallet_|PERFORM/);
  });

  it.each(['admin_update_moderation_threshold', 'admin_update_trust_review_item'])(
    '%s only gains a read of the old row and a log INSERT',
    (name) => {
      const now = byName(logged, name).body;
      const old = byName(before, name).body;
      const writes = (s: string) => s.match(/\b(INSERT INTO|UPDATE|DELETE FROM) public\.\w+/g) ?? [];
      expect(writes(now)).toEqual([...writes(old), 'INSERT INTO public.admin_action_log']);
      // Every line of the old body is still there, in order.
      const lines = old.split('\n').filter((l) => l.trim());
      let at = 0;
      for (const l of lines) {
        const i = now.indexOf(l, at);
        expect(i).toBeGreaterThanOrEqual(0);
        at = i + l.length;
      }
    }
  );
});

describe('the console uses the RPCs, not direct writes', () => {
  it('reports are decided through admin_decide_report', () => {
    const svc = read('lib/services/report-service.ts');
    expect(svc).toMatch(/rpc\('admin_decide_report'/);
    expect(svc).not.toMatch(/from\('reports'\)\s*\.update/);
  });

  it('blocks are removed through admin_remove_block', () => {
    const screen = read('app/admin/blocked-users.tsx');
    expect(screen).not.toMatch(/\.delete\(/);
    expect(read('lib/admin/adminDataClient.ts')).toMatch(/rpc\('admin_remove_block'/);
  });

  it('warnings are never updated or deleted from the app', () => {
    for (const rel of ['lib/admin/adminDataClient.ts', 'lib/services/audit-log-service.ts', 'components/admin/user-overview/TrustTab.tsx']) {
      const src = read(rel);
      expect(src).not.toMatch(/from\('admin_warnings'\)\s*\.(update|delete|upsert)/);
    }
  });

  it('the two "Moderation Queue" titles are gone', () => {
    const files = [
      'app/admin/index.tsx',
      'app/admin/trust-safety.tsx',
      'components/admin/trust-safety/ListingsQueue.tsx',
      'components/admin/trust-safety/ReportsQueue.tsx',
    ];
    for (const rel of files) expect(read(rel)).not.toMatch(/title="Moderation Queue"|title: 'Moderation Queue'/);
  });
});
