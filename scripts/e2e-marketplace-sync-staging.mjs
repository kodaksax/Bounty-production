#!/usr/bin/env node
/**
 * Cross-account marketplace sync, on STAGING, with real clients.
 *
 *   node scripts/e2e-marketplace-sync-staging.mjs
 *
 * Every check uses independently signed-in supabase-js clients against the
 * staging project, so it exercises the real publication, the real RLS and the
 * real Realtime server. Nothing is mocked. It measures what reaches a device;
 * what the feed component does with it is covered by
 * __tests__/components/bounty-feed-realtime-radius.test.tsx.
 *
 * Needs .env.staging (SUPABASE_URL, SUPABASE_ANON_KEY) and
 * BOUNTY_SHOAL_POOL_SECRET in .env. Refuses to run against any other project.
 *
 * Writes: about seven "[qa sync]" $5 online bounties owned by Shoal pool
 * accounts. All but one are cancelled at the end; the claimed one stays
 * in_progress and holds $6 of the pool poster's seeded staging credit. Stripe
 * is never called.
 *
 * Exit 0 only when every check passes.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { derivePassword, poolAccount } from '../qa/shoal/bin/lib/accounts.mjs';

const require = createRequire(import.meta.url);
const { createClient } = require('@supabase/supabase-js');

const STAGING_REF = 'gwumwpoomwvkjyibdmpj';
/** A delivery slower than this fails: the target is 1-2 s on a normal network. */
const MAX_LATENCY_MS = Number(process.env.SYNC_MAX_LATENCY_MS ?? 2000);

function envFile(path) {
  const out = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"\r\n]*)"?\s*$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}
const env = envFile('.env.staging');
const poolSecret = envFile('.env').BOUNTY_SHOAL_POOL_SECRET;
if (!env.SUPABASE_URL?.includes(STAGING_REF)) throw new Error('Refusing: SUPABASE_URL is not staging');
if (!poolSecret) throw new Error('BOUNTY_SHOAL_POOL_SECRET missing from .env');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function check(name, ok, info) {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info === undefined ? '' : `  (${typeof info === 'string' ? info : JSON.stringify(info)})`}`);
}
async function until(fn, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(20);
  }
  return null;
}

/** One "device": its own client, session and socket. */
async function device(label, role, slot) {
  const { email } = poolAccount(role, slot);
  const client = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, {
    auth: { persistSession: false, storageKey: `sync-${label}` },
  });
  const { data, error } = await client.auth.signInWithPassword({
    email,
    password: derivePassword(poolSecret, email),
  });
  if (error) throw new Error(`sign-in ${email}: ${error.message}`);
  const profile = await client.from('profiles').select('is_internal').eq('id', data.user.id).single();
  return { label, client, id: data.user.id, internal: profile.data?.is_internal === true, events: [], statuses: [] };
}

/** The bindings BountyFeed opens (components/bounty-feed.tsx). */
async function watchFeed(d, topic = 'feed') {
  const record = p => d.events.push({ at: Date.now(), type: p.eventType, id: (p.new?.id ?? p.old?.id), row: p.new });
  const ch = d.client
    .channel(`sync:${d.label}:${topic}:${Date.now()}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'bounties', filter: 'status=eq.open' }, record)
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'bounties' }, record)
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'bounties' }, record)
    .subscribe(s => d.statuses.push({ at: Date.now(), status: s }));
  if (!(await until(() => d.statuses.some(s => s.status === 'SUBSCRIBED'), 10000)))
    throw new Error(`${d.label}: feed channel never subscribed: ${JSON.stringify(d.statuses)}`);
  return ch;
}

/** The feed's two reads: "Any distance" and the local radius RPC. */
async function refresh(d, includeTest) {
  let q = d.client.from('bounties').select('id').eq('status', 'open').neq('status', 'archived');
  if (!includeTest) q = q.eq('is_test', false);
  const any = await q.order('created_at', { ascending: false }).order('id', { ascending: false }).range(0, 19);
  const near = await d.client.rpc('search_bounties_nearby', {
    p_lat: 39.29, p_lng: -76.61, p_radius_miles: 25, p_limit: 100, p_offset: 0,
    p_include_test: includeTest, p_include_online: true,
  });
  if (any.error || near.error) throw new Error((any.error ?? near.error).message);
  return { any: new Set(any.data.map(r => r.id)), near: new Set(near.data.map(r => r.id)) };
}

