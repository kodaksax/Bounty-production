#!/usr/bin/env node
/* scripts/verify-private-media-pglite.mjs
 *
 * Who can open, add and take back files in the private bucket (#1161), on an
 * in-process PostgreSQL (PGlite), for
 *   20261216110000_private_media_bucket.sql
 *
 * Every rule is checked from the outside: a row in storage.objects is what
 * the storage API needs before it signs a link, so "can open" is a SELECT and
 * "can upload" is an INSERT, as each kind of caller. Also checks that a
 * reviewer can still publish consented proof from either bucket, that the
 * migration runs twice, and that the rollback keeps existing files readable.
 *
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-private-media-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const NAME = '20261216110000_private_media_bucket';
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8').replace(/\r\n/g, '\n');
const migration = read(`supabase/migrations/${NAME}.sql`);

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const WHO = {
  'signed out': null, poster: id(1), helper: id(2), 'later helper': id(3), outsider: id(4), admin: id(5),
  'former helper': id(6), suspended: id(7), blocked: id(8),
};
const CHAT = id(101), BLOCKED_CHAT = id(102), JOB = id(201), REOPENED = id(202);

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `\n       got ${JSON.stringify(detail)}`}`);
};

const db = await PGlite.create();
async function as(who, sql, params) {
  const uid = WHO[who];
  await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub', '${uid ?? ''}', false); SET ROLE ${uid ? 'authenticated' : 'anon'};`);
  try {
    const r = await db.query(sql, params);
    return { rows: r.rows };
  } catch (e) {
    return { rows: [], error: e.message };
  } finally {
    await db.exec('RESET ROLE;');
  }
}

await db.exec(`
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth; CREATE SCHEMA storage;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT current_setting('request.jwt.claim.role', true) $$;
  GRANT USAGE ON SCHEMA auth, storage, public TO anon, authenticated; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO anon, authenticated;

  CREATE TABLE public.conversation_participants (conversation_id uuid, user_id uuid, deleted_at timestamptz);
  CREATE TABLE public.bounties (id uuid PRIMARY KEY, poster_id uuid, accepted_by uuid, attachments_json jsonb);
  CREATE TABLE public.bounty_disputes (id int, bounty_id uuid, initiator_id uuid, respondent_id uuid);
  CREATE TABLE public.completion_submissions (bounty_id uuid, hunter_id uuid, status text, proof_items jsonb);
  CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT auth.uid() = '${WHO.admin}'::uuid $$;
  CREATE FUNCTION public.is_account_active(u uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT u <> '${WHO.suspended}'::uuid $$;
  CREATE FUNCTION public.is_user_participant(p_conv_id uuid, p_user_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
    $$ SELECT EXISTS (SELECT 1 FROM conversation_participants WHERE conversation_id = p_conv_id AND user_id = p_user_id AND deleted_at IS NULL) $$;
  CREATE FUNCTION public.conversation_has_block(p_conversation_id uuid, p_user_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
    $$ SELECT p_conversation_id = '${BLOCKED_CHAT}'::uuid $$;

  CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid, created_at timestamptz NOT NULL DEFAULT now());
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO anon, authenticated;

  -- What proof_admin_publish needs around it.
  CREATE TABLE public.bounty_proofs (bounty_id uuid PRIMARY KEY, public_id text, consent_task boolean, consent_photos boolean, consent_testimonial boolean, testimonial text,
    attribution text, attribution_name text, published_at timestamptz, reviewed_at timestamptz, reviewed_by uuid, review_note text, revoked_at timestamptz, revoked_by uuid,
    revoke_reason text, published_photos jsonb, published_testimonial text, published_attribution text);
  CREATE FUNCTION public.fn_proof_eligibility(b uuid) RETURNS text[] LANGUAGE sql STABLE AS $$ SELECT '{}'::text[] $$;
  CREATE FUNCTION public.fn_proof_poster_state(b uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT published_photos FROM public.bounty_proofs WHERE bounty_id = b $$;
  CREATE FUNCTION public.record_bounty_event(a text, b text, c text, d uuid, e uuid, f timestamptz, g uuid, h uuid, i jsonb) RETURNS void LANGUAGE sql AS $$ SELECT $$;

  INSERT INTO public.conversation_participants VALUES
    ('${CHAT}', '${WHO.poster}', NULL), ('${CHAT}', '${WHO.helper}', NULL), ('${CHAT}', '${WHO['former helper']}', now()),
    ('${BLOCKED_CHAT}', '${WHO.blocked}', NULL), ('${CHAT}', '${WHO.suspended}', NULL);
  INSERT INTO public.bounties VALUES ('${JOB}', '${WHO.poster}', '${WHO.helper}', '[]'), ('${REOPENED}', '${WHO.poster}', '${WHO['later helper']}', '[]');
  -- The job was disputed, reopened and given to somebody else.
  INSERT INTO public.bounty_disputes VALUES (1, '${REOPENED}', '${WHO['former helper']}', '${WHO.poster}');
`);
await db.exec(migration);
await db.exec(migration);

const bucket = (await db.query(`SELECT * FROM storage.buckets WHERE id = 'private-media'`)).rows[0];
check('the bucket is private, sized, and takes no web pages or SVG',
  bucket.public === false && Number(bucket.file_size_limit) === 25 * 1024 * 1024 && !bucket.allowed_mime_types.some((t) => /html|svg|^image\/\*$/.test(t)), bucket);

const put = (kind, scope, uploader, file = 'photo.jpg') => `${kind}/${scope}/${uploader}/${file}`;
const FILES = {
  'a chat photo': put('messages', CHAT, WHO.helper),
  'completion proof': put('proofs', JOB, WHO.helper),
  "the former helper's proof on a reopened job": put('proofs', REOPENED, WHO['former helper']),
  'dispute evidence': put('disputes', JOB, WHO.poster),
  "evidence in the former helper's dispute": put('disputes', REOPENED, WHO['former helper']),
};
for (const name of Object.values(FILES)) {
  await db.query(`INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('private-media', $1, $2)`, [name, name.split('/')[2]]);
}

const CAN_OPEN = {
  'a chat photo': ['helper', 'poster', 'admin', 'suspended'],
  'completion proof': ['helper', 'poster', 'admin'],
  "the former helper's proof on a reopened job": ['former helper', 'poster', 'admin'],
  'dispute evidence': ['poster', 'helper', 'admin'],
  "evidence in the former helper's dispute": ['former helper', 'poster', 'later helper', 'admin'],
};
console.log('\n== who can open a file');
for (const [what, name] of Object.entries(FILES)) {
  const opened = [];
  for (const who of Object.keys(WHO)) {
    if ((await as(who, `SELECT 1 FROM storage.objects WHERE bucket_id = 'private-media' AND name = $1`, [name])).rows.length) opened.push(who);
  }
  check(`${what}: ${CAN_OPEN[what].join(', ')}`, JSON.stringify(opened.sort()) === JSON.stringify([...CAN_OPEN[what]].sort()), opened);
}
const listed = await as('outsider', `SELECT name FROM storage.objects`);
check('an outsider lists nothing at all', listed.rows.length === 0, listed);
const anon = await as('signed out', `SELECT name FROM storage.objects`);
check('signed out: nothing, and no error', anon.rows.length === 0 && !anon.error, anon);

console.log('\n== who can upload');
const upload = async (who, name) => !(await as(who, `INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('private-media', $1, $2) RETURNING id`, [name, WHO[who]])).error;
for (const [label, who, name, want] of [
  ['someone in the conversation', 'poster', put('messages', CHAT, WHO.poster, 'a.jpg'), true],
  ['an outsider into a conversation', 'outsider', put('messages', CHAT, WHO.outsider, 'a.jpg'), false],
  ['someone who left the conversation', 'former helper', put('messages', CHAT, WHO['former helper'], 'a.jpg'), false],
  ['into a conversation with a block', 'blocked', put('messages', BLOCKED_CHAT, WHO.blocked, 'a.jpg'), false],
  ['a suspended account', 'suspended', put('messages', CHAT, WHO.suspended, 'a.jpg'), false],
  ["under somebody else's name", 'poster', put('messages', CHAT, WHO.helper, 'forged.jpg'), false],
  ['proof, by the hired helper', 'helper', put('proofs', JOB, WHO.helper, 'b.jpg'), true],
  ['proof, by the poster', 'poster', put('proofs', JOB, WHO.poster, 'b.jpg'), false],
  ['proof on a job they are no longer on', 'former helper', put('proofs', REOPENED, WHO['former helper'], 'b.jpg'), false],
  ['evidence, by the poster before a dispute exists', 'poster', put('disputes', JOB, WHO.poster, 'c.jpg'), true],
  ['evidence, by the hired helper', 'helper', put('disputes', JOB, WHO.helper, 'c.jpg'), true],
  ['more evidence, by a helper the dispute names', 'former helper', put('disputes', REOPENED, WHO['former helper'], 'c.jpg'), true],
  ['evidence, by an outsider', 'outsider', put('disputes', JOB, WHO.outsider, 'c.jpg'), false],
  ['an unknown folder', 'poster', `other/${CHAT}/${WHO.poster}/d.jpg`, false],
  ['a path with no person in it', 'poster', `messages/${CHAT}/d.jpg`, false],
  ['a deeper path', 'poster', `messages/${CHAT}/${WHO.poster}/x/d.jpg`, false],
  ['an id that is not one', 'poster', `messages/..%2f/${WHO.poster}/d.jpg`, false],
  ['signed out', 'signed out', put('messages', CHAT, WHO.poster, 'e.jpg'), false],
]) check(`${want ? 'allowed' : 'refused'}: ${label}`, (await upload(who, name)) === want);

console.log('\n== taking a file back');
const mine = put('messages', CHAT, WHO.poster, 'a.jpg');
check("nobody removes someone else's file", (await as('helper', `DELETE FROM storage.objects WHERE name = $1 RETURNING id`, [mine])).rows.length === 0);
await db.query(`UPDATE storage.objects SET created_at = now() - interval '2 hours' WHERE name = $1`, [FILES['completion proof']]);
check('proof sent two hours ago stays', (await as('helper', `DELETE FROM storage.objects WHERE name = $1 RETURNING id`, [FILES['completion proof']])).rows.length === 0);
check('a file uploaded just now can be taken back', (await as('poster', `DELETE FROM storage.objects WHERE name = $1 RETURNING id`, [mine])).rows.length === 1);
const overwrite = await as('helper', `UPDATE storage.objects SET name = name || 'x' WHERE name = $1 RETURNING id`, [FILES['a chat photo']]);
check('a sent file cannot be replaced or renamed', overwrite.rows.length === 0, overwrite);

console.log('\n== publishing consented proof');
const base = 'https://x.supabase.co/storage/v1/object';
const older = `bounties/${JOB}/proofs/1-kitchen.jpg`;
const newer = put('proofs', JOB, WHO.helper, '2-kitchen.jpg');
await db.query(`INSERT INTO public.completion_submissions VALUES ($1, $2, 'approved', $3)`, [JOB, WHO.helper, JSON.stringify([
  { type: 'image', remoteUri: `${base}/public/bounty-attachments/${older}` },
  { type: 'image', remoteUri: `${base}/sign/private-media/${newer}?token=abc.def` },
])]);
await db.query(`INSERT INTO public.bounty_proofs (bounty_id, public_id, consent_task, consent_photos) VALUES ($1, 'abcd1234', true, true)`, [JOB]);
const publish = async (paths) => {
  await db.exec(`SELECT set_config('request.jwt.claim.role', 'service_role', false)`);
  try {
    const photos = paths.map((p, i) => ({ path: p, role: paths.length === 2 ? ['before', 'after'][i] : 'completion', alt: 'A clean kitchen counter' }));
    return (await db.query(`SELECT public.proof_admin_publish($1, $2::jsonb) AS s`, [JOB, JSON.stringify(photos)])).rows[0].s.map((x) => x.path);
  } catch (e) { return e.message; }
};
check('a photo from each bucket', JSON.stringify(await publish([older, newer])) === JSON.stringify([older, newer]), await publish([older, newer]));
for (const [label, p] of [
  ['a private file nobody submitted', put('proofs', JOB, WHO.helper, 'other.jpg')],
  ["another job's proof", put('proofs', REOPENED, WHO['former helper'])],
  ['a chat photo', FILES['a chat photo']],
]) check(`refused: ${label}`, /is not a JPEG\/PNG\/WebP attached to this bounty/.test(await publish([p])), await publish([p]));

console.log('\n== rollback');
for (const env of ['production', 'staging']) {
  await db.exec(read(`supabase/rollbacks/${env}/${NAME}.down.sql`));
  check(`${env}: uploads stop`, !(await upload('poster', put('messages', CHAT, WHO.poster, `${env}.jpg`))));
  check(`${env}: files already sent still open`, (await as('poster', `SELECT 1 FROM storage.objects WHERE name = $1`, [FILES['a chat photo']])).rows.length === 1);
  await db.exec(migration);
}

await db.close();
console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
