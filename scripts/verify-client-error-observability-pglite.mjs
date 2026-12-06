/* scripts/verify-client-error-observability-pglite.mjs
 *
 * Functional checks for supabase/migrations/20261204120000_client_error_observability.sql
 * on an in-process PostgreSQL (PGlite): write_client_log records the caller,
 * admins (and only admins) can read client_logs, the summary groups app_error_v1
 * rows per failure with suppressed duplicates and distinct users counted, P0 sorts
 * first, triage works and a resolved failure that recurs is flagged, and grants
 * keep anon and non-admins out. The migration is applied twice (idempotency).
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-client-error-observability-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = (f) => fs.readFileSync(`${REPO}/supabase/migrations/${f}`, 'utf8');

const BASE = read('20260817000000_secure_client_log_ingestion.sql');
const MIGRATION = read('20261204120000_client_error_observability.sql');

const db = await PGlite.create();
const q = (sql, params) => db.query(sql, params);
const rows = async (sql, params) => (await q(sql, params)).rows;
async function fails(sql, params) {
  try { await q(sql, params); return null; } catch (e) { return e.message; }
}

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

const ADMIN = '00000000-0000-4000-8000-00000000000a';
const U1 = '00000000-0000-4000-8000-0000000000b1';
const U2 = '00000000-0000-4000-8000-0000000000b2';

await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE TABLE auth.users (id uuid PRIMARY KEY, raw_app_meta_data jsonb DEFAULT '{}');
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
  $$ SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(auth.jwt() ->> 'sub', '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT COALESCE(auth.jwt() ->> 'role', 'anon') $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO anon, authenticated, service_role;

CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'
     AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = auth.uid() AND COALESCE(u.raw_app_meta_data ->> 'role', '') = 'admin');
$$;
REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;
INSERT INTO auth.users VALUES ('${ADMIN}', '{"role":"admin"}'), ('${U1}', '{}'), ('${U2}', '{}');
`);

// The pre-existing table and RPC, as shipped.
await db.exec(BASE.replace(/NOTIFY pgrst[^;]*;/g, ''));
const migration = MIGRATION.replace(/NOTIFY pgrst[^;]*;/g, '');
await db.exec(migration);
let reapply = null;
try { await db.exec(migration); } catch (e) { reapply = e.message; }
check('migration applies twice', reapply === null, reapply);

async function as(role, sub, appRole, fn) {
  const claims = sub ? { sub, role, app_metadata: appRole ? { role: appRole } : {} } : { role };
  await db.exec(`SET ROLE ${role}`);
  await q(`SELECT set_config('request.jwt.claims', $1, false)`, [JSON.stringify(claims)]);
  try { return await fn(); } finally {
    await db.exec('RESET ROLE');
    await q(`SELECT set_config('request.jwt.claims', '', false)`);
  }
}

const report = (code, priority, extra = {}) => JSON.stringify({
  schema: 'app_error_v1', code, priority, severity: priority === 'P0' ? 'critical' : 'error',
  category: 'payment', outcome: 'failed', workflow: 'payment', operation: 'wallet.deposit',
  correlation_id: `c_${Math.random().toString(36).slice(2, 8)}`, screen: 'add-money', platform: 'ios',
  diagnostic: 'test', suppressed_since_last: 0, ...extra,
});

// ─── writes ────────────────────────────────────────────────────────────────
await as('anon', null, null, () => q(`SELECT public.write_client_log('warn', 'anon report', $1::jsonb)`, [report('network_error', 'P2', { operation: 'feed.load', workflow: 'bounty' })]));
await as('authenticated', U1, null, async () => {
  await q(`SELECT public.write_client_log('error', 'u1 p1', $1::jsonb)`, [report('server_error', 'P1')]);
  await q(`SELECT public.write_client_log('error', 'u1 p1 again', $1::jsonb)`, [report('server_error', 'P1', { suppressed_since_last: 3 })]);
  await q(`SELECT public.write_client_log('error', 'u1 p0', $1::jsonb)`, [report('outcome_unknown', 'P0', { outcome: 'unknown' })]);
});
await as('authenticated', U2, null, () => q(`SELECT public.write_client_log('error', 'u2 p1', $1::jsonb)`, [report('server_error', 'P1')]));
await as('authenticated', U1, null, () => q(`SELECT public.write_client_log('error', 'legacy row', '{"foo":1}'::jsonb)`));

const stored = await rows(`SELECT message, user_id FROM public.client_logs ORDER BY created_at, message`);
check('anon rows have no user', stored.find(r => r.message === 'anon report')?.user_id === null);
check('signed-in rows record the caller', stored.find(r => r.message === 'u2 p1')?.user_id === U2);
check('payload validation still rejects bad levels',
  (await as('authenticated', U1, null, () => fails(`SELECT public.write_client_log('debug', 'x', '{}'::jsonb)`))) !== null);

// ─── read access ───────────────────────────────────────────────────────────
check('non-admin sees no client_logs rows',
  (await as('authenticated', U1, null, () => rows(`SELECT 1 FROM public.client_logs`))).length === 0);
check('anon cannot read client_logs',
  (await as('anon', null, null, () => fails(`SELECT 1 FROM public.client_logs`))) !== null);
check('admin reads every client_logs row',
  (await as('authenticated', ADMIN, 'admin', () => rows(`SELECT 1 FROM public.client_logs`))).length === stored.length);
check('JWT admin claim without a live admin row is not enough',
  (await as('authenticated', U1, 'admin', () => rows(`SELECT 1 FROM public.client_logs`))).length === 0);

// ─── summary ───────────────────────────────────────────────────────────────
check('non-admin summary is forbidden',
  /forbidden/.test(await as('authenticated', U1, null, () => fails(`SELECT * FROM public.admin_client_error_summary()`)) ?? ''));
check('anon cannot execute summary',
  /permission denied/.test(await as('anon', null, null, () => fails(`SELECT * FROM public.admin_client_error_summary()`)) ?? ''));

const summary = await as('authenticated', ADMIN, 'admin', () => rows(`SELECT * FROM public.admin_client_error_summary(168)`));
check('legacy (non app_error_v1) rows are excluded', !summary.some(r => r.code === null), summary);
check('P0 sorts first', summary[0]?.priority === 'P0', summary.map(r => r.priority));
const p1 = summary.find(r => r.code === 'server_error');
check('occurrences include suppressed duplicates (1 + 1+3 + 1)', Number(p1?.occurrences) === 6, p1);
check('affected users are distinct', Number(p1?.affected_users) === 2, p1);
check('fingerprint is code|workflow|operation', p1?.fingerprint === 'server_error|payment|wallet.deposit', p1);
check('last correlation id is carried', typeof p1?.last_correlation_id === 'string' && p1.last_correlation_id.startsWith('c_'));
check('default triage is open', p1?.triage_status === 'open');

// ─── triage ────────────────────────────────────────────────────────────────
check('non-admin cannot triage',
  /forbidden/.test(await as('authenticated', U1, null, () => fails(`SELECT public.admin_set_client_error_triage('server_error|payment|wallet.deposit', 'resolved')`)) ?? ''));
check('invalid status is rejected',
  (await as('authenticated', ADMIN, 'admin', () => fails(`SELECT public.admin_set_client_error_triage('server_error|payment|wallet.deposit', 'done')`))) !== null);
await as('authenticated', ADMIN, 'admin', () => q(`SELECT public.admin_set_client_error_triage('server_error|payment|wallet.deposit', 'resolved', 'fixed in 2.2.5')`));
// Backdate the resolution so the next report counts as a recurrence.
await q(`UPDATE public.client_error_triage SET updated_at = now() - interval '1 hour'`);
let after = await as('authenticated', ADMIN, 'admin', () => rows(`SELECT * FROM public.admin_client_error_summary(168)`));
let row = after.find(r => r.code === 'server_error');
check('resolved failure keeps its note', row?.triage_status === 'resolved' && row?.triage_note === 'fixed in 2.2.5', row);
check('resolved failure that recurred is flagged regressed', row?.regressed === true, row);
await q(`UPDATE public.client_error_triage SET updated_at = now() + interval '1 hour'`);
after = await as('authenticated', ADMIN, 'admin', () => rows(`SELECT * FROM public.admin_client_error_summary(168)`));
row = after.find(r => r.code === 'server_error');
check('resolved and quiet failure sorts after open ones', after[after.length - 1]?.code === 'server_error' && row?.regressed === false, after.map(r => r.code));

// ─── trend ─────────────────────────────────────────────────────────────────
const trend = await as('authenticated', ADMIN, 'admin', () => rows(`SELECT * FROM public.admin_client_error_trend(14)`));
check('trend groups by day and priority', trend.length >= 3 && trend.every(r => r.day && r.priority), trend);
check('non-admin trend is forbidden',
  /forbidden/.test(await as('authenticated', U1, null, () => fails(`SELECT * FROM public.admin_client_error_trend(14)`)) ?? ''));
check('triage table is not writable directly by admins',
  (await as('authenticated', ADMIN, 'admin', () => fails(`INSERT INTO public.client_error_triage (fingerprint) VALUES ('x')`))) !== null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
