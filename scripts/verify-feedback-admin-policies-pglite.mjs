/* scripts/verify-feedback-admin-policies-pglite.mjs
 *
 * COM-03 (policy part): proves, on an in-process PostgreSQL (PGlite), that
 *   supabase/migrations/20261208120000_feedback_tables_admin_policies_is_admin.sql
 * lets an admin read/update/delete feedback_reports and feature_requests, and
 * that a non-admin and anon still cannot.
 *
 * The "before" state is the policies exactly as 20260613 created them (the
 * profiles.role = 'admin' predicate). The same assertions run on it first and
 * must show the admin being locked out; then on the migration, where they pass.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-feedback-admin-policies-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const MIGRATION = fs.readFileSync(
  `${REPO}/supabase/migrations/20261208120000_feedback_tables_admin_policies_is_admin.sql`,
  'utf8'
);

const ADMIN = '00000000-0000-0000-0000-0000000000a1';
const OWNER = '00000000-0000-0000-0000-0000000000b1';
const OTHER = '00000000-0000-0000-0000-0000000000b2';

// auth.uid()/auth.jwt() read the same GUC PostgREST sets, so the policies run
// the way they do on Supabase.
const SCHEMA = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
  $$ SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(auth.jwt() ->> 'sub', '')::uuid $$;
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;
GRANT USAGE ON SCHEMA auth TO anon, authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO anon, authenticated;

CREATE TABLE auth.users (id uuid PRIMARY KEY, raw_app_meta_data jsonb);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, role text);  -- the dead column: NULL everywhere

-- Staging's body, verbatim.
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO 'public', 'pg_temp' AS $$
  SELECT COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'
     AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = auth.uid()
                  AND COALESCE(u.raw_app_meta_data ->> 'role', '') = 'admin');
$$;
REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT ON public.profiles TO authenticated;

CREATE TABLE public.feedback_reports (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY, user_id uuid,
  subject text NOT NULL, description text NOT NULL, status text NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.feature_requests (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY, user_id uuid,
  title text NOT NULL, description text NOT NULL, status text NOT NULL DEFAULT 'submitted',
  created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.feedback_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feature_requests ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.feedback_reports, public.feature_requests TO authenticated;

-- As 20260613_add_feedback_support_tables.sql created them.
CREATE POLICY "Users can view their own feedback reports" ON public.feedback_reports FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "Users can create their own feedback reports" ON public.feedback_reports FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Admins can view all feedback reports" ON public.feedback_reports FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin'));
CREATE POLICY "Admins can update feedback reports" ON public.feedback_reports FOR UPDATE
  USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin'));
CREATE POLICY "Admins can delete feedback reports" ON public.feedback_reports FOR DELETE
  USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin'));
CREATE POLICY "Users can view their own feature requests" ON public.feature_requests FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "Users can create their own feature requests" ON public.feature_requests FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Admins can view all feature requests" ON public.feature_requests FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin'));
CREATE POLICY "Admins can update feature requests" ON public.feature_requests FOR UPDATE
  USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin'));
CREATE POLICY "Admins can delete feature requests" ON public.feature_requests FOR DELETE
  USING (EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin'));

INSERT INTO auth.users VALUES
  ('${ADMIN}', '{"role":"admin"}'), ('${OWNER}', '{}'), ('${OTHER}', '{}');
INSERT INTO public.profiles VALUES ('${ADMIN}', NULL), ('${OWNER}', NULL), ('${OTHER}', NULL);
`;

async function as(db, who, sql) {
  const claims = {
    admin: { sub: ADMIN, role: 'authenticated', app_metadata: { role: 'admin' } },
    owner: { sub: OWNER, role: 'authenticated', app_metadata: {} },
    other: { sub: OTHER, role: 'authenticated', app_metadata: {} },
    anon: { role: 'anon' },
  }[who];
  await db.exec(`SELECT set_config('request.jwt.claims', '${JSON.stringify(claims)}', false)`);
  await db.exec(`SET ROLE ${who === 'anon' ? 'anon' : 'authenticated'}`);
  try {
    const r = await db.query(sql);
    return r.rows[0]?.n ?? r.affectedRows;
  } catch (e) {
    return `ERR:${e.code ?? e.message}`;
  } finally {
    await db.exec('RESET ROLE');
  }
}

async function suite(label, applyMigration) {
  const db = new PGlite();
  await db.exec(SCHEMA);
  if (applyMigration) await db.exec(MIGRATION);
  await db.exec(`
    INSERT INTO public.feedback_reports (id, user_id, subject, description)
      VALUES ('11111111-1111-1111-1111-111111111111', '${OWNER}', 's', 'd');
    INSERT INTO public.feature_requests (id, user_id, title, description)
      VALUES ('22222222-2222-2222-2222-222222222222', '${OWNER}', 't', 'd');`);

  const fr = `WHERE id = '11111111-1111-1111-1111-111111111111'`;
  const ft = `WHERE id = '22222222-2222-2222-2222-222222222222'`;
  const checks = [
    ['admin reads feedback_reports', await as(db, 'admin', `SELECT count(*)::int n FROM feedback_reports ${fr}`), 1],
    ['admin reads feature_requests', await as(db, 'admin', `SELECT count(*)::int n FROM feature_requests ${ft}`), 1],
    ['admin updates feedback_reports', await as(db, 'admin', `UPDATE feedback_reports SET status='in_progress' ${fr}`), 1],
    ['admin updates feature_requests', await as(db, 'admin', `UPDATE feature_requests SET status='planned' ${ft}`), 1],
    ['non-admin (other user) reads feedback_reports', await as(db, 'other', `SELECT count(*)::int n FROM feedback_reports ${fr}`), 0],
    ['non-admin (other user) reads feature_requests', await as(db, 'other', `SELECT count(*)::int n FROM feature_requests ${ft}`), 0],
    ['non-admin updates feedback_reports', await as(db, 'other', `UPDATE feedback_reports SET status='closed' ${fr}`), 0],
    ['non-admin deletes feature_requests', await as(db, 'other', `DELETE FROM feature_requests ${ft}`), 0],
    ['owner still reads own feedback_reports', await as(db, 'owner', `SELECT count(*)::int n FROM feedback_reports ${fr}`), 1],
    ['anon reads feedback_reports (no grant)', await as(db, 'anon', `SELECT count(*)::int n FROM feedback_reports ${fr}`), 'ERR:42501'],
    ['admin deletes feature_requests', await as(db, 'admin', `DELETE FROM feature_requests ${ft}`), 1],
  ];
  const pol = (
    await db.query(`SELECT count(*)::int n FROM pg_policies WHERE schemaname='public'
                    AND tablename IN ('feedback_reports','feature_requests') AND qual LIKE '%profiles%'`)
  ).rows[0].n;
  checks.push(['no policy still reads profiles.role', pol, 0]);

  console.log(`\n== ${label} ==`);
  let failed = 0;
  for (const [name, got, want] of checks) {
    const ok = got === want;
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (got ${got}, want ${want})`);
  }
  return failed;
}

const before = await suite('BEFORE (policies as 20260613 created them)', false);
const after = await suite('AFTER (migration applied)', true);
console.log(`\nbefore: ${before} failing (expected > 0: admin locked out)   after: ${after} failing (expected 0)`);
process.exit(before > 0 && after === 0 ? 0 : 1);
