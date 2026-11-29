#!/usr/bin/env node
/**
 * Single job stage (refactor/single-job-stage): staging screenshots of the
 * same jobs on My Jobs, the job page and the job chat, from both sides, at
 * 390x844 and at "200% text" (approximated, as in the Whole-Job Test, by a
 * 195x422 CSS px viewport at device scale 2).
 *
 *   poster 11 + hunter 12 share the seeded jobs from PR #1024:
 *     6834c03c hired-silent, d6574c10 hired-now, 92cb5875 finished.
 *
 * Read-only: it opens screens and never taps an action. Needs the static
 * export of the staging build on localhost
 * (node qa/shoal/bin/serve.mjs --port 8090 --app-env staging) and
 * BOUNTY_SHOAL_POOL_SECRET.
 *
 *   node qa/shoal/repro/single-job-stage-capture.mjs <out dir>
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { derivePassword, poolAccount, requirePoolSecret } from '../bin/lib/accounts.mjs';

const BASE = process.env.BOUNTY_SHOAL_URL || 'http://localhost:8090';
if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
  throw new Error('Refusing to run against ' + BASE + ': local staging build only.');
}
const out = process.argv[2] || 'qa/shoal/artifacts/single-job-stage';
mkdirSync(out, { recursive: true });
const secret = requirePoolSecret();

// Staging ids (read 2026-11-29).
const HUNTER_12 = '936e5a00-0ef4-4a7c-b3c6-023d21046ce4';
const SILENT = '6834c03c-95ac-4272-bf1c-47b4ac8f942d';
const HIRED = 'd6574c10-bfdb-4371-bcdf-fe93baa1538c';

const SIZES = [
  { tag: '390', viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 },
  { tag: '200pct', viewport: { width: 195, height: 422 }, deviceScaleFactor: 2 },
];

const SCREENS = {
  poster: [
    { name: 'poster-my-jobs', url: '/tabs/bounty-app?tab=messages&initialTab=myPostings', wait: 2500 },
    { name: 'poster-job-silent', url: `/postings/${SILENT}`, wait: 4000 },
    { name: 'poster-chat-silent', url: `/tabs/bounty-thread/${SILENT}?role=poster&with=${HUNTER_12}`, wait: 4000 },
    { name: 'poster-job-hired', url: `/postings/${HIRED}`, wait: 4000 },
  ],
  hunter: [
    { name: 'helper-my-jobs', url: '/tabs/bounty-app?tab=messages&initialTab=inProgress', wait: 2500 },
    { name: 'helper-job-silent', url: `/in-progress/${SILENT}/hunter`, wait: 5000 },
    { name: 'helper-chat-silent', url: `/tabs/bounty-thread/${SILENT}?role=hunter`, wait: 4000 },
  ],
};

async function dismissSheets(page) {
  for (const re of [/^Not now$/, /^Later$/]) {
    const b = page.getByText(re).first();
    if (await b.isVisible().catch(() => false)) {
      await b.click().catch(() => {});
      await page.waitForTimeout(600);
    }
  }
}

async function signIn(page, role, slot) {
  const account = poolAccount(role, slot);
  await page.goto(BASE + '/auth/sign-in-form', { waitUntil: 'networkidle' });
  await page.locator('input').nth(0).fill(account.email);
  await page.locator('input[type="password"]').first().fill(derivePassword(secret, account.email));
  await page.getByRole('button', { name: /^sign in$/i }).first().click();
  await page.waitForURL(/\/tabs\//, { timeout: 45000 });
  await page.waitForTimeout(3000);
}

/** Text under 14px and buttons under 48px tall, so the report can say so. */
async function measure(page) {
  return page.evaluate(() => {
    const res = [];
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const fs = parseFloat(getComputedStyle(el).fontSize);
      const text = (el.childElementCount === 0 ? el.textContent : '').trim();
      if (text && fs < 14) res.push(`small ${fs}px: ${text.slice(0, 60)}`);
      if (el.getAttribute('role') === 'button' && r.height < 48) res.push(`target ${Math.round(r.height)}px: ${el.textContent.trim().slice(0, 60)}`);
    }
    return [...new Set(res)].slice(0, 40);
  });
}

const log = [];
const browser = await chromium.launch();
try {
  for (const [role, slot] of [['poster', 11], ['hunter', 12]]) {
    for (const size of SIZES) {
      const context = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor });
      const page = await context.newPage();
      const errors = [];
      page.on('console', (m) => {
        if (m.type() === 'error' && !/ExpoNotifications|SecureStore|StripeSdk|window is not defined/.test(m.text())) errors.push(m.text().slice(0, 200));
      });
      await signIn(page, role, slot);
      for (const s of SCREENS[role]) {
        await page.goto(BASE + s.url, { waitUntil: 'networkidle' });
        await page.waitForTimeout(s.wait);
        await dismissSheets(page);
        const file = `${s.name}-${size.tag}.png`;
        await page.screenshot({ path: path.join(out, file) });
        const stageLine = await page.locator('[data-testid="thread-stage-line"]').first().textContent().catch(() => null);
        log.push({ file, url: page.url().replace(BASE, ''), stageLine, issues: await measure(page) });
      }
      log.push({ role, size: size.tag, consoleErrors: errors.slice(0, 10) });
      await context.close();
    }
  }
} finally {
  await browser.close();
  writeFileSync(path.join(out, 'capture-log.json'), JSON.stringify(log, null, 2));
}
console.log(`wrote ${log.length} entries to ${out}`);
