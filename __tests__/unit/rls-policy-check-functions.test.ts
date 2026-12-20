/* eslint-disable @typescript-eslint/no-require-imports -- rules.js is a plain CommonJS script shared with scripts/check-rls-policies.js */
/**
 * The function half of the security gate (#1218).
 *
 * Postgres lets everyone run a new function and Supabase grants it to the app's
 * roles on top. The gate listed the functions that must be closed, so one that
 * nobody thought to list was open and nothing said so.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

const { openFunctions, report } = require('../../scripts/rls-policy-check/rules');
const read = (p: string) => readFileSync(join(__dirname, '../..', p), 'utf8').replace(/\r\n/g, '\n');
const manifest = JSON.parse(read('supabase/security/rls-manifest.json'));

const fn = (signature: string, over: Record<string, unknown> = {}) => ({
  signature, grantees: ['postgres', 'service_role', 'authenticated'], elevated: true, checks_caller: true, ...over,
});
const allowed = { anon: ['public_price()'], authenticated: ['public_price()', 'my_jobs()'], no_caller_check: { 'public_price()': 'A public price.' } };

describe('openFunctions', () => {
  it('passes what the manifest lists', () => {
    expect(openFunctions([
      fn('my_jobs()'),
      fn('public_price()', { grantees: ['anon', 'authenticated'], checks_caller: false }),
    ], allowed)).toEqual([]);
  });

  it('reports an elevated function nobody closed, and says to whom it is open', () => {
    expect(openFunctions([fn('send_anything(text)', { grantees: ['anon', 'authenticated', 'PUBLIC'], checks_caller: false })], allowed))
      .toEqual(['send_anything(text) can be called by anon and authenticated and is not listed']);
  });

  it('listing it for signed-in people does not open it to everyone', () => {
    expect(openFunctions([fn('my_jobs()', { grantees: ['anon', 'authenticated'] })], allowed))
      .toEqual(['my_jobs() can be called by anon and is not listed']);
  });

  it('a listed one that stops checking the caller needs a reason', () => {
    expect(openFunctions([fn('my_jobs()', { checks_caller: false })], allowed))
      .toEqual(['my_jobs() is open to clients and never checks who is calling']);
  });

  it('ignores what clients cannot call, and what runs with their own rights', () => {
    expect(openFunctions([
      fn('server_only()', { grantees: ['postgres', 'service_role'], checks_caller: false }),
      fn('helper()', { elevated: false, checks_caller: false }),
    ], allowed)).toEqual([]);
  });
});

describe('report', () => {
  const result = {
    errors: ['bounties: row-level security is DISABLED', 'function pay_out(uuid) is executable by anon'],
    warnings: [],
    openFunctions: ['send_anything(text) can be called by anon and is not listed'],
  };

  it('fails on staging and names it', () => {
    expect(report(result).errors).toContain('elevated function send_anything(text) can be called by anon and is not listed');
  });

  it('on production it warns instead, by name when run locally', () => {
    const r = report(result, { production: true });
    expect(r.errors).toEqual(result.errors);
    expect(r.warnings).toEqual(['elevated function send_anything(text) can be called by anon and is not listed']);
  });

  it('never names an open production function in a public log', () => {
    const r = report(result, { production: true, publicLog: true });
    const printed = [...r.errors, ...r.warnings].join('\n');
    expect(printed).not.toMatch(/send_anything|pay_out/);
    expect(r.errors).toHaveLength(2);
    expect(printed).toContain('1 elevated function(s) open to clients');
    // Everything else reads as before.
    expect(r.errors[0]).toBe(result.errors[0]);
  });
});

describe('the manifest', () => {
  const lists = manifest.client_functions as { anon: string[]; authenticated: string[]; no_caller_check: Record<string, string> };

  it('is tidy: sorted, no repeats, a real reason for every exception', () => {
    for (const role of ['anon', 'authenticated'] as const) {
      expect(lists[role]).toEqual([...new Set(lists[role])].sort());
    }
    for (const [signature, reason] of Object.entries(lists.no_caller_check)) {
      expect([...lists.anon, ...lists.authenticated]).toContain(signature);
      expect(reason.length).toBeGreaterThan(10);
    }
  });

  it('never allows what it also forbids', () => {
    for (const f of manifest.functions as { signature: string; forbid_execute?: string[] }[]) {
      for (const role of ['anon', 'authenticated'] as const) {
        if (f.forbid_execute?.includes(role)) expect(lists[role]).not.toContain(f.signature);
      }
    }
  });

  it('keeps staff actions away from signed-out callers', () => {
    expect(lists.anon.filter((s) => s.startsWith('admin_'))).toEqual([]);
  });

  it('holds cancellations to no insert policy at all', () => {
    const t = manifest.protected.bounty_cancellations;
    expect(t.commands).toEqual(['INSERT', 'UPDATE']);
    expect(t.policies.map((p: { cmd: string }) => p.cmd)).toEqual(['UPDATE']);
  });
});

describe('the three endpoints', () => {
  const between = (src: string, from: string, to: string) => {
    const a = src.indexOf(from);
    const b = src.indexOf(to, a + from.length);
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    return src.slice(a, b);
  };

  it('expire-bounties checks the server key before it does anything', () => {
    const src = read('supabase/functions/expire-bounties/index.ts');
    const gate = src.indexOf("if (!bearerMatchesSecret(req.headers.get('Authorization'), serviceRoleKey))");
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(src.indexOf(".rpc('enqueue_bounty_expiry_notifications')"));
  });

  it('completion: only the hired hunter marks a job ready (#1219)', () => {
    const post = between(read('supabase/functions/completion/index.ts'), "req.method === 'POST' && subPath === '/ready'", "req.method === 'GET' && subPath === '/ready'");
    expect(post).toContain('if (!bounty.accepted_by || String(bounty.accepted_by) !== hunterId)');
  });

  it('completion: only the two people on the job can read it (#1219)', () => {
    const get = between(read('supabase/functions/completion/index.ts'), "req.method === 'GET' && subPath === '/ready'", "{ error: 'Not found' }");
    const gate = get.indexOf('if (!onTheJob.includes(user.id))');
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(get.indexOf(".from('completion_ready')"));
  });

  it('wallet refund: only the poster can start one, always behind the owner gate (#1220)', () => {
    const refund = between(read('supabase/functions/wallet/index.ts'), "subPath === '/refund'", '// Prevent double-refund / double-release.');
    expect(refund).toContain('if (bounty.user_id !== userId)');
    expect(refund).not.toMatch(/accepted_by|from\('bounty_cancellations'\)/);
    expect(refund).toMatch(/const gate = await checkOwnerRefundGate\(supabase, bountyId, userId\);\s*if \(!gate\.ok\)/);
    expect(refund.indexOf('checkRefundNotHeld(')).toBeGreaterThan(refund.indexOf('if (bounty.user_id !== userId)'));
  });
});
