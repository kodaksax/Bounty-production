#!/usr/bin/env node
/**
 * Marketplace sync as a person sees it: the real app, in separate browsers
 * signed in to separate staging accounts, while a third account posts, edits,
 * cancels and hires through the real database. Nobody touches refresh.
 *
 *   node scripts/e2e-marketplace-sync-ui-staging.mjs --dist <expo web export> [--shots <dir>]
 *
 * The export must be built against staging, e.g. with the EXPO_PUBLIC_* values
 * from .env.staging in the environment:
 *   npx expo export --platform web --output-dir <dir>
 * The script refuses an export that contains the production project ref as its
 * Supabase URL. Same accounts, writes and cleanup as
 * scripts/e2e-marketplace-sync-staging.mjs.
 */
import { createServer } from 'node:http';
import { readFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { derivePassword, poolAccount } from '../qa/shoal/bin/lib/accounts.mjs';
import { isNavigationRequest, mimeFor, resolveFile } from '../qa/shoal/bin/lib/static-server.mjs';

const require = createRequire(import.meta.url);
const { createClient } = require('@supabase/supabase-js');
const { chromium } = require('playwright');

const arg = name => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : null;
};
const dist = arg('dist');
const shots = arg('shots');
if (!dist) throw new Error('--dist <expo web export> is required');
if (shots) mkdirSync(shots, { recursive: true });

const STAGING = 'https://gwumwpoomwvkjyibdmpj.supabase.co';
const envFile = path =>
  Object.fromEntries(
    readFileSync(path, 'utf8')
      .split(/\r?\n/)
      .map(l => l.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"]*)"?\s*$/))
      .filter(Boolean)
      .map(m => [m[1], m[2].trim()])
  );
const env = envFile('.env.staging');
const secret = envFile('.env').BOUNTY_SHOAL_POOL_SECRET;
if (env.SUPABASE_URL !== STAGING) throw new Error('Refusing: SUPABASE_URL is not staging');
if (!secret) throw new Error('BOUNTY_SHOAL_POOL_SECRET missing from .env');

const results = [];
const check = (name, ok, info) => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info === undefined ? '' : `  (${info})`}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = createServer((req, res) => {
  const file = resolveFile(dist, req.url || '/', isNavigationRequest(req));
  if (!file) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': mimeFor(file) }).end(readFileSync(file));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://localhost:${server.address().port}`;

async function api(role, slot) {
  const { email } = poolAccount(role, slot);
  const client = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, { auth: { persistSession: false } });
  const { data, error } = await client.auth.signInWithPassword({ email, password: derivePassword(secret, email) });
  if (error) throw new Error(`sign-in ${email}: ${error.message}`);
  return { client, id: data.user.id };
}

const browser = await chromium.launch();
/** Opens the app signed in as a pool account, on the feed. `prefs` seeds AsyncStorage. */
async function open(label, role, slot, prefs = {}) {
  const { email } = poolAccount(role, slot);
  const context = await browser.newContext({ viewport: { width: 402, height: 874 } });
  await context.addInitScript(p => {
    for (const [k, v] of Object.entries(p)) if (localStorage.getItem(k) === null) localStorage.setItem(k, v);
  }, prefs);
  // setOffline() alone leaves an open WebSocket alive in Chromium, so events are
  // only held back, not missed. Proxying the socket lets the test really cut it.
  const net = { down: false, sockets: new Set(), opened: 0, frames: 0 };
  await context.routeWebSocket(/\/realtime\/v1\//, ws => {
    if (net.down) return void ws.close({ code: 4000, reason: 'test: offline' });
    const upstream = ws.connectToServer();
    net.opened += 1;
    net.sockets.add(ws);
    upstream.onMessage(m => {
      net.frames += 1;
      ws.send(m);
    });
    ws.onClose(() => {
      net.sockets.delete(ws);
      void upstream.close();
    });
  });
  net.set = async down => {
    net.down = down;
    if (down) for (const ws of [...net.sockets]) await ws.close({ code: 4000, reason: 'test: offline' });
    if (down) net.sockets.clear();
    await context.setOffline(down);
  };
  // On web the feed's pager uses CSS scroll-snap, and a browser re-snaps to the
  // same card when a row is added above it, so the new one lands a page up. A
  // native list keeps its offset (no maintainVisibleContentPosition here), so at
  // the top it should show the new first row. Turn the web-only behaviour off.
  await context.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = '* { overflow-anchor: none !important; scroll-snap-type: none !important; }';
      document.head.append(style);
    });
  });
  const page = await context.newPage();
  const hosts = new Set();
  page.on('request', r => r.url().includes('.supabase.co') && hosts.add(new URL(r.url()).origin));
  await page.goto(`${base}/auth/sign-in-form`);
  await page.getByPlaceholder('you@example.com').fill(email);
  await page.getByPlaceholder('Password').fill(derivePassword(secret, email));
  await page.getByLabel('Sign in', { exact: true }).first().click();
  await page.waitForURL(u => !/auth/.test(u.pathname), { timeout: 40000 });
  await page.waitForTimeout(6000);
  for (const name of [/^not now$/i, /^skip$/i, /^maybe later$/i])
    await page.getByText(name).first().click({ timeout: 800 }).catch(() => {});
  const others = [...hosts].filter(h => h !== STAGING);
  if (!hosts.has(STAGING) || others.length) throw new Error(`${label}: app talked to ${[...hosts].join(', ')}`);
  return { label, page, context, net, shot: n => (shots ? page.screenshot({ path: join(shots, `${label}-${n}.png`) }) : null) };
}

