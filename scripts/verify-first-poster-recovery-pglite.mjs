/* scripts/verify-first-poster-recovery-pglite.mjs
 *
 * Runs 20261224120000 (how many hunters were told) and 20261224120100 (first
 * poster recoveries) in an in-process PostgreSQL, on top of the real
 * soft-delete migrations (20261211170000, 20261211170100): who gets a recovery
 * and who doesn't, one page per person, a delete that never fails because of
 * it, who can read what, the backfill, and the rollbacks.
 *
 * Usage: PGLITE_DIR=<folder with @electric-sql/pglite> node scripts/verify-first-poster-recovery-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);

const read = (...p) => fs.readFileSync(path.join(REPO, 'supabase', ...p), 'utf8');
const NOTIFIED = '20261224120000_my_bounty_hunters_notified';
const RECOVERY = '20261224120100_first_poster_recoveries';
const migration = (prefix) =>
  read('migrations', fs.readdirSync(path.join(REPO, 'supabase', 'migrations')).find((f) => f.startsWith(prefix)));

let passed = 0;
let failed = 0;
const check = (name, ok, got) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || got === undefined ? '' : `  got ${JSON.stringify(got)}`}`);
  ok ? passed++ : failed++;
};

const db = new PGlite();
const one = async (sql, v) => (await db.query(sql, v)).rows[0];
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

await db.exec(`
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;
GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
CREATE TABLE profiles (id uuid PRIMARY KEY, username text, is_internal boolean NOT NULL DEFAULT false, last_session_at timestamptz);
CREATE TYPE bounty_status AS ENUM ('open','in_progress','completed','deleted');
CREATE TABLE bounties (id uuid PRIMARY KEY, poster_id uuid REFERENCES profiles, user_id uuid, title text, category text, amount numeric,
  is_for_honor boolean DEFAULT false, funding_mode text DEFAULT 'at_accept', is_test boolean NOT NULL DEFAULT false, status bounty_status NOT NULL DEFAULT 'open',
  accepted_by uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE bounty_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bounty_id uuid REFERENCES bounties ON DELETE CASCADE, hunter_id uuid,
  status text DEFAULT 'pending', rejection_source text, rejected_at timestamptz);
CREATE TABLE notifications_outbox (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipients jsonb, title text, body text, data jsonb, bounty_id text);
CREATE TABLE bounty_hunter_notifications (bounty_id uuid, hunter_id uuid, outbox_id uuid, PRIMARY KEY (bounty_id, hunter_id));
CREATE TABLE bounty_targeting_deliveries (outbox_id uuid, hunter_id uuid, channel text, state text, PRIMARY KEY (outbox_id, hunter_id, channel));
CREATE FUNCTION fn_bounty_unsettled_escrow_reason(uuid) RETURNS text LANGUAGE sql AS $$ SELECT NULL::text $$;
CREATE FUNCTION fn_job_poster_first_name(uuid) RETURNS text LANGUAGE sql AS $$ SELECT 'Sam' $$;
CREATE FUNCTION is_admin() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT COALESCE(current_setting('test.admin', true), '') = 'on' $$;
CREATE FUNCTION admin_assert_role() RETURNS void LANGUAGE plpgsql AS $$ BEGIN IF NOT is_admin() THEN RAISE EXCEPTION 'admin only' USING ERRCODE = '42501'; END IF; END $$;
CREATE TABLE pages (type text, severity text, title text, body text, data jsonb, bounty_id uuid);
CREATE FUNCTION fn_notify_admins(p_type text, p_severity text, p_title text, p_body text, p_data jsonb DEFAULT '{}', p_bounty_id uuid DEFAULT NULL)
  RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN
    IF current_setting('test.page_fails', true) = 'on' THEN RAISE EXCEPTION 'outbox down'; END IF;
    INSERT INTO pages VALUES (p_type, p_severity, p_title, p_body, p_data, p_bounty_id); RETURN '{}'::jsonb; END $$;
`);
await db.exec(migration('20261211170000'));
await db.exec(migration('20261211170100'));
await db.exec('GRANT SELECT, INSERT, UPDATE ON bounties TO authenticated; GRANT SELECT ON profiles TO authenticated;');

const person = (n, internal = false) =>
  db.query('INSERT INTO profiles VALUES ($1, $2, $3, now())', [id(n), `person${n}`, internal]);
const post = (n, poster, minutesAgo, extra = {}) =>
  db.query(
    `INSERT INTO bounties (id, poster_id, title, category, amount, is_test, created_at) VALUES ($1, $2, $3, 'other', 25, $4, now() - make_interval(mins => $5))`,
    [id(n), id(poster), `Secret title ${n}`, extra.test ?? false, minutesAgo]
  );
/** As a signed-in person through PostgREST. */
const as = async (uid, fn, admin = false) => {
  await db.query(`SELECT set_config('test.uid', $1, false), set_config('test.admin', $2, false)`, [uid ? id(uid) : '', admin ? 'on' : 'off']);
  await db.exec('SET ROLE authenticated');
  try {
    return await fn();
  } finally {
    await db.exec('RESET ROLE');
    await db.query(`SELECT set_config('test.uid', '', false), set_config('test.admin', 'off', false)`);
  }
};
const remove = (n, by) => as(by, () => db.query(`UPDATE bounties SET status = 'deleted' WHERE id = $1`, [id(n)]));
const recovery = (poster) => one('SELECT * FROM first_poster_recoveries WHERE poster_id = $1', [id(poster)]);
const refused = async (fn) => fn().then(() => null, (e) => e.code ?? e.message);

