#!/usr/bin/env node
/* scripts/ops/move-private-media.mjs
 *
 * Moves chat photos, dispute evidence and completion proof that were sent
 * before the private bucket (20261216110000) out of the public one (#1161).
 *
 *   report (default)      counts what would move; changes nothing
 *   --apply               copies each file to private-media and points its row
 *                         at the copy. The public original stays, so nothing
 *                         breaks if this stops half way; run it again to carry
 *                         on.
 *   --delete-originals    reports public originals no row uses any more;
 *                         with --apply, deletes them. This is what actually
 *                         closes the old links, and it cannot be undone.
 *
 * When to run: after the app version that reads private links has been out for
 * a while. Rows are given a link signed for a week, so a version that predates
 * it shows moved photos for a week and then no longer.
 *
 * A file is left alone, and reported, when its uploader's account is gone (the
 * path names the uploader). Photos a poster agreed to publish on a proof page
 * are copied but their original is never deleted.
 *
 * Target project: --project-ref must match SUPABASE_URL, so production is
 * never the accidental target.
 *
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
 *     node scripts/ops/move-private-media.mjs --project-ref <ref> [--apply] [--limit N] [--delete-originals]
 */
import { createClient } from '@supabase/supabase-js';
import { PRIVATE_BUCKET, planMoves, publicSource, readProofItems, removableOriginals } from '../lib/private-media-move.mjs';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const APPLY = flag('--apply');
const LIMIT = opt('--limit') ? Number(opt('--limit')) : Infinity;
const SAVED_LINK_SECONDS = 7 * 24 * 60 * 60; // lib/services/private-media.ts
const PAGE = 500;

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ref = opt('--project-ref');
if (!url || !key) fail('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
if (!ref || !new URL(url).hostname.startsWith(`${ref}.`)) fail('--project-ref must name the project in SUPABASE_URL.');
if (Number.isNaN(LIMIT)) fail('--limit needs a number.');
const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

function fail(message) {
  console.error(message);
  process.exit(2);
}
async function must(promise, what) {
  const { data, error } = await promise;
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
}
async function all(table, columns, narrow = (q) => q) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const page = await must(narrow(db.from(table).select(columns)).order('id').range(from, from + PAGE - 1), table);
    rows.push(...page);
    if (page.length < PAGE) return rows;
  }
}

async function load() {
  const messages = await all('messages', 'id, conversation_id, sender_id, media_url, attachment_url', (q) =>
    q.or('media_url.not.is.null,attachment_url.not.is.null')
  );
  const evidenceRows = await all('dispute_evidence', 'id, dispute_id, uploaded_by, content', (q) => q.in('type', ['image', 'document']));
  const disputes = await all('bounty_disputes', 'id, bounty_id');
  const bountyOf = new Map(disputes.map((d) => [String(d.id), d.bounty_id]));
  const evidence = evidenceRows.map((e) => ({ ...e, bounty_id: bountyOf.get(String(e.dispute_id)) ?? null }));
  const submissions = await all('completion_submissions', 'id, bounty_id, hunter_id, proof_items');
  return { messages, evidence, submissions };
}

async function copyFile(file) {
  const { error } = await db.storage.from(file.source.bucket).copy(file.source.path, file.path, { destinationBucket: PRIVATE_BUCKET });
  // Already there from a run that stopped before updating the row.
  if (error && !/exist/i.test(error.message)) throw new Error(`copy: ${error.message}`);
  const { data, error: signError } = await db.storage.from(PRIVATE_BUCKET).createSignedUrl(file.path, SAVED_LINK_SECONDS);
  if (signError || !data?.signedUrl) throw new Error(`sign: ${signError?.message ?? 'no link'}`);
  // The copy must open before the row points at it.
  const head = await fetch(data.signedUrl, { method: 'GET', headers: { Range: 'bytes=0-0' } });
  if (!head.ok) throw new Error(`the copy does not open (${head.status})`);
  return data.signedUrl;
}

async function moveAll() {
  const plan = planMoves(await load()).slice(0, LIMIT);
  const tally = {};
  const count = (table, what) => {
    tally[table] ??= { rows: 0, files: 0, moved: 0, skipped: 0, failed: 0 };
    tally[table][what] += 1;
  };
  for (const row of plan) {
    count(row.table, 'rows');
    const links = new Map();
    let failed = false;
    for (const file of row.files) {
      count(row.table, 'files');
      if (file.skip) {
        count(row.table, 'skipped');
        console.log(`  skip ${row.table} ${row.id}: ${file.skip}`);
        continue;
      }
      if (!APPLY) continue;
      try {
        links.set(file.url, await copyFile(file));
      } catch (e) {
        failed = true;
        count(row.table, 'failed');
        console.error(`  FAILED ${row.table} ${row.id}: ${e.message}`);
      }
    }
    if (!APPLY || failed || links.size === 0) continue;
    const { error } = await db.from(row.table).update({ [row.column]: row.after(links) }).eq('id', row.id);
    if (error) {
      count(row.table, 'failed');
      console.error(`  FAILED ${row.table} ${row.id}: update: ${error.message}`);
      continue;
    }
    for (let i = 0; i < links.size; i++) count(row.table, 'moved');
  }
  console.table(tally);
  return Object.values(tally).some((t) => t.failed > 0);
}

async function listFiles(bucket, prefix) {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await must(db.storage.from(bucket).list(prefix, { limit: 1000, offset }), `list ${bucket}/${prefix}`);
    for (const entry of page) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.id) out.push({ bucket, path });
      else out.push(...(await listFiles(bucket, path)));
    }
    if (page.length < 1000) return out;
  }
}

async function deleteOriginals() {
  const { messages, evidence, submissions } = await load();
  const stillReferenced = new Set();
  const note = (u) => {
    const s = publicSource(u);
    if (s) stillReferenced.add(`${s.bucket}/${s.path}`);
  };
  for (const m of messages) [m.media_url, m.attachment_url].forEach(note);
  for (const e of evidence) note(e.content);
  for (const s of submissions) for (const i of readProofItems(s.proof_items).items) [i?.url, i?.remoteUri].forEach(note);
  const proofs = await must(db.from('bounty_proofs').select('published_photos'), 'bounty_proofs');
  const published = new Set(proofs.flatMap((p) => (p.published_photos ?? []).map((x) => x.path)));
  const objects = await listFiles('bounty-attachments', '');
  const gone = removableOriginals({ objects, stillReferenced, published });
  console.log(`${objects.length} files in bounty-attachments; ${gone.length} originals no row uses any more.`);
  if (!APPLY) return false;
  for (let i = 0; i < gone.length; i += 100) {
    await must(db.storage.from('bounty-attachments').remove(gone.slice(i, i + 100).map((o) => o.path)), 'remove');
  }
  console.log(`deleted ${gone.length}`);
  return false;
}

console.log(`${APPLY ? 'APPLYING' : 'Report only'} on project ${ref}${flag('--delete-originals') ? ', public originals' : ''}`);
const failed = flag('--delete-originals') ? await deleteOriginals() : await moveAll();
if (!APPLY) console.log('Nothing was changed. Add --apply to do it.');
process.exit(failed ? 1 : 0);
