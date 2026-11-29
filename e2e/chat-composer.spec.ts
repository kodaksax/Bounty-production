import { createHmac } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * Web regression test for the job chat's text box (Whole-Job Test E2E-03).
 *
 * On web, the frosted BlurView inside the composer pill (StyleSheet.absoluteFill,
 * backdrop-filter) was painted on top of the <textarea>: react-native-web gives
 * View and Text `position: relative`, but not TextInput. A positioned element paints
 * above a non-positioned one whatever their DOM order, so the blur covered the text
 * box, blurred its placeholder and took every click. The job page's "Message X"
 * opens that composer (app/tabs/chat-detail-screen.tsx). The Messages list sends
 * 1:1 rows to /tabs/messenger/user/[userId] (FullChatDetailScreen), which has no
 * blur, so helpers who came that way could type.
 *
 * Both paths: open the thread, check nothing covers the text box (also with the blur
 * made hit-testable, which shows paint order, not just pointer-events), type, see the
 * typed text, send, and see the message in the thread.
 *
 * STAGING ONLY, and it writes: each test sends one chat message, from a Shoal pool
 * poster to the helper on an already-hired staging job. It never touches money.
 * It runs only when BOUNTY_SHOAL_POOL_SECRET is set, against a local server whose
 * bundle points at staging. Any request to the production project is aborted, and
 * the test fails if the page never talked to staging.
 *
 * Run:
 *   1. Serve a staging web export on :8090. Export every EXPO_PUBLIC_* from
 *      .env.staging into the shell first (expo export otherwise loads
 *      .env.production), then: node qa/shoal/bin/serve.mjs --port 8090 --app-env staging
 *   2. PLAYWRIGHT_BASE_URL=http://localhost:8090 DOTENV_CONFIG_PATH=.env \
 *        node -r dotenv/config node_modules/@playwright/test/cli.js test e2e/chat-composer.spec.ts
 *   PLAYWRIGHT_BASE_URL stops playwright.config.ts from booting its own server.
 *
 * Fixture (override with env): poster pool slot 12 and its hired job
 * "[shoal] s12 Remove old furniture" (helper shoal_hunter_02).
 */

const STAGING_REF = 'gwumwpoomwvkjyibdmpj';
const PRODUCTION_REF = 'xwlwqzzphmmhghiqvkeu';

const secret = process.env.BOUNTY_SHOAL_POOL_SECRET;
const posterSlot = String(process.env.E2E_CHAT_POSTER_SLOT ?? '12').padStart(2, '0');
const posterEmail = `qa+shoal-poster-${posterSlot}@bountyfinder.test`;
const bountyId = process.env.E2E_CHAT_BOUNTY_ID ?? 'f10c323f-66d5-420f-8b26-cc6b620b8ce2';
const helperName = process.env.E2E_CHAT_HELPER_NAME ?? 'shoal_hunter_02';

/** Same derivation as qa/shoal/bin/lib/accounts.mjs derivePassword. */
function poolPassword(email: string): string {
  return 'Sh0al!' + createHmac('sha256', secret as string).update(email).digest('base64url').slice(0, 26);
}