// Before the migration: a first poster who already left, and one with history.
for (const n of [1, 2]) await person(n);
await post(101, 1, 30);
await remove(101, 1);
await post(102, 2, 600);
await post(103, 2, 30);
await remove(103, 2);

for (let i = 0; i < 2; i++) {
  await db.exec(migration(NOTIFIED));
  await db.exec(migration(RECOVERY));
}
check('both apply twice', true);
check('backfill finds the first poster who already left', (await recovery(1))?.context.backfilled === true);
check('backfill leaves out a second bounty', !(await recovery(2)));
check('backfill pages nobody', (await one('SELECT count(*)::int n FROM pages')).n === 0);

// ── Told hunters ──
await person(10);
await post(110, 10, 1);
await db.query(`INSERT INTO bounty_hunter_notifications VALUES ($1,$2,$5),($1,$3,$5),($1,$4,$5)`, [id(110), id(21), id(22), id(23), id(900)]);
await db.query(
  `INSERT INTO bounty_targeting_deliveries VALUES ($1,$2,'push','failed'),($1,$2,'in_app','accepted'),($1,$2,'email','accepted'),
   ($1,$3,'push','accepted'),($1,$4,'push','pending'),($1,$4,'in_app','unknown')`, [id(900), id(21), id(22), id(23)]);
const told = (uid, n) => as(uid, async () => (await one('SELECT get_my_bounty_hunters_notified($1) n', [id(n)]))?.n ?? null);
check('counts people reached once each, not channels or queued sends', (await told(10, 110)) === 2, await told(10, 110));
check('nobody else can ask', (await told(1, 110)) === null);
check('signed out gets nothing', (await told(null, 110)) === null);
check('a bounty nobody was told about is 0', (await told(1, 101)) === 0);

// ── Opening a recovery ──
await db.query(`INSERT INTO bounty_requests (bounty_id, hunter_id) VALUES ($1, $2)`, [id(110), id(21)]);
await remove(110, 10);
const r = await recovery(10);
check('a first bounty deleted by its poster opens one', r?.status === 'open' && r.bounty_id === id(110));
check('with what an admin needs, and no title', r.context.hunters_notified === 2 && r.context.applications === 1 && !JSON.stringify(r).includes('Secret'), r.context);
const page = await one('SELECT * FROM pages');
check('one page, below email severity', (await one('SELECT count(*)::int n FROM pages')).n === 1 && page.severity === 'warning' && page.type === 'update');
check('the page names nobody and nothing', !/person10|Secret/.test(JSON.stringify(page)) && page.body.includes('1 minute after'), page.body);

await person(11); await post(111, 11, 61); await remove(111, 11);
check('not after an hour', !(await recovery(11)));
await person(12); await post(112, 12, 5);
await as(99, () => db.query(`SELECT 1`));
await db.query(`UPDATE bounties SET status = 'deleted' WHERE id = $1`, [id(112)]);
check('not when the server or an admin removed it', !(await recovery(12)));
await person(13, true); await post(113, 13, 5); await remove(113, 13);
check('not for the team', !(await recovery(13)));
await person(14); await post(114, 14, 5, { test: true }); await remove(114, 14);
check('not for a test bounty', !(await recovery(14)));
await person(15); await post(115, 15, 5); await db.query(`UPDATE bounties SET status = 'completed' WHERE id = $1`, [id(115)]);
check('not for any other ending', !(await recovery(15)));

