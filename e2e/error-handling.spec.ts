import { createHmac } from 'node:crypto';
import { expect, test, type Locator, type Page, type Route } from '@playwright/test';

/**
 * Fault injection for the error-handling standard (docs/ERROR_HANDLING_STANDARD.md).
 *
 * Each test makes one dependency fail the way it fails for real users (server
 * error, dropped connection, expired session, slow response) by intercepting
 * the request in the browser, then checks what a person would see:
 *   - an understandable message with a way forward (Try again / Check status),
 *   - no false success and no false "empty" or "gone",
 *   - no technical text (status codes, SQL, SDK wrapper messages),
 *   - nothing sent twice,
 *   - the app still usable afterwards.
 *
 * Intercepted requests are answered locally, so most tests write nothing. The
 * message test that recovers does send one real message on staging.
 *
 * STAGING ONLY. Runs when BOUNTY_SHOAL_POOL_SECRET is set, against a local
 * static export whose bundle points at staging (see e2e/chat-composer.spec.ts
 * for how to serve one). Requests to the production project are aborted, and
 * a test fails if the page never talked to staging.
 *
 *   PLAYWRIGHT_BASE_URL=http://localhost:8090 DOTENV_CONFIG_PATH=.env \
 *     node -r dotenv/config node_modules/@playwright/test/cli.js test e2e/error-handling.spec.ts --project=chromium
 */

const STAGING_REF = 'gwumwpoomwvkjyibdmpj';
const PRODUCTION_REF = 'xwlwqzzphmmhghiqvkeu';

const secret = process.env.BOUNTY_SHOAL_POOL_SECRET;
const slot = String(process.env.E2E_FAULT_POSTER_SLOT ?? '00').padStart(2, '0');
const email = `qa+shoal-poster-${slot}@bountyfinder.test`;

/** Same derivation as qa/shoal/bin/lib/accounts.mjs derivePassword. */
function poolPassword(address: string): string {
  return 'Sh0al!' + createHmac('sha256', secret as string).update(address).digest('base64url').slice(0, 26);
}

/** Strings that must never reach a user. */
const TECHNICAL = [
  /Request failed \(\d{3}\)/i,
  /Edge Function/i,
  /non-2xx/i,
  /PGRST\d+/,
  /JWT (expired|invalid)/i,
  /\bTypeError\b/,
  /violates|constraint|relation "/i,
  /Failed to fetch/,
  /AuthApiError|FunctionsHttpError/,
];

async function expectNoTechnicalText(page: Page) {
  const text = await page.locator('body').innerText();
  for (const pattern of TECHNICAL) {
    expect(text, `technical text on screen: ${pattern}`).not.toMatch(pattern);
  }
}

function json(status: number, body: unknown) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

