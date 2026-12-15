#!/usr/bin/env node
/**
 * Editing a published bounty, as everyone else sees it. Account A edits in the
 * real app and through the database; other accounts have the board open in all
 * three layouts, a detail sheet, the public page, search and My Jobs. Nobody
 * refreshes. What is on screen is compared with what the database holds.
 *
 *   node scripts/e2e-bounty-edit-sync-ui-staging.mjs --dist <expo web export> [--shots <dir>]
 *
 * Same export, accounts and cleanup as scripts/e2e-marketplace-sync-ui-staging.mjs.
 * It also renames one pool account for a few seconds, then restores the name.
 */
import { api, check, finish, open, post, sleep, tag } from './lib/staging-devices.mjs';

const BALTIMORE = { geolocation: { latitude: 39.29, longitude: -76.61 }, permissions: ['geolocation'] };
const DOWNTOWN = { location: 'Baltimore, MD', neighborhood: 'Downtown', latitude: 39.2904, longitude: -76.6122 };
const TOWSON = { location: 'Towson, MD', neighborhood: 'Towson', latitude: 39.4015, longitude: -76.6019 };
const PHILADELPHIA = { location: 'Philadelphia, PA', neighborhood: 'Old City', latitude: 39.9526, longitude: -75.1652 };
const photo = [{ id: 'p1', name: 'x.png', mimeType: 'image/png', size: 1, remoteUri: 'https://placehold.co/600x400.png' }];

const on = (d, text) => d.page.getByText(text, { exact: typeof text === 'string' }).filter({ visible: true }).first();
/** Waits for `text` on every device and reports the slowest. */
async function shows(devices, text, since, what) {
  const times = await Promise.all(
    devices.map(d =>
      on(d, text)
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => Date.now() - since, () => `${d.label}: never`)
    )
  );
  const ok = times.every(t => typeof t === 'number');
  check(what, ok, ok ? `slowest of ${devices.length}: ${Math.max(...times)} ms` : times.join(', '));
}
const gone = async (devices, text, what) =>
  check(what, (await Promise.all(devices.map(d => on(d, text).isVisible()))).every(v => !v));

