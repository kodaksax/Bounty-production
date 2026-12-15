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
import { api, appears, check, disappears, finish, open, post, sleep, tag, visible } from './lib/staging-devices.mjs';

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
}
await finish(crashed);