test.describe('job chat composer (web)', () => {
  test.skip(!secret, 'BOUNTY_SHOAL_POOL_SECRET not set: this test signs in to staging.');
  test.use({ viewport: { width: 390, height: 844 } });
  test.setTimeout(240_000);

  let talkedToStaging = false;

  test.beforeEach(async ({ page, baseURL }) => {
    expect(baseURL, 'only a locally served bundle').toMatch(/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/);
    await page.route(`**/*${PRODUCTION_REF}*/**`, (route) => route.abort());
    page.on('request', (req) => {
      if (req.url().includes(STAGING_REF)) talkedToStaging = true;
    });
    await signIn(page);
    expect(talkedToStaging, 'the bundle must point at the staging Supabase project').toBe(true);
  });

  test('from the job page ("Message <helper>")', async ({ page }) => {
    await page.goto(`/postings/${bountyId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await dismissSheets(page);
    const messageButton = page.getByRole('button', { name: /^Message\b/ }).first();
    await expect(messageButton).toBeVisible({ timeout: 30_000 });
    await messageButton.click();
    await page.waitForURL(/\/tabs\/bounty-thread\//);

    await typeAndSend(page, 'job page');
  });

  test('from the Messages list', async ({ page }) => {
    await page.goto('/tabs/messenger', { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await dismissSheets(page);
    const row = page.getByText(helperName, { exact: false }).first();
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.click();
    await page.waitForURL(/\/tabs\/messenger\/user\//);

    await typeAndSend(page, 'messages list');
  });
});

async function signIn(page: Page) {
  await page.goto('/auth/sign-in-form', { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await page.locator('input[type="password"]').first().waitFor({ timeout: 60_000 });
  await page.locator('input').first().fill(posterEmail);
  await page.locator('input[type="password"]').first().fill(poolPassword(posterEmail));
  await page.getByRole('button', { name: /^sign in$/i }).first().click();
  await page.waitForURL(/\/tabs\//, { timeout: 45_000 });
}

async function dismissSheets(page: Page) {
  // The feed's "See what's near you" sheet and similar prompts take focus.
  await page.waitForTimeout(2_500);
  for (const label of [/^Not now$/, /^Later$/]) {
    const button = page.getByText(label).first();
    if (await button.isVisible().catch(() => false)) await button.click().catch(() => {});
  }
}

async function typeAndSend(page: Page, path: string) {
  const composer = page.getByLabel('Message input field');
  await expect(composer).toBeVisible({ timeout: 30_000 });

  await expectNothingCovers(composer);

  // Letters only: a run of digits reads as a phone number to the chat's
  // off-platform check, which then holds the send behind "Keep this job protected".
  const marker = Date.now().toString(36).replace(/\d/g, (d) => 'abcdefghij'[Number(d)]);
  const text = `Checking the chat box from the ${path}, ref ${marker}`;
  await composer.click();
  await page.keyboard.type(text);
  await expect(composer).toHaveValue(text);

  // The bubble shows optimistically before the server answers, so wait for the
  // insert itself to succeed (lib/services/supabase-messaging.ts inserts into
  // messages). Otherwise the browser can close with the request in flight and
  // the test passes on a message that was never stored.
  const inserted = page.waitForResponse(
    (res) => res.url().includes('/rest/v1/messages') && res.request().method() === 'POST',
    { timeout: 20_000 },
  );
  await page.getByRole('button', { name: 'Send message' }).click();
  const response = await inserted;
  expect(response.status(), 'message insert status').toBeLessThan(300);
  expect(response.request().postData() ?? '', 'the typed text is what was sent').toContain(text);
  await expect(composer).toHaveValue('');
  await expect(page.getByText(text, { exact: true })).toBeVisible({ timeout: 15_000 });
}

/**
 * The text box is the top element at its own centre, both as the page is (what a tap
 * reaches) and with every backdrop-filter layer made hit-testable (what is painted on
 * top). The second check is what catches a blur that no longer takes clicks but still
 * sits over, and blurs, the placeholder and the typed text.
 */
async function expectNothingCovers(composer: Locator) {
  const result = await composer.evaluate((input) => {
    const r = input.getBoundingClientRect();
    const x = r.left + Math.min(24, r.width / 2);
    const y = r.top + r.height / 2;
    const describe = (el: Element | null) =>
      el ? `${el.tagName.toLowerCase()}${el.getAttribute('aria-label') ? `[${el.getAttribute('aria-label')}]` : ''}` +
        ` backdrop-filter=${getComputedStyle(el).backdropFilter}` : 'nothing';
    const isInput = (el: Element | null) => !!el && (el === input || input.contains(el));

    const asIs = document.elementFromPoint(x, y);

    const blurs = Array.from(document.querySelectorAll<HTMLElement>('body *')).filter((el) => {
      const f = getComputedStyle(el).backdropFilter;
      if (!f || f === 'none') return false;
      const b = el.getBoundingClientRect();
      return b.left <= x && b.right >= x && b.top <= y && b.bottom >= y;
    });
    const saved = blurs.map((el) => el.style.pointerEvents);
    blurs.forEach((el) => el.style.setProperty('pointer-events', 'auto', 'important'));
    const painted = document.elementFromPoint(x, y);
    blurs.forEach((el, i) => {
      el.style.removeProperty('pointer-events');
      if (saved[i]) el.style.pointerEvents = saved[i];
    });

    return {
      tapReachesInput: isInput(asIs),
      tapHits: describe(asIs),
      inputPaintedOnTop: isInput(painted),
      paintedOnTop: describe(painted),
      blursUnderPoint: blurs.length,
    };
  });

  expect(result.tapReachesInput, `a tap on the text box lands on: ${result.tapHits}`).toBe(true);
  expect(result.inputPaintedOnTop, `painted over the text box: ${result.paintedOnTop}`).toBe(true);
}
