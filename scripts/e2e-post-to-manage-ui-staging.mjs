#!/usr/bin/env node
/**
 * From posting to managing, as the poster sees it: posts through the real
 * composer, then has to end up looking at that bounty in My Jobs, with an
 * older bounty that already has an applicant competing for the page.
 *
 *   node scripts/e2e-post-to-manage-ui-staging.mjs --dist <expo web export> [--shots <dir>]
 *
 * Same export, accounts and cleanup as scripts/e2e-marketplace-sync-ui-staging.mjs.
 */
import { api, base, check, created, finish, open, post, sleep, tag } from './lib/staging-devices.mjs';

const seen = (locator, ms = 15000) => locator.waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
const text = (d, t) => d.page.getByText(t).filter({ visible: true }).first();
const closeSheets = async d => {
  for (const name of [/^(Later|I'll do this later)$/, /^Not now$/i]) await d.page.getByText(name).first().click({ timeout: 1500 }).catch(() => {});
  await sleep(500);
};
const card = d => d.page.getByTestId('featured-job-card');

let crashed = null;
try {
  const slot = Number(process.env.POSTER_SLOT ?? 21);
  const A = await api('poster', slot);
  const H = await api('hunter', 21);
  const applyTo = async id => {
    const { error } = await H.client.from('bounty_requests').insert({ bounty_id: id, hunter_id: H.id, poster_id: A.id, status: 'pending', message: 'Happy to help this week.' });
    if (error) throw new Error(`apply: ${error.message}`);
  };

  // An older bounty that needs the poster: it outranks a new one on My Jobs.
  const older = await post(A, `Older job ${tag}`);
  await applyTo(older.id);

  const d = await open('poster', 'poster', slot);
  await closeSheets(d);
  // My Jobs has loaded before the new bounty exists.
  await d.page.getByTestId('tab-messages').click();
  await seen(card(d));

  console.log('\n# 1. Post through the composer');
  const title = `Proofread a page ${tag}`;
  await d.page.getByTestId('tab-postings').click();
  await d.page.getByLabel('What do you need done?', { exact: true }).fill(title);
  await d.page.getByLabel('What exactly, and when?', { exact: true }).fill('Read one page of text and mark the spelling mistakes. Any day this week is fine.');
  await d.page.getByLabel('Next', { exact: true }).filter({ visible: true }).first().click();
  await d.page.getByLabel('This can be done online').click();
  await d.page.getByLabel('Continue', { exact: true }).filter({ visible: true }).first().click();
  await d.page.getByLabel('Pay $20', { exact: true }).click({ timeout: 8000 }).catch(() => d.page.getByLabel('Bounty amount in dollars').fill('20'));
  await d.shot('1-price');
  await d.page.getByLabel(/^(Post Bounty|Continue)$/).filter({ visible: true }).last().dblclick();
  check('the celebration shows', await seen(d.page.getByTestId('post-celebration'), 30000));
  const { data: rows } = await A.client.from('bounties').select('id').eq('poster_id', A.id).eq('title', title);
  for (const r of rows ?? []) created.push({ u: A, id: r.id });
  check('one bounty exists after a double tap', rows?.length === 1, `${rows?.length} row`);
  const id = rows[0].id;

  console.log('\n# 2. The confirmation says it is live, where it is, and one way on');
  await d.page.getByTestId('post-celebration').waitFor({ state: 'detached', timeout: 10000 });
  await closeSheets(d);
  check('it says the bounty is live', await seen(text(d, 'Your bounty is live.')));
  check('...and where to find it', await seen(text(d, /Find it any time in My Jobs/)));
  check('it is not a step', (await d.page.getByText('3/3').filter({ visible: true }).count()) === 0);
  await d.shot('2-confirmation');
  await d.page.getByTestId('tab-bounty').click();
  await sleep(800);
  await d.page.getByTestId('tab-postings').click();
  check('a stray tap on Home does not lose it', await seen(text(d, 'Your bounty is live.')));

  console.log('\n# 3. Manage bounty');
  await closeSheets(d);
  await d.page.getByLabel('Manage bounty', { exact: true }).filter({ visible: true }).first().click();
  check("the bounty's own page opens", await seen(d.page.getByTestId('poster-workspace')) && d.page.url().includes(id));
  check('it says there is nothing to do yet', await seen(text(d, /You're all set for now/)));
  await d.shot('3-page');
  await d.page.getByLabel('Go to My Jobs').click();
  await sleep(2500);
  await closeSheets(d);
  check('My Jobs shows the new bounty, not the older one that needs them', await seen(card(d).getByText(title)));
  check('...with Manage bounty on it', await seen(card(d).getByText('Manage bounty')));
  check('...and says the older one is waiting', await seen(d.page.getByTestId('other-jobs-bar')));
  await d.shot('4-my-jobs');

  console.log('\n# 4. Someone applies');
  await applyTo(id);
  check('the card changes by itself', await seen(card(d).getByText('1 person wants to help'), 20000));
  await d.shot('5-applied');
  await card(d).getByTestId('featured-job-cta').click();
  check('one tap reaches the page with who applied', await seen(d.page.getByText('WHO OFFERED').filter({ visible: true }).first()));
  await d.shot('6-choose');

  console.log('\n# 5. Close the app and come back');
  await d.page.goto(`${base}/tabs/bounty-app?tab=messages`);
  await sleep(5000);
  await closeSheets(d);
  check('My Jobs still has it', (await seen(card(d))) && (await d.page.getByText(title).count()) + (await d.page.getByTestId('other-jobs-bar').count()) > 0);
} catch (e) {
  crashed = e;
}
await finish(crashed);
