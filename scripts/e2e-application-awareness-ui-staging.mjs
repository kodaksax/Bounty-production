#!/usr/bin/env node
/**
 * Someone applies while the poster has the app open, as both people see it.
 * The poster sits on Home in one browser; a hunter applies through the real
 * app in another, signed in to another account. Nobody refreshes.
 *
 *   node scripts/e2e-application-awareness-ui-staging.mjs --dist <expo web export> [--shots <dir>]
 *
 * Same export, accounts and cleanup as scripts/e2e-marketplace-sync-ui-staging.mjs.
 * The bounties are $5 of staging test units.
 */
import { api, base, check, finish, open, post, sleep, tag } from './lib/staging-devices.mjs';

const on = (d, text) => d.page.getByText(text).filter({ visible: true }).first();
const alertOn = d => d.page.getByTestId('application-alert');
const within = (locator, ms = 10000) => locator.waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
const leaves = (locator, ms = 15000) => locator.waitFor({ state: 'hidden', timeout: ms }).then(() => true, () => false);
/** What the My jobs tab counts as new applicants (its label, as a screen reader hears it). */
const newApplicants = async d => {
  const label = (await d.page.getByTestId('tab-messages').getAttribute('aria-label')) ?? '';
  return Number(label.match(/(\d+) new applicant/)?.[1] ?? 0);
};
async function badgeBecomes(d, want, ms = 8000) {
  const end = Date.now() + ms;
  let got;
  do {
    got = await newApplicants(d);
    if (got === want) return { ok: true, got };
    await sleep(100);
  } while (Date.now() < end);
  return { ok: false, got };
}
const dismiss = async d => {
  await d.page.getByTestId('application-alert-dismiss').click({ timeout: 2000 }).catch(() => {});
  await leaves(alertOn(d), 3000);
};

