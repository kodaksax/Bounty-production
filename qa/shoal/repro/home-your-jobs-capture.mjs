#!/usr/bin/env node
/**
 * Home "Your jobs" and the job page header at large text
 * (feat/home-your-jobs-large-text): staging screenshots at 390x844 and at
 * "200% text" (approximated, as in the Whole-Job Test, by a 195x422 CSS px
 * viewport at device scale 2).
 *
 *   poster 11 has 10 jobs on staging (read 2026-11-29): one open with three
 *   offers ("Remove old furniture from my garage", the audit's "Remov…"),
 *   two with work waiting for review, hired jobs, one finished on 11-25 and
 *   one cancelled on 11-29.
 *
 * Read-only: it opens screens and never taps an action. Needs the static
 * export of the staging build on localhost
 * (node qa/shoal/bin/serve.mjs --port 8090 --app-env staging) and
 * BOUNTY_SHOAL_POOL_SECRET.
 *
 *   node qa/shoal/repro/home-your-jobs-capture.mjs <out dir>
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { derivePassword, poolAccount, requirePoolSecret } from '../bin/lib/accounts.mjs';

const BASE = process.env.BOUNTY_SHOAL_URL || 'http://localhost:8090';
if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
  throw new Error('Refusing to run against ' + BASE + ': local staging build only.');
}
const out = process.argv[2] || 'qa/shoal/artifacts/home-your-jobs';
mkdirSync(out, { recursive: true });
const secret = requirePoolSecret();

// Staging ids (read 2026-11-29).
const FURNITURE = '55e8fa8d-78f9-4958-b1f0-147ea4bd07ef'; // open, 3 offers
const DRY_CLEANING = '66051927-f9e9-496e-9ea9-f8bf79ad1d38'; // work sent, waiting for review
const HIRED = 'd6574c10-bfdb-4371-bcdf-fe93baa1538c'; // hired: "Message …" is the next step

const SIZES = [
  { tag: '390', viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 },
  { tag: '200pct', viewport: { width: 195, height: 422 }, deviceScaleFactor: 2 },
];

const SCREENS = [
  { name: 'home', url: '/tabs/bounty-app', wait: 6000, scrolls: 2 },
  { name: 'job-offers', url: `/postings/${FURNITURE}`, wait: 5000 },
  { name: 'job-review', url: `/postings/${DRY_CLEANING}`, wait: 5000 },
  { name: 'job-hired', url: `/postings/${HIRED}`, wait: 5000 },
];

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

/**
 * What the audit counted: text under 14px, buttons under 48px tall, text cut
 * off with an ellipsis, and anything drawn past the screen's right edge or
 * spilling out of its button.
 */
async function measure(page) {
  return page.evaluate(() => {
    const res = [];
    const vw = document.documentElement.clientWidth;
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      // Only what is on this screen: the other tabs stay mounted beside it.
      if (r.left >= vw || r.right <= 0 || r.top >= window.innerHeight || r.bottom <= 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.opacity === '0') continue;
      const fs = parseFloat(cs.fontSize);
      const text = (el.childElementCount === 0 ? el.textContent : '').trim();
      if (text && fs < 14) res.push(`small ${fs}px: ${text.slice(0, 60)}`);
      if (el.getAttribute('role') === 'button' && r.height < 48) res.push(`target ${Math.round(r.height)}px: ${el.textContent.trim().slice(0, 60)}`);
      if (text && el.scrollWidth > el.clientWidth + 1 && cs.textOverflow === 'ellipsis') res.push(`truncated: ${text.slice(0, 60)}`);
      if (text && (el.scrollHeight > el.clientHeight + 2) && /-webkit-box/.test(cs.display)) res.push(`clamped: ${text.slice(0, 60)}`);
      if (r.right > vw + 1 && r.left < vw && (text || el.getAttribute('role') === 'button')) res.push(`off-screen right (${Math.round(r.right)}>${vw}): ${el.textContent.trim().slice(0, 40)}`);
      if (el.getAttribute('role') === 'button') {
        for (const child of el.querySelectorAll('*')) {
          const c = child.getBoundingClientRect();
          if (c.width && (c.right > r.right + 1 || c.left < r.left - 1)) {
            res.push(`spills out of button "${el.textContent.trim().slice(0, 30)}"`);
            break;
          }
        }
      }
    }
    return [...new Set(res)].slice(0, 60);
  });
}

const log = [];
const browser = await chromium.launch();
try {
  for (const size of SIZES) {
    const context = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor });
    const page = await context.newPage();
    const errors = [];
    page.on('console', (m) => {
      if (m.type() === 'error' && !/ExpoNotifications|SecureStore|StripeSdk|window is not defined/.test(m.text())) errors.push(m.text().slice(0, 200));
    });
    await signIn(page, 'poster', 11);
    for (const s of SCREENS) {
      await page.goto(BASE + s.url, { waitUntil: 'networkidle' });
      await page.waitForTimeout(s.wait);
      await dismissSheets(page);
      const file = `${s.name}-${size.tag}.png`;
      await page.screenshot({ path: path.join(out, file) });
      log.push({ file, url: page.url().replace(BASE, ''), issues: await measure(page) });
      // Home: the rest of "Your jobs", a screen at a time.
      for (let i = 1; i <= (s.scrolls ?? 0); i++) {
        await page.mouse.move(size.viewport.width / 2, size.viewport.height / 3);
        await page.mouse.wheel(0, size.viewport.height * 0.7);
        await page.waitForTimeout(900);
        const more = `${s.name}-${size.tag}-scroll${i}.png`;
        await page.screenshot({ path: path.join(out, more) });
        log.push({ file: more });
      }
    }
    log.push({ size: size.tag, consoleErrors: errors.slice(0, 10) });
    await context.close();
  }
} finally {
  await browser.close();
  writeFileSync(path.join(out, 'capture-log.json'), JSON.stringify(log, null, 2));
}
console.log(`wrote ${log.length} entries to ${out}`);
