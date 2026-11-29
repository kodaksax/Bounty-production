#!/usr/bin/env node
/**
 * Thread per job: staging screenshots of the job thread and the combined Chat
 * view, at 390x844 and at "200% text" (approximated, as in the Whole-Job Test,
 * by a 195x422 CSS px viewport at device scale 2).
 *
 *   hunter 16 + poster 08 share 2 live jobs (tap, dry cleaning):
 *     - the tap job's thread, with "Your other job with …"
 *     - the combined view: "Choose which job this is about", then the
 *       "Which job is this about?" question after typing and pressing Send
 *   hunter 01 + poster 12 share 1 live job (dry cleaning):
 *     - the combined view: "About: [job]"
 *
 * Read-only: it never picks a job in the question, so no message is sent.
 * Needs the static export of the staging build on localhost
 * (node qa/shoal/bin/serve.mjs --port 8090 --app-env staging) and
 * BOUNTY_SHOAL_POOL_SECRET.
 *
 *   node qa/shoal/repro/thread-per-job-capture.mjs <out dir>
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { derivePassword, poolAccount, requirePoolSecret } from '../bin/lib/accounts.mjs';

const BASE = process.env.BOUNTY_SHOAL_URL || 'http://localhost:8090';
if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
  throw new Error('Refusing to run against ' + BASE + ': local staging build only.');
}
const out = process.argv[2] || 'qa/shoal/artifacts/thread-per-job';
mkdirSync(out, { recursive: true });
const secret = requirePoolSecret();

// Staging ids (read 2026-11-28).
const POSTER_08 = '3f9d20d0-f539-42c4-96d2-e5ee2ffb2de6';
const POSTER_12 = '07536667-6e1e-4a91-9fb2-2274ec5a4e01';
const S08_TAP = 'a1a71fac-460b-4305-b0f2-4b456d8c204a';

const SIZES = [
  { tag: '390', viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 },
  { tag: '200pct', viewport: { width: 195, height: 422 }, deviceScaleFactor: 2 },
];

async function dismissSheets(page) {
  for (const re of [/^Not now$/, /^Later$/]) {
    const b = page.getByText(re).first();
    if (await b.isVisible().catch(() => false)) {
      // Never the job question's "Not now": only sheets outside the chat.
      const inPicker = await b.evaluate((el) => !!el.closest('[data-testid="chat-which-job"]')).catch(() => false);
      if (!inPicker) {
        await b.click().catch(() => {});
        await page.waitForTimeout(600);
      }
    }
  }
}

async function signIn(page, slot) {
  const account = poolAccount('hunter', slot);
  await page.goto(BASE + '/auth/sign-in-form', { waitUntil: 'networkidle' });
  await page.locator('input').nth(0).fill(account.email);
  await page.locator('input[type="password"]').first().fill(derivePassword(secret, account.email));
  await page.getByRole('button', { name: /^sign in$/i }).first().click();
  await page.waitForURL(/\/tabs\//, { timeout: 45000 });
  await page.waitForTimeout(3000);
}

const log = [];
async function shot(page, size, name) {
  await page.waitForTimeout(1200);
  const file = `${name}-${size.tag}.png`;
  await page.screenshot({ path: path.join(out, file) });
  const small = await page.evaluate(() => {
    const res = [];
    for (const el of document.querySelectorAll('[data-testid^="chat-job"], [data-testid="thread-other-jobs"] *')) {
      const r = el.getBoundingClientRect();
      const fs = parseFloat(getComputedStyle(el).fontSize);
      if (el.childElementCount === 0 && el.textContent.trim() && fs < 14) res.push(`${el.textContent.trim()} (${fs}px)`);
      if (el.getAttribute('role') === 'button' && r.height > 0 && r.height < 48) res.push(`target ${Math.round(r.height)}px: ${el.textContent.trim()}`);
    }
    return res;
  });
  log.push({ file, url: new URL(page.url()).pathname, small });
  console.log('  ' + file + (small.length ? '  !! ' + small.join('; ') : ''));
}

const browser = await chromium.launch();
try {
  for (const size of SIZES) {
    // Helper 16: two live jobs with poster 08.
    {
      const ctx = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor });
      const page = await ctx.newPage();
      await signIn(page, 16);

      await page.goto(`${BASE}/tabs/bounty-thread/${S08_TAP}?role=hunter`, { waitUntil: 'networkidle' });
      await dismissSheets(page);
      await page.waitForSelector('[data-testid="thread-other-jobs"]', { timeout: 30000 });
      await shot(page, size, '01-job-thread-other-job-link');

      await page.goto(`${BASE}/tabs/messenger/user/${POSTER_08}`, { waitUntil: 'networkidle' });
      await dismissSheets(page);
      await page.waitForSelector('[data-testid="chat-job-chip"]', { timeout: 30000 });
      await shot(page, size, '02-combined-2-live-chip');

      await page.getByLabel('Message input field').fill('I fixed the tap this morning');
      await page.getByLabel('Send message').click();
      await page.waitForSelector('[data-testid="chat-which-job"]', { timeout: 10000 });
      await shot(page, size, '03-combined-2-live-which-job');
      await ctx.close();
    }
    // Helper 01: one live job with poster 12.
    {
      const ctx = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor });
      const page = await ctx.newPage();
      await signIn(page, 1);
      await page.goto(`${BASE}/tabs/messenger/user/${POSTER_12}`, { waitUntil: 'networkidle' });
      await dismissSheets(page);
      await page.waitForSelector('[data-testid="chat-job-chip"]', { timeout: 30000 });
      await shot(page, size, '04-combined-1-live-about');
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  writeFileSync(path.join(out, 'capture-log.json'), JSON.stringify(log, null, 2));
}
