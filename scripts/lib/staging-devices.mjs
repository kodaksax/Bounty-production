/**
 * Real staging accounts in real browsers, for the two-device sync scripts.
 * Reads --dist and --shots from the command line of the script that imports it.
 * Refuses any Supabase project but staging. `finish` cancels what was posted.
 */
import { createServer } from 'node:http';
import { readFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { derivePassword, poolAccount } from '../../qa/shoal/bin/lib/accounts.mjs';
import { isNavigationRequest, mimeFor, resolveFile } from '../../qa/shoal/bin/lib/static-server.mjs';

const require = createRequire(import.meta.url);
const { createClient } = require('@supabase/supabase-js');
const { chromium } = require('playwright');

const arg = name => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : null;
};
const dist = arg('dist');
export const shots = arg('shots');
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

export const results = [];
export const check = (name, ok, info) => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info === undefined ? '' : `  (${info})`}`);
};
export const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = createServer((req, res) => {
  const file = resolveFile(dist, req.url || '/', isNavigationRequest(req));
  if (!file) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': mimeFor(file) }).end(readFileSync(file));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
export const base = `http://localhost:${server.address().port}`;

export async function api(role, slot) {
  const { email } = poolAccount(role, slot);
  const client = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, { auth: { persistSession: false } });
  const { data, error } = await client.auth.signInWithPassword({ email, password: derivePassword(secret, email) });
  if (error) throw new Error(`sign-in ${email}: ${error.message}`);
  return { client, id: data.user.id };
}

const browser = await chromium.launch();
/** Opens the app signed in as a pool account, on the feed. `prefs` seeds AsyncStorage. */
export async function open(label, role, slot, prefs = {}, contextOptions = {}) {
  const { email } = poolAccount(role, slot);
  const context = await browser.newContext({ viewport: { width: 402, height: 874 }, ...contextOptions });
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

export const created = [];
export const tag = Date.now().toString(36).slice(-5);
export async function post(u, title, over = {}) {
  const at = Date.now();
  const { data, error } = await u.client.from('bounties').insert({
    title, description: 'QA marketplace sync check on staging. Proofread a 300-word paragraph and return it with tracked changes. Not a real task.',
    amount: 5, is_for_honor: false, work_type: 'online', location: 'Online', poster_id: u.id, user_id: u.id, status: 'open', ...over,
  }).select('id, is_test').single();
  if (error) throw new Error(error.message);
  created.push({ u, id: data.id });
  return { ...data, at };
}
export const visible = (d, text) => d.page.getByText(text, { exact: false }).first();
/** Rendered in the list, and separately whether it is inside the viewport (Playwright's "visible" is only the former). */
export async function appears(d, text, since, name) {
  const ok = await visible(d, text).waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false);
  const ms = Date.now() - since;
  await sleep(600);
  const where = ok ? await visible(d, text).evaluate(el => {
    const r = el.getBoundingClientRect();
    return { top: Math.round(r.top), inView: r.top >= 0 && r.bottom <= window.innerHeight };
  }) : null;
  check(name, ok && where.inView, ok ? `${ms} ms after the write was sent${where.inView ? '' : `, but off screen at y=${where.top}`}` : 'not there after 10 s');
}
export async function disappears(d, text, since, name) {
  const ok = await visible(d, text).waitFor({ state: 'hidden', timeout: 10000 }).then(() => true, () => false);
  check(name, ok, ok ? `gone ${Date.now() - since} ms after the write was sent` : 'still there after 10 s');
}

/** Screenshots after a crash, cleanup, the tally, and the exit code. */
export async function finish(crashed) {
  if (crashed) {
    console.error(`CRASH ${crashed.stack ?? crashed}`);
    for (const c of browser.contexts())
      for (const p of c.pages())
        if (shots) await p.screenshot({ path: join(shots, `crash-${Date.now()}.png`) }).catch(() => {});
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
}