const created = [];
async function post(d, title) {
  const sentAt = Date.now();
  const { data, error } = await d.client
    .from('bounties')
    .insert({
      title: `[qa sync] ${title}`,
      description: 'QA marketplace sync check on staging. Proofread a 300-word paragraph and return it with tracked changes. Not a real task.',
      amount: 5, is_for_honor: false, work_type: 'online', location: 'Online',
      poster_id: d.id, user_id: d.id, status: 'open',
    })
    .select('id, is_test, status')
    .single();
  if (error) throw new Error(`post by ${d.label}: ${error.message}`);
  created.push({ d, id: data.id });
  return { ...data, sentAt, committedAt: Date.now() };
}
const seen = (d, id, type, pred = () => true) => d.events.find(e => e.id === id && e.type === type && pred(e.row));
async function expectEvent(d, id, type, since, name, pred) {
  const e = await until(() => seen(d, id, type, pred));
  const ms = e ? e.at - since : null;
  check(name, e && ms <= MAX_LATENCY_MS, e ? `${ms} ms after the write was sent` : 'never arrived');
  return e;
}

async function main() {
  // A posts as a normal user; B/B2 are the same normal viewer on two devices;
  // T posts as a team (is_internal) account; IB is a team viewer.
  const A = await device('A', 'poster', 21);
  const B = await device('B', 'hunter', 21);
  const B2 = await device('B2', 'hunter', 21);
  const T = await device('T', 'poster', 9);
  const IB = await device('IB', 'hunter', 9);
  check('accounts: A and B are normal, T and IB are internal', !A.internal && !B.internal && T.internal && IB.internal);
  await Promise.all([A, B, B2, IB].map(d => watchFeed(d)));

  console.log('\n# Publish');
  const b1 = await post(A, 'normal poster');
  check('committed, open, not a test bounty', b1.status === 'open' && b1.is_test === false);
  await expectEvent(B, b1.id, 'INSERT', b1.sentAt, 'B receives it live');
  await expectEvent(B2, b1.id, 'INSERT', b1.sentAt, "B's second device receives it live");
  const r1 = await refresh(B, false);
  check('B sees it on a manual refresh (both feed reads)', r1.any.has(b1.id) && r1.near.has(b1.id));
  await sleep(500);
  check('one INSERT per device, no duplicates', B.events.filter(e => e.id === b1.id && e.type === 'INSERT').length === 1);

  console.log('\n# Team account (is_internal) visibility');
  const t1 = await post(T, 'team poster');
  check('the server marks it is_test', t1.is_test === true);
  await expectEvent(IB, t1.id, 'INSERT', t1.sentAt, 'Realtime still delivers it to the other device');
  const off = await refresh(IB, false);
  const on = await refresh(IB, true);
  const ext = await refresh(B, true);
  check('team viewer, test bounties OFF: hidden, even on refresh', !off.any.has(t1.id) && !off.near.has(t1.id));
  check('team viewer, test bounties ON: refresh returns it', on.any.has(t1.id) && on.near.has(t1.id));
  check('normal viewer cannot opt in through the radius search', !ext.near.has(t1.id));

  console.log('\n# Edit');
  let at = Date.now();
  const ed = await A.client.from('bounties').update({ title: '[qa sync] edited title' }).eq('id', b1.id).select('id');
  check('edit saved', !ed.error && ed.data?.length === 1, ed.error?.message);
  await expectEvent(B, b1.id, 'UPDATE', at, 'B receives the edit', r => r.title === '[qa sync] edited title');

  // What lib/utils/live-bounty.ts relies on. Every field a poster can change
  // arrives with the value a read returns, apart from the two noted.
  const photos = [{ id: 'a', name: 'x.jpg', mimeType: 'image/jpeg', remoteUri: 'https://example.com/x.jpg' }];
  const change = {
    title: '[qa sync] every field', amount: 7.5, description: 'QA check on staging. Pick up a parcel and bring it back.',
    category: 'labor', work_type: 'in_person', location: 'Baltimore, MD', neighborhood: 'Downtown',
    latitude: 39.2904, longitude: -76.6122, schedule_type: 'scheduled', start_date: '2027-01-04T15:00:00Z',
    end_date: '2027-01-04T17:00:00Z', latest_arrival_time: '2027-01-04T16:00:00Z', duration_minutes: 60,
    conditional_end_note: 'Or when done', timeline: 'Weekday', skills_required: 'Driving', is_time_sensitive: true,
    deadline: '2027-01-05T17:00:00Z', attachments_json: JSON.stringify(photos), attachments: photos,
  };
  at = Date.now();
  const every = await A.client.from('bounties').update(change).eq('id', b1.id).select('id');
  check('an edit to every field saved', !every.error, every.error?.message);
  const full = await expectEvent(B, b1.id, 'UPDATE', at, 'B receives it', r => r.title === change.title);
  const read = (await B.client.from('bounties').select('*').eq('id', b1.id).single()).data;
  const differs = Object.keys(change).filter(f => JSON.stringify(full?.row[f]) !== JSON.stringify(read[f]));
  check('it matches a read, except photos, which arrive parsed', differs.join() === 'attachments_json' && Array.isArray(full.row.attachments_json), differs.join());

  const long = `QA check on staging. ${Array.from({ length: 480 }, () => Math.random().toString(36).slice(2, 9)).join(' ')}`.slice(0, 3900);
  await A.client.from('bounties').update({ description: long }).eq('id', b1.id);
  at = Date.now();
  await A.client.from('bounties').update({ title: '[qa sync] after long text' }).eq('id', b1.id);
  const partial = await expectEvent(B, b1.id, 'UPDATE', at, 'B receives a title edit on a job with long text', r => r.title === '[qa sync] after long text');
  check('unchanged long text is left out of the record', partial && !('description' in partial.row));

  console.log('\n# Rapid edits');
  const before = B.events.length;
  for (let i = 1; i <= 10; i++) await A.client.from('bounties').update({ title: `[qa sync] rapid ${i}`, amount: 5 + i / 10 }).eq('id', b1.id);
  await until(() => seen(B, b1.id, 'UPDATE', r => r.title === '[qa sync] rapid 10'));
  const run = B.events.slice(before).filter(e => e.id === b1.id).map(e => e.row);
  check('they arrive in the order they were saved', run.length >= 10 && run.every((r, i) => !i || r.updated_at >= run[i - 1].updated_at), `${run.length} events`);
  check('the last one is the stored one', run.at(-1)?.title === '[qa sync] rapid 10' && run.at(-1)?.amount === 6);

  console.log('\n# A poster takes a new name');
  const { data: was } = await A.client.from('profiles').select('username').eq('id', A.id).single();
  const renamed = `qa_sync_${Date.now().toString(36)}`;
  at = Date.now();
  const rn = await A.client.from('profiles').update({ username: renamed }).eq('id', A.id).select('id');
  try {
    check('renamed', !rn.error && rn.data?.length === 1, rn.error?.message);
    await expectEvent(B, b1.id, 'UPDATE', at, 'it reaches B through the bounty', r => r.username === renamed);
    const pub = await B.client.from('public_profiles').select('username').eq('id', A.id).single();
    check("B can read it from the poster's public profile", pub.data?.username === renamed);
  } finally {
    const back = await A.client.from('profiles').update({ username: was.username }).eq('id', A.id).select('id');
    check('name restored', !back.error && back.data?.length === 1, back.error?.message);
  }

  console.log('\n# Claim');
  const app = await B.client.from('bounty_requests')
    .insert({ bounty_id: b1.id, hunter_id: B.id, poster_id: A.id, status: 'pending' }).select('id').single();
  check('B applies', !app.error, app.error?.message);
  at = Date.now();
  const acc = await A.client.rpc('fn_accept_bounty_request', { p_request_id: app.data?.id });
  check('A accepts', !acc.error, acc.error?.message);
  await expectEvent(A, b1.id, 'UPDATE', at, "A receives 'in_progress'", r => r.status === 'in_progress');
  await expectEvent(IB, b1.id, 'UPDATE', at, "an unrelated viewer receives 'in_progress' (so it can leave the feed)", r => r.status === 'in_progress');
  check('it is gone from a refreshed feed', !(await refresh(IB, false)).any.has(b1.id));

  console.log('\n# Cancel');
  const b2 = await post(A, 'to be cancelled');
  await expectEvent(B, b2.id, 'INSERT', b2.sentAt, 'B receives it live');
  at = Date.now();
  const can = await A.client.from('bounties').update({ status: 'cancelled' }).eq('id', b2.id).select('id');
  check('cancel saved', !can.error && can.data?.length === 1, can.error?.message);
  await expectEvent(B, b2.id, 'UPDATE', at, 'B receives the cancellation', r => r.status === 'cancelled');
  check('it is gone from a refreshed feed', !(await refresh(B, false)).any.has(b2.id));

  console.log('\n# Job pages and threads (hooks/useRealtimeRefresh.ts)');
  const onThread = async tables => {
    const got = []; const sys = [];
    const b = await post(A, 'thread');
    let ch = B.client.channel(`sync:thread:${b.id}:${tables.length}`);
    for (const t of tables)
      ch = ch.on('postgres_changes', { event: '*', schema: 'public', table: t, filter: t === 'bounties' ? `id=eq.${b.id}` : `bounty_id=eq.${b.id}` }, p => got.push(p.table));
    ch.on('system', {}, p => sys.push(`${p.status}: ${p.message}`)).subscribe();
    await until(() => sys.length, 6000);
    await A.client.from('bounties').update({ title: '[qa sync] thread edit' }).eq('id', b.id);
    await until(() => got.length, 4000);
    await B.client.removeChannel(ch);
    return { delivered: got.includes('bounties'), server: sys[0]?.slice(0, 90) };
  };
  const good = await onThread(['bounties', 'bounty_requests']);
  check('the job channel delivers changes', good.delivered, good.server);
  // Why REALTIME_PUBLISHED_TABLES exists. If this ever fails, the publication
  // changed and the list can grow.
  const bad = await onThread(['bounties', 'bounty_requests', 'bounty_payments']);
  check('one unpublished table still silences the whole channel', !bad.delivered, bad.server);

  console.log('\n# Disconnect and recover');
  const mark = B.statuses.length;
  const droppedAt = Date.now();
  const conn = B.client.realtime.conn ?? B.client.realtime.socketAdapter?.getSocket?.()?.conn;
  if (!conn) throw new Error('cannot reach the underlying socket to drop it');
  conn.close(4000, 'simulated network drop');
  const b3 = await post(A, 'posted while B was offline');
  const back = await until(() => B.statuses.slice(mark).find(s => s.status === 'SUBSCRIBED'), 20000);
  const trail = B.statuses.slice(mark).map(s => s.status);
  check('the drop is reported before the rejoin (the feed keys its reload on this)', trail.includes('CHANNEL_ERROR') && !!back, trail);
  check('B rejoins by itself', !!back, back ? `${back.at - droppedAt} ms` : 'never');
  console.log(`note  the missed INSERT was ${seen(B, b3.id, 'INSERT') ? 'delivered after all' : 'NOT replayed by Realtime, so the reload on rejoin is required'}`);
  check('the reload on rejoin returns the missed bounty', (await refresh(B, false)).any.has(b3.id));
  const b4 = await post(A, 'after rejoin');
  await expectEvent(B, b4.id, 'INSERT', b4.sentAt, 'live delivery works again after the rejoin');
}

async function cleanup() {
  for (const { d, id } of created) {
    const { data } = await d.client.from('bounties').select('status').eq('id', id).maybeSingle();
    if (data?.status === 'open') await d.client.from('bounties').update({ status: 'cancelled' }).eq('id', id);
  }
}

let crashed = null;
try { await main(); } catch (e) { crashed = e; console.error(`CRASH ${e.message}`); }
await cleanup().catch(e => console.error(`cleanup: ${e.message}`));
const failed = results.filter(r => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed || crashed ? 1 : 0);