// ── Reposting ──
await post(120, 10, 0);
check('the next bounty they post is noted', (await recovery(10)).reposted_bounty_id === id(120));
await post(121, 10, 0);
check('only the first one', (await recovery(10)).reposted_bounty_id === id(120));
await remove(120, 10);
check('deleting the repost opens nothing and pages nobody', (await one('SELECT count(*)::int n FROM pages')).n === 1);

// ── Never in the way ──
await person(16); await post(116, 16, 5);
await db.query(`SELECT set_config('test.page_fails', 'on', false)`);
await remove(116, 16);
await db.query(`SELECT set_config('test.page_fails', 'off', false)`);
check('a page that cannot be sent keeps the recovery and the delete',
  !!(await recovery(16)) && (await one('SELECT status FROM bounties WHERE id = $1', [id(116)])).status === 'deleted');
await person(17); await post(117, 17, 5);
await db.exec('ALTER TABLE first_poster_recoveries RENAME TO hidden');
await remove(117, 17);
await post(118, 17, 0);
await db.exec('ALTER TABLE hidden RENAME TO first_poster_recoveries');
check('a broken recovery table blocks neither a delete nor a post',
  (await one('SELECT status FROM bounties WHERE id = $1', [id(117)])).status === 'deleted' && !!(await one('SELECT 1 x FROM bounties WHERE id = $1', [id(118)])));

// ── Admin ──
const list = () => one('SELECT admin_first_poster_recoveries() j').then((x) => x.j);
const update = (...v) => db.query('SELECT admin_update_first_poster_recovery($1, $2, $3, $4)', v);
check('only an admin can list', (await refused(() => as(10, list))) === '42501');
check('only an admin can update', (await refused(() => as(10, () => update(r.id, 'dismissed', null, null)))) === '42501');
check('nobody reads the table directly', (await refused(() => as(10, () => db.query('SELECT * FROM first_poster_recoveries'), true))) === '42501');
let rows = await as(50, list, true);
check('an admin sees who and what', rows.find((x) => x.poster_id === id(10))?.username === 'person10' && rows.length === 3, rows.length);
check('contacted needs to say how', (await refused(() => as(50, () => update(r.id, 'contacted', null, null), true))) === '22023');
await as(50, () => update(r.id, 'contacted', 'email', ' Wrong title. '), true);
let c = await recovery(10);
check('contacted records who, when, how and why', c.status === 'contacted' && !!c.contacted_at && c.contact_channel === 'email' && c.note === 'Wrong title.' && c.updated_by === id(50));
rows = await as(50, list, true);
check('still in the same visit is not a return', rows.find((x) => x.poster_id === id(10)).returned === false);
await db.query(`UPDATE profiles SET last_session_at = now() + interval '1 day' WHERE id = $1`, [id(10)]);
rows = await as(50, list, true);
const back = rows.find((x) => x.poster_id === id(10));
check('a later visit is a return, after contact', back.returned && back.returned_after_contact);
check('open ones come first', rows[0].status === 'open' && rows.at(-1).status === 'contacted');
await as(50, () => update(r.id, 'open', null, null), true);
c = await recovery(10);
check('reopening clears the contact, keeps the note', c.status === 'open' && !c.contacted_at && !c.contact_channel && c.note === 'Wrong title.');
check('an unknown id says so', (await refused(() => as(50, () => update(id(999), 'dismissed', null, null), true))) === 'P0002');

// ── Rollback ──
for (const env of ['staging', 'production']) {
  await db.exec(read('rollbacks', env, `${RECOVERY}.down.sql`));
  await db.exec(read('rollbacks', env, `${NOTIFIED}.down.sql`));
  await person(env === 'staging' ? 30 : 31);
  await post(env === 'staging' ? 130 : 131, env === 'staging' ? 30 : 31, 5);
  await remove(env === 'staging' ? 130 : 131, env === 'staging' ? 30 : 31);
  check(`${env} rollback leaves posting and deleting working`, !(await one(`SELECT to_regclass('first_poster_recoveries') t`)).t);
  if (env === 'staging') { await db.exec(migration(NOTIFIED)); await db.exec(migration(RECOVERY)); }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
