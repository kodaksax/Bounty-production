#!/usr/bin/env node
/**
 * The poster golden path, end to end on STAGING, as Shoal pool accounts, with
 * Stripe TEST mode.
 *
 *   node scripts/e2e-poster-golden-path-staging.mjs
 *
 * Needs .env.staging (SUPABASE_URL, SUPABASE_ANON_KEY, STRIPE_SECRET_KEY) and
 * BOUNTY_SHOAL_POOL_SECRET in .env. Refuses to run unless the Supabase project
 * is staging and the Stripe key is sk_test_.
 *
 * Drives the calls the app makes, in the order a poster meets them:
 *
 *   1. Post: the composer's insert, plus the server's refusal of a bad reward.
 *   2. Two hunters apply; the poster is notified of each.
 *   3. The poster reads the applicants (public profile fields the card shows).
 *   4. The poster declines one; that hunter hears they weren't chosen.
 *   5. Hire with "Pay $X & hire": funding requirement -> PaymentIntent ->
 *      confirm with a test card -> wallet/deposit -> fn_accept_bounty_request.
 *      A replayed deposit of the same PaymentIntent must not credit twice.
 *   6. Job thread: the poster opens it, both sides message, both read it.
 *   7. The hunter submits the work; a second submit doesn't duplicate it; the
 *      poster is notified.
 *   8. Approve and release, as completion-approval.ts does: wallet/release
 *      first, then approve the submission, then mark the bounty completed.
 *      The hunter is credited the amount less the platform fee, once.
 *   9. Completed history on both sides.
 *
 * The only stand-in is the Stripe confirm, which the native SDK does on the
 * device; here the Stripe API confirms with pm_card_visa (test mode).
 *
 * The server sets is_test itself when the poster is an internal account (the
 * pool posters are), which keeps the job out of the feed and nearby alerts;
 * job-event notices are still queued. The job is titled "[qa golden path]",
 * online, and ends completed. Staging has no service key in its vault, so its
 * outbox is never drained and no email or push is sent: delivery checks are
 * WARN there (GP_STRICT_NOTIFY=1 makes them hard). Exit 0 only when every
 * check passes.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { derivePassword, poolAccount } from '../qa/shoal/bin/lib/accounts.mjs';

const require = createRequire(import.meta.url);
const { createClient } = require('@supabase/supabase-js');

function envFile(path) {
  const out = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"\r\n]*)"?\s*$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

const STAGING_REF = 'gwumwpoomwvkjyibdmpj';
const env = envFile('.env.staging');
const poolSecret = envFile('.env').BOUNTY_SHOAL_POOL_SECRET;
const SUPABASE_URL = env.SUPABASE_URL;
const ANON = env.SUPABASE_ANON_KEY;
const FUNCTIONS = `${SUPABASE_URL}/functions/v1`;
const STRIPE_KEY = env.STRIPE_SECRET_KEY;
const AMOUNT = 25;

if (!SUPABASE_URL?.includes(STAGING_REF)) throw new Error('Refusing: SUPABASE_URL is not staging');
if (!STRIPE_KEY?.startsWith('sk_test_')) throw new Error('Refusing: Stripe key is not a test key');
if (!poolSecret) throw new Error('BOUNTY_SHOAL_POOL_SECRET missing from .env');

const slot = (name, fallback) => Number(process.env[name] ?? fallback);
const pool = (role, n) => {
  const { email } = poolAccount(role, n);
  return { email, password: derivePassword(poolSecret, email) };
};

const results = [];
function check(name, ok, info) {
  results.push({ name, ok: !!ok, info });
  const extra = info === undefined ? '' : `  (${typeof info === 'string' ? info : JSON.stringify(info)})`;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra}`);
  return !!ok;
}
const note = (msg) => console.log(`note  ${msg}`);
// Staging's vault has no service key, so drain_notifications_outbox never
// runs there and outbox rows never become notifications rows. Delivery is
// therefore a warning unless GP_STRICT_NOTIFY=1 (a project whose drain runs).
// On staging, confirm the enqueue with a read-only outbox query (see the
// footer this script prints).
const STRICT_NOTIFY = process.env.GP_STRICT_NOTIFY === '1';
function delivered(name, rows, info) {
  if (STRICT_NOTIFY || rows.length) return check(name, rows.length > 0, info);
  console.log(`WARN  ${name}  (no notifications row; staging outbox is not drained)`);
  return true;
}
const one = (d) => (Array.isArray(d) ? d[0] : d);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function signIn(account) {
  const client = createClient(SUPABASE_URL, ANON, { auth: { persistSession: false } });
  const { data, error } = await client.auth.signInWithPassword(account);
  if (error) throw new Error(`sign-in ${account.email}: ${error.message}`);
  return { client, token: data.session.access_token, id: data.user.id, email: account.email };
}

async function fn(path, token, { method = 'POST', body } = {}) {
  const res = await fetch(`${FUNCTIONS}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, apikey: ANON, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return { status: res.status, json };
}

async function stripe(path, params = {}, method = 'POST') {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${STRIPE_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: method === 'GET' ? undefined : new URLSearchParams(params),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`stripe ${path}: ${json.error?.message}`);
  return json;
}

const balanceOf = async (u) => {
  const viaRpc = (await u.client.rpc('get_my_profile')).data;
  const row = one(viaRpc);
  if (row && row.balance !== undefined) return Number(row.balance);
  return Number((await u.client.from('profiles').select('balance').eq('id', u.id).single()).data?.balance);
};

// Notifications for `u` about `bountyId` created since `since`. Triggers and
// the outbox drain are asynchronous, so poll briefly.
async function notificationsFor(u, bountyId, since, { tries = 6 } = {}) {
  let rows = [];
  for (let i = 0; i < tries; i++) {
    const { data, error } = await u.client
      .from('notifications')
      .select('id, type, title, body, data, created_at')
      .eq('user_id', u.id)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) return { error: error.message, rows: [] };
    rows = (data || []).filter((n) => JSON.stringify(n.data ?? {}).includes(bountyId));
    if (rows.length) break;
    await sleep(1500);
  }
  return { rows };
}

async function main() {
  const poster = await signIn(pool(process.env.GP_POSTER_ROLE || 'poster', slot('GP_POSTER', 0)));
  const hunter = await signIn(pool('hunter', slot('GP_HUNTER', 22)));
  const other = await signIn(pool('hunter', slot('GP_OTHER', 23)));
  const P = poster.client;
  const ids = { poster: poster.id, hunter: hunter.id, other: other.id };
  const t0 = new Date(Date.now() - 5000).toISOString();

  // --- A. Every account can be both sides --------------------------------------
  const roles = await Promise.all(
    [poster, hunter].map(async (u) => one((await u.client.rpc('get_my_profile')).data) ?? (await u.client.from('profiles').select('*').eq('id', u.id).single()).data)
  );
  check('poster and hunter profiles load (signed in)', roles.every(Boolean), roles.map((r) => r?.username));

  // --- B. Post --------------------------------------------------------------------
  const base = {
    description: 'QA golden path on staging. Proofread a 300-word paragraph and return tracked changes. Not a real task.',
    is_for_honor: false,
    work_type: 'online',
    location: 'Online',
    poster_id: poster.id,
    user_id: poster.id,
    status: 'open',
  };
  const bad = await P.from('bounties').insert({ ...base, title: '[qa golden path] negative reward', amount: -5 }).select('id').single();
  check('server refuses a negative reward', !!bad.error, bad.error?.message ?? `inserted ${bad.data?.id}`);
  if (bad.data?.id) await P.from('bounties').update({ status: 'cancelled' }).eq('id', bad.data.id);

  const startBalance = await balanceOf(poster);
  const posted = await P.from('bounties')
    .insert({ ...base, title: '[qa golden path] proofread a paragraph', amount: AMOUNT })
    .select('id, status, funding_mode, amount, is_test')
    .single();
  if (!check('bounty posts (composer insert)', !posted.error && posted.data?.status === 'open', posted.error?.message ?? posted.data)) throw new Error('cannot continue without a bounty');
  const bountyId = posted.data.id;
  ids.bounty = bountyId;
  note(`funding_mode=${posted.data.funding_mode}`);
  check('no balance moved at post', (await balanceOf(poster)) === startBalance);

  const feedView = await hunter.client.from('bounties').select('id').eq('id', bountyId).eq('status', 'open').maybeSingle();
  check('another user can see the open bounty', !!feedView.data, feedView.error?.message);
  const mine = await P.from('bounties').select('id').eq('poster_id', poster.id).eq('id', bountyId).maybeSingle();
  check("bounty is in the poster's own postings", !!mine.data);

  // --- C. Apply ---------------------------------------------------------------------
  const applyAs = async (u) =>
    u.client.from('bounty_requests').insert({ bounty_id: bountyId, hunter_id: u.id, poster_id: poster.id, status: 'pending' }).select('id').single();
  const a1 = await applyAs(hunter);
  const a2 = await applyAs(other);
  check('two hunters apply', !a1.error && !a2.error, a1.error?.message ?? a2.error?.message);
  const reqHire = a1.data?.id;
  const reqDecline = a2.data?.id;
  const dupApply = await applyAs(hunter);
  check('a second application by the same hunter is refused', !!dupApply.error, dupApply.error?.message ?? 'duplicate inserted');

  const posterNotes = await notificationsFor(poster, bountyId, t0);
  delivered('poster is notified of applications', posterNotes.rows, posterNotes.error ?? posterNotes.rows.map((n) => n.type));

  // --- D. Review applicants ---------------------------------------------------------
  const apps = await P.from('bounty_requests').select('id, hunter_id, status').eq('bounty_id', bountyId);
  check('poster sees both applications', apps.data?.length === 2, apps.error?.message ?? apps.data?.length);
  const profiles = await P.from('public_profiles').select('*').in('id', [hunter.id, other.id]);
  const p0 = profiles.data?.[0] ?? {};
  check('applicant public profiles load', profiles.data?.length === 2, profiles.error?.message ?? Object.keys(p0).join(','));

  // --- E. Decline one ---------------------------------------------------------------
  const t1 = new Date(Date.now() - 2000).toISOString();
  const dec = await P.from('bounty_requests').update({ status: 'rejected' }).eq('id', reqDecline);
  const decRow = (await P.from('bounty_requests').select('status, rejection_source').eq('id', reqDecline).single()).data;
  check("decline recorded with rejection_source 'poster'", !dec.error && decRow?.status === 'rejected' && decRow?.rejection_source === 'poster', dec.error?.message ?? decRow);

  // --- F. Hire with "Pay $X & hire" ---------------------------------------------------
  const fr = one((await P.rpc('fn_get_bounty_funding_requirement', { p_bounty_id: bountyId })).data);
  const shortfall = Math.max(0, Number(fr?.amount_required) - Number(fr?.poster_balance));
  check('funding requirement: needs funding, not yet funded', fr?.requires_funding === true && fr?.already_funded === false, fr);
  note(`hire sheet shortfall $${shortfall} (amount_required ${fr?.amount_required}, balance ${fr?.poster_balance})`);

  let deposited = 0;
  if (shortfall > 0) {
    const pi = await fn('payments/create-payment-intent', poster.token, {
      body: { amountCents: Math.round(shortfall * 100), currency: 'usd', metadata: { purpose: 'wallet_deposit' }, idempotencyKey: `golden_${bountyId}` },
    });
    check('payments/create-payment-intent', pi.status === 200 && pi.json.paymentIntentId, { status: pi.status, err: pi.json.error });
    const paid = await stripe(`payment_intents/${pi.json.paymentIntentId}/confirm`, { payment_method: 'pm_card_visa', return_url: 'bountyexpo://payment-complete' });
    ids.paymentIntent = paid.id;
    check('PaymentIntent succeeded (Stripe test mode)', paid.status === 'succeeded' && paid.amount === Math.round(shortfall * 100), { status: paid.status, amount: paid.amount });

    const dep = await fn('wallet/deposit', poster.token, { body: { amount: shortfall, paymentIntentId: paid.id } });
    check('wallet/deposit credits the top-up', dep.status === 200, { status: dep.status, err: dep.json.error });
    deposited = shortfall;
    const afterDep = await balanceOf(poster);
    check('balance = start + top-up', afterDep === startBalance + shortfall, afterDep);

    const replay = await fn('wallet/deposit', poster.token, { body: { amount: shortfall, paymentIntentId: paid.id } });
    const afterReplay = await balanceOf(poster);
    check('replayed deposit of the same PaymentIntent does not credit twice', afterReplay === startBalance + shortfall, { status: replay.status, code: replay.json.code, balance: afterReplay });
  }

  const t2 = new Date(Date.now() - 2000).toISOString();
  const acc = await P.rpc('fn_accept_bounty_request', { p_request_id: reqHire });
  check('fn_accept_bounty_request succeeds', !acc.error, acc.error?.message);
  const hired = (await P.from('bounties').select('status, accepted_by').eq('id', bountyId).single()).data;
  check('bounty in_progress with the chosen hunter', hired?.status === 'in_progress' && hired?.accepted_by === hunter.id, hired);
  const fr2 = one((await P.rpc('fn_get_bounty_funding_requirement', { p_bounty_id: bountyId })).data);
  const afterHire = await balanceOf(poster);
  check('escrow held; wallet back to start', fr2?.already_funded === true && afterHire === startBalance + deposited - AMOUNT, { fr2, afterHire });
  const accAgain = await P.rpc('fn_accept_bounty_request', { p_request_id: reqHire });
  check('accepting twice does not double-debit', (await balanceOf(poster)) === afterHire, accAgain.error?.message ?? 'second accept returned ok');

  const hunterNotes = await notificationsFor(hunter, bountyId, t2);
  delivered('hired hunter is notified', hunterNotes.rows, hunterNotes.error ?? hunterNotes.rows.map((n) => n.type));
  const otherNotes = await notificationsFor(other, bountyId, t1);
  // Known gap (2026-12-10): an explicit poster Decline queues nothing for the
  // helper (handle_bounty_request_notification only handles INSERT and
  // pending -> accepted). Only offers swept by the hire get offer_not_chosen.
  if (!otherNotes.rows.length) note('declined hunter: no notification (known gap: explicit Decline queues none)');

  const hunterView = (await hunter.client.from('bounties').select('status, accepted_by').eq('id', bountyId).single()).data;
  check('hunter sees the same status as the poster', hunterView?.status === hired?.status && hunterView?.accepted_by === hunter.id, hunterView);

  // --- G. Job thread ------------------------------------------------------------------
  const conv = await P.rpc('rpc_create_conversation', { p_bounty_id: bountyId, p_name: '', p_participant_ids: [poster.id, hunter.id] });
  check('poster opens the job thread', !conv.error && conv.data, conv.error?.message);
  const convId = one(conv.data);
  ids.conversation = convId;
  const conv2 = await hunter.client.rpc('rpc_create_conversation', { p_bounty_id: bountyId, p_name: '', p_participant_ids: [hunter.id, poster.id] });
  check('hunter opening the job thread lands in the same one', !conv2.error && one(conv2.data) === convId, conv2.error?.message ?? { first: convId, second: one(conv2.data) });
  const m1 = await P.from('messages').insert({ conversation_id: convId, sender_id: poster.id, text: 'Hi! The paragraph is in the description. Thanks.' }).select('id').single();
  const m2 = await hunter.client.from('messages').insert({ conversation_id: convId, sender_id: hunter.id, text: 'On it, back within the hour.' }).select('id').single();
  check('both sides send messages', !m1.error && !m2.error, m1.error?.message ?? m2.error?.message);
  const seenByPoster = await P.from('messages').select('id').eq('conversation_id', convId);
  const seenByHunter = await hunter.client.from('messages').select('id').eq('conversation_id', convId);
  check('both sides read the whole thread', (seenByPoster.data?.length ?? 0) >= 2 && (seenByHunter.data?.length ?? 0) >= 2, { poster: seenByPoster.data?.length, hunter: seenByHunter.data?.length });
  const outsider = await other.client.from('messages').select('id').eq('conversation_id', convId);
  check('a declined hunter cannot read the thread', (outsider.data?.length ?? 0) === 0, outsider.data?.length);

  // --- H. Submit work -------------------------------------------------------------------
  const t3 = new Date(Date.now() - 2000).toISOString();
  const sub = await hunter.client
    .from('completion_submissions')
    .insert({ bounty_id: bountyId, hunter_id: hunter.id, message: 'Done: tracked changes attached.', proof_items: [], status: 'pending', submitted_at: new Date().toISOString() })
    .select('id, status')
    .single();
  check('hunter submits the work', !sub.error && sub.data?.status === 'pending', sub.error?.message);
  const submissionId = sub.data?.id;
  const subDup = await hunter.client
    .from('completion_submissions')
    .insert({ bounty_id: bountyId, hunter_id: hunter.id, message: 'again', proof_items: [], status: 'pending', submitted_at: new Date().toISOString() })
    .select('id')
    .single();
  check('a second pending submission is refused', !!subDup.error, subDup.error?.message ?? 'duplicate inserted');
  const posterSeesSub = await P.from('completion_submissions').select('id, status, message').eq('bounty_id', bountyId);
  check('poster sees the submission', posterSeesSub.data?.length === 1, posterSeesSub.error?.message ?? posterSeesSub.data?.length);
  const subNotes = await notificationsFor(poster, bountyId, t3);
  delivered('poster is notified the work is in', subNotes.rows, subNotes.error ?? subNotes.rows.map((n) => n.type));

  // --- I. Approve and release (completion-approval.ts order) ------------------------------
  const hunterStart = await balanceOf(hunter);
  const rel = await fn('wallet/release', poster.token, { body: { bountyId, hunterId: hunter.id } });
  check('wallet/release succeeds', rel.status === 200, { status: rel.status, err: rel.json.error, code: rel.json.code });
  note(`release response: ${JSON.stringify(rel.json).slice(0, 300)}`);
  const hunterAfter = await balanceOf(hunter);
  const credited = Math.round((hunterAfter - hunterStart) * 100) / 100;
  check(`hunter credited $${AMOUNT} less the 8% fee ($${(AMOUNT * 0.92).toFixed(2)})`, credited === Math.round(AMOUNT * 92) / 100, { credited });
  const relAgain = await fn('wallet/release', poster.token, { body: { bountyId, hunterId: hunter.id } });
  check('a second release is refused as a duplicate and credits nothing', relAgain.status === 409 && (await balanceOf(hunter)) === hunterAfter, { status: relAgain.status, code: relAgain.json.code });

  const t4 = new Date(Date.now() - 2000).toISOString();
  const appr = await P.from('completion_submissions').update({ status: 'approved', reviewed_at: new Date().toISOString() }).eq('id', submissionId);
  check('poster approves the submission', !appr.error, appr.error?.message);
  const done = await P.from('bounties').update({ status: 'completed', completed_at: new Date().toISOString() }).eq('id', bountyId);
  check('bounty marked completed', !done.error, done.error?.message);
  const apprNotes = await notificationsFor(hunter, bountyId, t4);
  delivered('hunter is notified the work was approved', apprNotes.rows, apprNotes.error ?? apprNotes.rows.map((n) => n.type));

  // --- J. Completed history ----------------------------------------------------------------
  const pv = (await P.from('bounties').select('status').eq('id', bountyId).single()).data;
  const hv = (await hunter.client.from('bounties').select('status').eq('id', bountyId).single()).data;
  check('both sides see completed', pv?.status === 'completed' && hv?.status === 'completed', { poster: pv?.status, hunter: hv?.status });
  check('poster wallet ends at start + top-up - reward', (await balanceOf(poster)) === startBalance + deposited - AMOUNT);
  const hunterTx = await fn('wallet/transactions?limit=20', hunter.token, { method: 'GET' });
  const txList = hunterTx.json.transactions ?? hunterTx.json.data ?? [];
  const releaseTx = (Array.isArray(txList) ? txList : []).filter((t) => JSON.stringify(t).includes(bountyId));
  check("the release is in the hunter's wallet history (GET wallet/transactions)", hunterTx.status === 200 && releaseTx.length > 0, { status: hunterTx.status, rows: releaseTx.map((t) => [t.type, t.amount]) });
  const txs = await P.from('wallet_transactions').select('type, amount, status, bounty_id').eq('bounty_id', bountyId);
  note(`wallet_transactions for the bounty (poster view): ${JSON.stringify(txs.data ?? txs.error?.message)}`);

  console.log('\nids:', JSON.stringify(ids));
  console.log(`outbox check (read-only): node scripts/lib/ro-query.js --env=staging "select status, data->>'type' t, recipients from notifications_outbox where bounty_id='${bountyId}' order by created_at"`);
  const failed = results.filter((r) => !r.ok);
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) console.log('failed:\n  ' + failed.map((f) => f.name).join('\n  '));
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  console.log(`${results.filter((r) => r.ok).length}/${results.length} checks passed before the crash`);
  process.exit(1);
});