/** Follows one field's element through an edit: is it the same one, did it fade, did it move. */
async function follow(d, text) {
  const el = await on(d, text).elementHandle();
  await el.evaluate(node => {
    const opacity = () => {
      let o = 1;
      for (let n = node; n && n !== document.body; n = n.parentElement) o *= Number(getComputedStyle(n).opacity);
      return o;
    };
    const watch = (node.__watch = { min: 1, top: node.getBoundingClientRect().top, moved: 0, dipMs: 0, on: true });
    let dipAt = 0;
    const tick = () => {
      if (!watch.on) return;
      const o = opacity();
      watch.min = Math.min(watch.min, o);
      if (o < 0.99 && !dipAt) dipAt = performance.now();
      if (o >= 0.99 && dipAt) watch.dipMs = Math.round(performance.now() - dipAt), (dipAt = 0);
      watch.moved = Math.max(watch.moved, Math.abs(node.getBoundingClientRect().top - watch.top));
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  return () =>
    el.evaluate(node => {
      node.__watch.on = false;
      const { min, moved, dipMs } = node.__watch;
      return { connected: node.isConnected, text: node.textContent, min: +min.toFixed(2), moved, dipMs };
    });
}

let crashed = null;
let restoreName = async () => {};
try {
  const A = await api('poster', 20);
  const H = await api('hunter', 23);
  const card = await open('card', 'hunter', 21, { bounty_display_format: 'card' }, BALTIMORE);
  const compact = await open('compact', 'hunter', 23, { bounty_display_format: 'compact' }, BALTIMORE);
  const grid = await open('grid', 'hunter', 20, { bounty_display_format: 'grid' }, BALTIMORE);
  const poster = await open('poster', 'poster', 20);
  const all = [card, compact, grid];
  const shot = n => Promise.all(all.map(d => d.shot(n)));
  const { data: me } = await A.client.from('profiles').select('username').eq('id', A.id).single();
  const stored = async id => (await A.client.from('bounties').select('*').eq('id', id).single()).data;
  const edit = async (id, change) => {
    const at = Date.now();
    const { data, error } = await A.client.from('bounties').update(change).eq('id', id).select('id');
    if (error || data?.length !== 1) throw new Error(`edit refused: ${error?.message ?? 'no row'}`);
    return at;
  };

  console.log('\n# 1-2. A publishes, B receives it');
  let title = `Edit me ${tag}`;
  const b = await post(A, title, {
    ...DOWNTOWN, work_type: 'in_person', amount: 13.37, category: 'labor', schedule_type: 'flexible',
    description: 'QA check on staging, not a real task. Carry one box down a flight of stairs.',
  });
  await shows(all, title, b.at, 'the new bounty shows in all three layouts');

  console.log('\n# 3-6. A changes the title and the reward, in the app');
  const form = async fill => {
    await poster.page.goto(`${new URL(poster.page.url()).origin}/postings/${b.id}?openEdit=true`);
    await poster.page.getByText('Save Changes').waitFor({ timeout: 30000 });
    await sleep(1500);
    await fill(poster.page);
  };
  const save = async () => {
    const at = Date.now();
    await poster.page.getByText('Save Changes').click();
    return at;
  };
  await sleep(2000); // let the arrival finish, so only the edit is measured
  const followed = await Promise.all(all.map(d => follow(d, title)));
  const unrelated = await follow(card, '$13.37');
  title = `Edited title ${tag}`;
  await form(p => p.getByPlaceholder('Enter title').fill(title));
  let at = await save();
  await shows(all, title, at, 'the new title shows');
  await shot('title');
  await gone(all, /user_unknown/, 'no placeholder name on any board');
  await sleep(1500);
  const after = await Promise.all(followed.map(f => f()));
  check('on the same card: the same element now holds the new words', after.every(a => a.connected && a.text === title), after.map(a => a.connected).join());
  check('the words faded in and nothing moved', after.every(a => a.min < 0.9 && a.moved < 1), JSON.stringify(after.map(({ min, dipMs, moved }) => ({ min, dipMs, moved }))));
  const still = await unrelated();
  check('the reward beside it did not animate', still.min === 1 && still.connected, JSON.stringify(still));

  await form(p => p.getByPlaceholder('0', { exact: true }).fill('21.43'));
  at = await save();
  await shows(all, '$21.43', at, 'the new reward shows');
  await gone(all, '$13.37', 'the old reward is gone');
  check('saving the reward did not touch the title', (await stored(b.id)).title === title);

  console.log('\n# 7-8. Description and location, then schedule, category and photo');
  const words = `Carry two boxes, then sweep the stairs ${tag}.`;
  at = await edit(b.id, { description: words, ...TOWSON });
  await shows([card, grid], words, at, 'the new description shows (card, grid)');
  await shows(all, /Towson/, at, 'the new location shows');
  await gone(all, /Downtown/, 'the old neighborhood is gone');
  at = await edit(b.id, { schedule_type: 'asap', is_time_sensitive: true, category: 'delivery', attachments_json: JSON.stringify(photo), attachments: photo });
  await shows([card, grid], /ASAP/i, at, 'the new schedule shows (card, grid)');
  await shows([grid], 'Delivery', at, 'the new category shows (grid)');
  const cover = () => grid.page.evaluate(src => [...document.images].some(i => i.src.includes(src)), 'placehold.co');
  for (let i = 0; i < 40 && !(await cover()); i++) await sleep(100);
  check('the new photo shows (grid)', await cover());
  await edit(b.id, { title: (title = `Still has a photo ${tag}`) });
  await shows(all, title, Date.now(), 'a later title edit shows');
  check('...and keeps the photo', await cover());
  await shot('fields');

  console.log('\n# 9-10. Rapid edits to several fields');
  at = Date.now();
  for (let i = 1; i <= 12; i++) {
    title = `Rapid ${i} ${tag}`;
    await edit(b.id, { title, amount: 30 + i + 0.5, description: `Rapid words ${i} ${tag}` });
  }
  await shows(all, title, at, 'the last title shows');
  await sleep(2500);
  const truth = await stored(b.id);
  const ok = await Promise.all(all.map(d => on(d, `$${truth.amount}`).isVisible()));
  check('every layout ended on the stored title and reward', truth.title === title && ok.every(Boolean), `${truth.title}, $${truth.amount}`);
  check('and the stored description', (await Promise.all([card, grid].map(d => on(d, truth.description).isVisible()))).every(Boolean));

  console.log('\n# 11-12. B leaves, A edits, B returns');
  await compact.page.getByLabel('Open search').first().click();
  await compact.page.waitForURL(/search/);
  await compact.page.getByPlaceholder(/search/i).first().fill(tag);
  await on(compact, title).waitFor({ timeout: 15000 });
  title = `Changed while away ${tag}`;
  at = await edit(b.id, { title, amount: 51.5 });
  await shows([compact], '$51.5', at, 'search results follow the edit');
  await compact.shot('search');
  await compact.page.goBack();
  await sleep(2500);
  check('back on the board, it shows the edit', (await on(compact, title).isVisible()) && (await on(compact, '$51.5').isVisible()));
  await compact.page.reload();
  await on(compact, title).waitFor({ timeout: 30000 }).catch(() => {});
  check('and after a full reload', (await on(compact, title).isVisible()) && (await on(compact, '$51.5').isVisible()));

  console.log('\n# An open detail sheet, with an offer half written');
  await card.page.getByLabel(`See job: ${title}`).click();
  const offer = card.page.getByTestId('offer-message-input');
  await offer.waitFor({ timeout: 15000 });
  await sleep(1500);
  await offer.fill('I can do this on Sunday');
  at = await edit(b.id, { amount: 64.25, description: `Sheet words ${tag}` });
  const sheet = card.page.getByTestId('detail-scroll');
  await sheet.getByText('$64.25', { exact: true }).first().waitFor({ timeout: 10000 }).catch(() => {});
  check('the reward in the sheet follows', await sheet.getByText('$64.25', { exact: true }).first().isVisible(), `${Date.now() - at} ms`);
  check('and the description', await sheet.getByText(`Sheet words ${tag}`).first().isVisible());
  await card.shot('sheet');
  at = await edit(b.id, PHILADELPHIA);
  for (const d of [compact, grid]) {
    const left = await on(d, title).waitFor({ state: 'hidden', timeout: 10000 }).then(() => true, () => false);
    check(`${d.label}: it leaves the 25-mile board`, left, `${Date.now() - at} ms`);
  }
  check('the sheet stays open and keeps the offer', (await offer.isVisible()) && (await offer.inputValue()) === 'I can do this on Sunday');
  await sheet.getByText(/Philadelphia/).first().waitFor({ timeout: 10000 }).catch(() => {});
  check('the sheet shows the new place', await sheet.getByText(/Philadelphia/).first().isVisible(), `${Date.now() - at} ms`);
  await card.page.getByRole('button', { name: 'Close', exact: true }).last().click();
  await on(card, title).waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
  check('closing it, the card has left that board too', !(await on(card, title).isVisible()));
  at = await edit(b.id, DOWNTOWN);
  await shows(all, title, at, 'moved back, it returns');

  console.log('\n# The public page');
  await compact.page.goto(`${new URL(compact.page.url()).origin}/bounty/${b.id}/public`);
  await on(compact, title).waitFor({ timeout: 30000 });
  title = `Public page edit ${tag}`;
  at = await edit(b.id, { title, amount: 72.5 });
  await shows([compact], title, at, 'the title on the public page follows');
  await shows([compact], '$72.5', at, 'and the reward');

  console.log("\n# A's two devices: typing on one, saving on the other");
  await form(p => p.getByPlaceholder('Describe what you need').fill(`Typed on my phone ${tag}`));
  title = `Saved on my tablet ${tag}`;
  await edit(b.id, { title });
  await sleep(3000);
  const typed = await poster.page.getByPlaceholder('Describe what you need').inputValue();
  check('the half-typed description is still there', typed === `Typed on my phone ${tag}`, typed);
  check('the untouched title follows', (await poster.page.getByPlaceholder('Enter title').inputValue()) === title);
  at = await save();
  await shows([grid], `Typed on my phone ${tag}`, at, 'the saved description reaches B');
  check('and the other device keeps its title', (await stored(b.id)).title === title);

  console.log('\n# A new name');
  const name = `qa_renamed_${tag}`;
  restoreName = async () => {
    const { error } = await A.client.from('profiles').update({ username: me.username }).eq('id', A.id);
    if (error) console.error(`!! could not restore the pool account name ${me.username}: ${error.message}`);
    restoreName = async () => {};
  };
  at = Date.now();
  const renamed = await A.client.from('profiles').update({ username: name }).eq('id', A.id).select('id');
  if (renamed.error) throw renamed.error;
  await compact.page.goBack().catch(() => {});
  await shows([card, grid], new RegExp(`@?${name}`), at, "the poster's new name shows");
  await gone(all, /user_unknown/, 'no placeholder name anywhere');
  at = Date.now();
  await restoreName();
  await shows([card, grid], new RegExp(`@?${me.username}`), at, 'and the old one, once restored');

  console.log('\n# My Jobs, both sides, with an offer pending');
  const applied = await H.client.from('bounty_requests').insert({ bounty_id: b.id, hunter_id: H.id, poster_id: A.id, status: 'pending' }).select('id').single();
  if (applied.error) throw applied.error;
  const helper = await open('helper', 'hunter', 23);
  // The poster has older jobs; ask for this one.
  const pick = async d => {
    if (await on(d, title).isVisible()) return;
    await on(d, 'Switch').click();
    // An offer still waiting is listed under "Your offers"; a posted job is picked.
    await on(d, d === helper ? /^Your offers/ : title).click();
    await sleep(1500);
  };
  for (const d of [helper, poster]) await d.page.goto(`${new URL(d.page.url()).origin}/tabs/my-jobs-screen`);
  await sleep(8000);
  for (const d of [helper, poster]) await pick(d);
  await Promise.all([helper, poster].map(d => on(d, title).waitFor({ timeout: 30000 })));
  title = `Better paid ${tag}`;
  at = await edit(b.id, { title, amount: 88.5 });
  await shows([helper, poster], title, at, 'the new title shows on both My Jobs');
  await shows([helper, poster], /\$88\.50?/, at, 'and the new reward');
  await helper.shot('my-jobs');
  await helper.page.goto(`${new URL(helper.page.url()).origin}/in-progress/${b.id}/hunter`);
  await on(helper, title).waitFor({ timeout: 30000 });
  at = await edit(b.id, { amount: 93.5 });
  await shows([helper], /\$93\.50?/, at, "the helper's job page follows a raise");
} catch (e) {
  crashed = e;
}
await restoreName();
await finish(crashed);