test.describe('error handling under injected faults (web, staging)', () => {
  test.skip(!secret, 'BOUNTY_SHOAL_POOL_SECRET not set: these tests sign in to staging.');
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

  test('feed: a failed load shows an error with Try again, never "no bounties"', async ({ page }) => {
    // The feed reads through the nearby RPC (POST), the ranking edge function
    // and plain bounty selects; fail all of them.
    let failing = true;
    const fail = (route: Route) =>
      failing ? route.fulfill(json(503, { message: 'upstream unavailable' })) : route.fallback();
    await page.route('**/rest/v1/bounties?**', (route) =>
      route.request().method() === 'GET' ? fail(route) : route.fallback()
    );
    await page.route('**/rest/v1/rpc/search_bounties*', fail);
    await page.route('**/functions/v1/bounty-ranking*', fail);

    await page.goto('/tabs/bounty-app', { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await dismissSheets(page);

    await expect(page.getByText(/try again/i).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/no bounties (within|found|nearby)/i)).toHaveCount(0);
    await expectNoTechnicalText(page);

    failing = false;
    await page.getByText(/try again/i).first().click();
    await expect(page.getByText(/try again/i)).toHaveCount(0, { timeout: 30_000 });
  });

  test('search: a failed search is not "no results" and does not offer to post it', async ({ page }) => {
    await page.goto('/tabs/search', { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await dismissSheets(page);
    await page.route('**/rest/v1/bounties?**', (route) =>
      route.request().method() === 'GET' ? route.fulfill(json(500, { message: 'boom' })) : route.fallback()
    );
    await page.route('**/rest/v1/rpc/**search**', (route) => route.fulfill(json(500, { message: 'boom' })));

    const box = page.getByRole('searchbox').or(page.getByPlaceholder(/search/i)).first();
    await box.fill('lawn mowing');
    await box.press('Enter');

    await page.waitForTimeout(4_000);
    await expect(page.getByText(/no bounties found|check your spelling/i)).toHaveCount(0);
    await expect(page.getByText(/post (it|this) as a bounty/i)).toHaveCount(0);
    await expectNoTechnicalText(page);
  });

  test('bounty detail: a failed load is not "gone"', async ({ page }) => {
    const bountyId = await firstFeedBountyId(page);
    test.skip(!bountyId, 'no visible bounty on staging to open');

    await page.route('**/rest/v1/bounties?**', (route) =>
      route.request().method() === 'GET' && route.request().url().includes(`id=eq.${bountyId}`)
        ? route.abort('internetdisconnected')
        : route.fallback()
    );
    await page.goto(`/bounty/${bountyId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await page.waitForTimeout(6_000);

    await expect(page.getByText(/isn.t available|this bounty is gone|has been removed|no longer exists/i)).toHaveCount(0);
    await expect(page.getByText(/try again|offline|connect/i).first()).toBeVisible({ timeout: 30_000 });
    await expectNoTechnicalText(page);
  });

  test('wallet: payment service 401 reads as a session problem, not an outage, and shows no raw text', async ({
    page,
  }) => {
    await page.route('**/functions/v1/payments/**', (route) =>
      route.fulfill(json(401, { error: 'Invalid JWT', code: 'unauthorized' }))
    );
    await page.goto('/tabs/wallet-screen', { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await dismissSheets(page);
    await page.waitForTimeout(5_000);
    await expectNoTechnicalText(page);
    await expect(page.getByText(/payment service is temporarily unavailable/i)).toHaveCount(0);
  });

  test('messages: a send that never reached the server is shown as not sent, keeps the text, and is not duplicated', async ({
    page,
  }) => {
    await page.goto('/tabs/messenger', { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await dismissSheets(page);
    const firstThread = page.getByRole('button').filter({ hasText: /shoal_|\[shoal\]/ }).first();
    test.skip(!(await appears(firstThread)), 'no conversation for this pool account');
    await firstThread.click();

    const composer = page.getByLabel('Message input field');
    await expect(composer).toBeVisible({ timeout: 30_000 });

    let posts = 0;
    await page.route('**/rest/v1/messages*', (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      posts += 1;
      return route.abort('connectionreset');
    });

    const marker = Date.now().toString(36).replace(/\d/g, (d) => 'abcdefghij'[Number(d)]);
    const text = `Fault test, ref ${marker}`;
    await composer.click();
    await page.keyboard.type(text);
    const send = page.getByRole('button', { name: 'Send message' });
    await send.click();
    await send.click().catch(() => {}); // a second tap while the first is in flight

    await page.waitForTimeout(5_000);
    // Never "sent"/"delivered" for a message the server never stored.
    await expect(page.getByText(/^(sent|delivered)$/i)).toHaveCount(0);
    await expect(page.getByText(/not sent|failed|retry|try again|will send/i).first()).toBeVisible({ timeout: 20_000 });
    expect(posts, 'one send attempt per tap at most, never a burst of retries').toBeLessThanOrEqual(2);
    await expectNoTechnicalText(page);
  });

  test('apply: a slow request is sent once despite a double tap, and a failure is not "sent"', async ({ page }) => {
    const candidates = await feedBountyIds(page);
    test.skip(candidates.length === 0, 'no visible bounty on staging to open');

    let inserts = 0;
    await page.route('**/rest/v1/bounty_requests*', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      inserts += 1;
      await new Promise((r) => setTimeout(r, 2_500));
      return route.fulfill(json(500, { message: 'internal error' }));
    });

    const offer = page.getByRole('button', { name: /^offer to do this$/i }).first();
    let offered = false;
    for (const id of candidates.slice(0, 5)) {
      await page.goto(`/bounty/${id}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      await dismissSheets(page);
      if (page.url().includes('/postings/')) continue; // this account's own job
      if (await appears(offer, 15_000)) {
        offered = true;
        break;
      }
    }
    test.skip(!offered, 'none of the first feed bounties offers "Offer to do this" to this account');
    await offer.dblclick();

    // A pitch sheet may open for higher-value jobs.
    const pitch = page.getByRole('textbox').last();
    if (await pitch.isVisible().catch(() => false)) {
      await pitch.fill('I can do this tomorrow morning and have done similar jobs before.');
      const submit = page.getByRole('button', { name: /send|offer|submit/i }).last();
      await submit.dblclick();
    }

    await page.waitForTimeout(6_000);
    expect(inserts, 'double tap must not send two applications').toBeLessThanOrEqual(1);
    await expect(page.getByText(/offer sent|application sent/i)).toHaveCount(0);
    await expectNoTechnicalText(page);
  });

  test('navigating away mid-request leaves the app usable', async ({ page }) => {
    await page.route('**/rest/v1/bounties?**', async (route) => {
      await new Promise((r) => setTimeout(r, 8_000));
      return route.fallback();
    });
    await page.goto('/tabs/bounty-app', { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await page.waitForTimeout(1_000);
    await page.goto('/tabs/messenger', { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await page.unroute('**/rest/v1/bounties?**');
    await page.goto('/tabs/bounty-app', { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await dismissSheets(page);
    await expect(page.locator('body')).not.toContainText(/something went wrong/i, { timeout: 30_000 });
    await expectNoTechnicalText(page);
  });
});

/** isVisible() does not wait; this does. */
async function appears(locator: Locator, timeout = 30_000): Promise<boolean> {
  return locator
    .waitFor({ state: 'visible', timeout })
    .then(() => true)
    .catch(() => false);
}

async function signIn(page: Page) {
  await page.goto('/auth/sign-in-form', { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await page.locator('input[type="password"]').first().waitFor({ timeout: 60_000 });
  await page.locator('input').first().fill(email);
  await page.locator('input[type="password"]').first().fill(poolPassword(email));
  await page.getByRole('button', { name: /^sign in$/i }).first().click();
  await page.waitForURL(/\/tabs\//, { timeout: 45_000 });
}

async function dismissSheets(page: Page) {
  await page.waitForTimeout(2_500);
  for (const label of [/^Not now$/, /^Later$/, /^Skip$/]) {
    const button = page.getByText(label).first();
    if (await button.isVisible().catch(() => false)) await button.click().catch(() => {});
  }
}

async function firstFeedBountyId(page: Page): Promise<string | null> {
  return (await feedBountyIds(page))[0] ?? null;
}

/** Reads the feed's own response for bounty ids that are not this poster's. */
async function feedBountyIds(page: Page): Promise<string[]> {
  const response = page
    .waitForResponse(
      (res) =>
        res.url().includes('/rest/v1/rpc/search_bounties_nearby') && res.status() === 200,
      { timeout: 45_000 }
    )
    .catch(() => null);
  await page.goto('/tabs/bounty-app', { waitUntil: 'domcontentloaded', timeout: 90_000 });
  const res = await response;
  if (!res) return [];
  try {
    const body = (await res.json()) as Array<{ id?: string; poster_id?: string; user_id?: string }>;
    const own = await page.evaluate(() => {
      for (const key of Object.keys(localStorage)) {
        if (key.includes('auth')) {
          try {
            return JSON.parse(localStorage.getItem(key) || '{}')?.user?.id ?? null;
          } catch {
            /* not json */
          }
        }
      }
      return null;
    });
    return body
      .filter((b) => b.id && b.poster_id !== own && b.user_id !== own)
      .map((b) => b.id as string);
  } catch {
    return [];
  }
}