/** The app's own "verify your ID" and "set up payouts" sheets cover everything until answered. */
const closeSheet = d => d.page.getByText(/^(Later|I'll do this later)$/).first().click({ timeout: 2500 }).then(() => sleep(800), () => {});

let crashed = null;
try {
  const A = await api('poster', 21);
  const apps = await Promise.all([21, 22, 23].map(n => api('hunter', n)));
  const applyTo = async (h, bounty, message = null) => {
    const { data, error } = await h.client.from('bounty_requests')
      .insert({ bounty_id: bounty.id, hunter_id: h.id, poster_id: A.id, status: 'pending', message }).select('id').single();
    if (error) throw new Error(`apply: ${error.message}`);
    return data.id;
  };
  const requests = async id => (await A.client.from('bounty_requests').select('id, hunter_id, status').eq('bounty_id', id)).data ?? [];
  const notices = async id => (await A.client.from('notifications').select('id, read, title, body, data, count').eq('type', 'application').contains('data', { bountyId: id })).data ?? [];

  const poster = await open('poster', 'poster', 21);
  const hunter = await open('hunter', 'hunter', 20);
  const H = await api('hunter', 20);
  const nameOf = async id => (await A.client.from('public_profiles').select('username').eq('id', id).single()).data.username;
  const hunterName = await nameOf(H.id);
  const baseline = await newApplicants(poster);

  console.log('\n# 1. A publishes; B applies in the app; A stays on Home');
  const title = `Couch ${tag}`;
  const b = await post(A, title);
  const card = poster.page.getByTestId('feed-my-bounty-progress').filter({ hasText: title });
  check("the poster's card is on Home", await card.waitFor({ state: 'attached', timeout: 15000 }).then(() => true, () => false));
  check('it says nobody has applied', (await card.textContent()).includes('Waiting for a hunter'));
  const where = poster.page.url();
  await hunter.page.goto(`${base}/bounty/${b.id}/public`);
  await hunter.page.getByLabel('Offer to do this').click({ timeout: 30000 });
  await hunter.page.getByTestId('offer-message-input').fill('I have a van and two hands. Free this weekend.');
  await hunter.shot('1-offer');
  const alerted = alertOn(poster).waitFor({ state: 'visible', timeout: 20000 }).then(() => Date.now(), () => null);
  const sentAt = Date.now();
  await hunter.page.getByTestId('offer-send').dblclick();
  const confirmed = await within(on(hunter, 'Application sent'), 15000);
  const saved = await requests(b.id);
  check('the hunter is told it was sent', confirmed);
  check('...and it is in the database, once, after a double tap', saved.length === 1 && saved[0].hunter_id === H.id, `${saved.length} row`);
  await hunter.shot('2-sent');
  const at = await alerted;
  check('the poster sees a banner without touching anything', at !== null, at ? `${at - sentAt} ms after the tap on Send` : 'never');
  const words = (await alertOn(poster).textContent().catch(() => '')) ?? '';
  check('it names the person and the bounty', words.includes(`${hunterName} is interested in your bounty.`) && words.includes(title), words);
  check('no navigation happened', poster.page.url() === where);
  await sleep(500);
  await poster.shot('1-banner');
  let badge = await badgeBecomes(poster, baseline + 1);
  check('the My jobs badge counts them', badge.ok, `${baseline} -> ${badge.got}`);
  const says = (await card.textContent()) ?? '';
  check("the bounty's card says so", says.includes('1 person wants to help') && says.includes('1 new'), says);
  // It sits over the poster's own job card. Tap where Review was just after it fades.
  const review = await poster.page.getByTestId('application-alert-open').boundingBox();
  await poster.page.waitForFunction(() => Number(getComputedStyle(document.querySelector('[data-testid="application-alert"]')).opacity) < 0.05, null, { timeout: 15000, polling: 20 });
  await poster.page.mouse.click(review.x + review.width - 30, review.y + review.height / 2);
  await poster.page.waitForURL(/\/postings\//, { timeout: 8000 }).catch(() => {});
  check('a tap just as it leaves opens the applicant, not the card under it', poster.page.url().includes(`${b.id}?person=${saved[0].id}`), new URL(poster.page.url()).pathname);
  check('...and their page is up', await within(poster.page.getByTestId('poster-person-view'), 15000));
  await sleep(1000);
  await poster.page.goBack();
  check('the banner leaves by itself', await leaves(alertOn(poster), 5000));

  console.log('\n# 2. The same application again');
  await A.client.from('bounty_requests').update({ updated_at: new Date().toISOString() }).eq('id', saved[0].id);
  await sleep(4000);
  check('a repeated event shows no second banner', !(await alertOn(poster).isVisible()));
  // They were opened just now, so nobody is new until the next person applies.
  check('...and is not counted again', (await newApplicants(poster)) === baseline);

  console.log('\n# 3. Three people at once, two on this bounty and one on another');
  const otherTitle = `Leaves ${tag}`;
  const other = await post(A, otherTitle);
  await sleep(1500);
  await Promise.all([applyTo(apps[0], b), applyTo(apps[1], b), applyTo(apps[2], other)]);
  const burst = await within(poster.page.getByTestId('application-alert').filter({ hasText: '3 new applications' }));
  check('they share one banner', burst && (await alertOn(poster).count()) === 1, await alertOn(poster).textContent().catch(() => 'none'));
  await sleep(400);
  await poster.shot('2-burst');
  badge = await badgeBecomes(poster, baseline + 3);
  check('all of them are counted', badge.ok, badge.got);
  check('each card has its own count', (await card.textContent()).includes('3 people want to help') &&
    (await poster.page.getByTestId('feed-my-bounty-progress').filter({ hasText: otherTitle }).textContent()).includes('1 person wants to help'));
  await dismiss(poster);

  console.log('\n# 4. The notification center has them too');
  const entries = await notices(b.id);
  check('one entry per application', entries.length === 3 && new Set(entries.map(n => n.data.requestId)).size === 3, `${entries.length} rows`);
  check('only the poster can read them', ((await H.client.from('notifications').select('id').in('id', entries.map(n => n.id))).data ?? []).length === 0);

  console.log('\n# 5. Offline, then back');
  await poster.net.set(true);
  await sleep(1500);
  const late = await api('hunter', 19);
  await applyTo(late, b);
  await sleep(1500);
  check('nothing shows while offline', !(await alertOn(poster).isVisible()));
  const backAt = Date.now();
  await poster.net.set(false);
  const caughtUp = await within(alertOn(poster), 60000);
  check('the missed application is announced after reconnecting', caughtUp, caughtUp ? `${Date.now() - backAt} ms` : 'never');
  check('...alone', ((await alertOn(poster).textContent().catch(() => '')) ?? '').includes('New application'));
  badge = await badgeBecomes(poster, baseline + 4);
  check('...and counted once', badge.ok, badge.got);

  console.log('\n# 6. A reviews that person from the banner');
  await poster.page.getByTestId('application-alert-open').click();
  const person = poster.page.getByTestId('poster-person-view');
  check('one tap opens the person who applied', await within(person, 15000), new URL(poster.page.url()).pathname);
  const lateName = await nameOf(late.id);
  check('...the right one', await within(on(poster, lateName), 8000), lateName);
  check('...with the choice to hire them', await within(poster.page.getByTestId('person-choose'), 5000));
  await sleep(1000);
  await poster.shot('3-person');
  const lateEntry = (await notices(b.id)).find(n => n.data.hunterId === late.id);
  check('their notification is read', lateEntry?.read === true);
  await poster.page.goBack();
  badge = await badgeBecomes(poster, baseline + 3);
  check('the badge goes down by one', badge.ok, badge.got);

  console.log('\n# 7. Who offered, on My jobs');
  await poster.page.goto(`${base}/tabs/bounty-app?tab=messages&initialTab=requests&bountyId=${b.id}`);
  check('every applicant is listed', await within(poster.page.getByTestId(`applicant-row-${H.id}`), 25000) &&
    (await poster.page.locator('[data-testid^="applicant-row-"]').count()) === 4);
  await sleep(1200);
  await poster.shot('4-who-offered');
  check('no banner repeats after a full reload', !(await alertOn(poster).isVisible()));
  await poster.page.goto(`${base}/tabs/bounty-app`);
  await poster.page.waitForTimeout(6000);
  badge = await badgeBecomes(poster, baseline + 1);
  check('having seen the list clears them; the other bounty still counts', badge.ok, badge.got);

  console.log('\n# 8. One withdraws');
  await apps[0].client.from('bounty_requests').delete().eq('bounty_id', b.id).eq('hunter_id', apps[0].id);
  const dropped = await within(card.filter({ hasText: '3 people want to help' }), 8000);
  check("the card's count goes down live", dropped, await card.textContent());

  console.log('\n# 9. A hires B, who has the app open elsewhere');
  await hunter.page.goto(`${base}/tabs/bounty-app`);
  await hunter.page.waitForTimeout(7000);
  await closeSheet(hunter);
  const hiredAt = Date.now();
  const { error } = await A.client.rpc('fn_accept_bounty_request', { p_request_id: saved[0].id });
  check('hired', !error, error?.message);
  const told = await within(alertOn(hunter).filter({ hasText: 'You got the job' }));
  check('the hunter is told at once', told, told ? `${Date.now() - hiredAt} ms` : 'never');
  await sleep(400);
  await hunter.shot('3-chosen');
  await hunter.page.getByTestId('application-alert-open').click({ timeout: 5000 }).catch(() => {});
  await hunter.page.waitForTimeout(5000);
  check('...and one tap opens the job', hunter.page.url().includes(`/in-progress/${b.id}/hunter`), new URL(hunter.page.url()).pathname);
  await hunter.page.goto(`${base}/tabs/bounty-app?tab=messages`);
  await hunter.page.waitForTimeout(7000);
  await closeSheet(hunter);
  // Another hired job may be the one shown; the rest are behind Switch.
  if (!(await on(hunter, title).isVisible())) await hunter.page.getByTestId('other-jobs-bar').click({ timeout: 5000 }).catch(() => {});
  check('it is on their My Jobs', await within(on(hunter, title), 8000));
  await hunter.shot('4-my-jobs');
} catch (e) {
  crashed = e;
}
await finish(crashed);