const created = [];
const tag = Date.now().toString(36).slice(-5);
async function post(u, title) {
  const at = Date.now();
  const { data, error } = await u.client.from('bounties').insert({
    title, description: 'QA marketplace sync check on staging. Proofread a 300-word paragraph and return it with tracked changes. Not a real task.',
    amount: 5, is_for_honor: false, work_type: 'online', location: 'Online', poster_id: u.id, user_id: u.id, status: 'open',
  }).select('id, is_test').single();
  if (error) throw new Error(error.message);
  created.push({ u, id: data.id });
  return { ...data, at };
}
const visible = (d, text) => d.page.getByText(text, { exact: false }).first();
/** Rendered in the list, and separately whether it is inside the viewport (Playwright's "visible" is only the former). */
async function appears(d, text, since, name) {
  const ok = await visible(d, text).waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false);
  const ms = Date.now() - since;
  await sleep(600);
  const where = ok ? await visible(d, text).evaluate(el => {
    const r = el.getBoundingClientRect();
    return { top: Math.round(r.top), inView: r.top >= 0 && r.bottom <= window.innerHeight };
  }) : null;
  check(name, ok && where.inView, ok ? `${ms} ms after the write was sent${where.inView ? '' : `, but off screen at y=${where.top}`}` : 'not there after 10 s');
}
async function disappears(d, text, since, name) {
  const ok = await visible(d, text).waitFor({ state: 'hidden', timeout: 10000 }).then(() => true, () => false);
  check(name, ok, ok ? `gone ${Date.now() - since} ms after the write was sent` : 'still there after 10 s');
}

let crashed = null;
try {
  const A = await api('poster', 21); // normal poster
  const T = await api('poster', 9); // team (is_internal) poster
  const hunter = await api('hunter', 22);
  const normal = await open('normal-viewer', 'hunter', 21);
  const team = await open('team-viewer', 'hunter', 9);
  const teamOff = await open('team-viewer-off', 'hunter', 8, { 'BE:showTestBounties': 'false' });

  console.log('\n# The reported case: one team account posts, another has the feed open');
  const t = `Sync team ${tag}`;
  const t1 = await post(T, t);
  check('the server marks it is_test', t1.is_test);
  await appears(team, t, t1.at, 'team viewer sees it live');
  await team.shot('live');
  check('normal viewer never sees it', !(await visible(normal, t).isVisible()));
  check('team viewer with test bounties off does not see it', !(await visible(teamOff, t).isVisible()));
  await teamOff.page.reload();
  await teamOff.page.waitForTimeout(8000);
  check('...not even after a full reload (the bug as reported)', !(await visible(teamOff, t).isVisible()));

  console.log('\n# A normal account posts');
  const n = `Sync post ${tag}`;
  const n1 = await post(A, n);
  await Promise.all([
    appears(normal, n, n1.at, 'normal viewer sees it live'),
    appears(team, n, n1.at, 'team viewer sees it live'),
  ]);
  await normal.shot('live');
  check('shown once', (await normal.page.getByText(n).count()) >= 1 && (await normal.page.getByText(n).filter({ visible: true }).count()) === 1);

  let at = Date.now();
  const edited = `Sync edited ${tag}`;
  await A.client.from('bounties').update({ title: edited }).eq('id', n1.id);
  await appears(normal, edited, at, 'an edit shows live');

  console.log('\n# Offline, then back');
  const socketsBefore = normal.net.opened;
  await normal.net.set(true);
  const framesAtDrop = normal.net.frames;
  await sleep(1500);
  const m = `Sync missed ${tag}`;
  const m1 = await post(A, m);
  await sleep(1500);
  check('not visible while offline, and no realtime message got through', !(await visible(normal, m).isVisible()) && normal.net.frames === framesAtDrop);
  at = Date.now();
  await normal.net.set(false);
  const ok = await visible(normal, m).waitFor({ state: 'visible', timeout: 60000 }).then(() => true, () => false);
  check('appears by itself after reconnecting', ok, ok ? `${Date.now() - at} ms after the network came back` : 'never');
  check('on a new socket', normal.net.opened > socketsBefore, `${socketsBefore} -> ${normal.net.opened}`);

  console.log('\n# Claimed, and cancelled');
  const app = await hunter.client.from('bounty_requests').insert({ bounty_id: n1.id, hunter_id: hunter.id, poster_id: A.id, status: 'pending' }).select('id').single();
  at = Date.now();
  const acc = await A.client.rpc('fn_accept_bounty_request', { p_request_id: app.data?.id });
  check('claimed', !acc.error, acc.error?.message);
  await disappears(normal, edited, at, 'the claimed bounty leaves the feed');
  at = Date.now();
  await A.client.from('bounties').update({ status: 'cancelled' }).eq('id', m1.id);
  await disappears(normal, m, at, 'the cancelled bounty leaves the feed');
} catch (e) {
  crashed = e;
  console.error(`CRASH ${e.message}`);
  for (const c of browser.contexts())
    for (const p of c.pages()) if (shots) await p.screenshot({ path: join(shots, `crash-${Date.now()}.png`) }).catch(() => {});
}
for (const { u, id } of created) {
  const { data } = await u.client.from('bounties').select('status').eq('id', id).maybeSingle();
  if (data?.status === 'open') await u.client.from('bounties').update({ status: 'cancelled' }).eq('id', id);
}
await browser.close();
server.close();
const failed = results.filter(r => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed || crashed ? 1 : 0);
