#!/usr/bin/env node
/**
 * Makes people apply while a Shoal agent is using the app.
 *
 * Shoal drives one signed-in person per agent, so it can't show what a poster
 * notices when somebody else acts. This posts one job per agent's account,
 * then has hunter accounts apply to it on a timer while the swarm runs. The
 * agents are not told. Run it beside the poster-live-application scenario:
 *
 *   node qa/shoal/bin/live-applicants.mjs --offset 17 --count 3 [--at 120,200] [--until 420]
 *   node qa/shoal/bin/run.mjs poster-live-application --pool-offset 17 --swarm 3
 *
 * --at: seconds after start to apply (one hunter, then two at once). Staging
 * only. Jobs are $5 of test units, and are cancelled at the end.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { derivePassword, poolAccount } from './lib/accounts.mjs';

const { createClient } = createRequire(import.meta.url)('@supabase/supabase-js');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const offset = Number(arg('offset', 17));
const count = Number(arg('count', 3));
const [first, second] = arg('at', '120,200').split(',').map(Number);
const until = Number(arg('until', 420));

const envFile = path =>
  Object.fromEntries(
    readFileSync(path, 'utf8').split(/\r?\n/).map(l => l.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"]*)"?\s*$/)).filter(Boolean).map(m => [m[1], m[2].trim()])
  );
const env = envFile('.env.staging');
const secret = envFile('.env').BOUNTY_SHOAL_POOL_SECRET;
if (env.SUPABASE_URL !== 'https://gwumwpoomwvkjyibdmpj.supabase.co') throw new Error('Refusing: SUPABASE_URL is not staging');
if (!secret) throw new Error('BOUNTY_SHOAL_POOL_SECRET missing from .env');

async function signIn(role, slot) {
  const { email } = poolAccount(role, slot);
  const client = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, { auth: { persistSession: false } });
  const { data, error } = await client.auth.signInWithPassword({ email, password: derivePassword(secret, email) });
  if (error) throw new Error(`sign-in ${email}: ${error.message}`);
  return { client, id: data.user.id, email };
}
const start = Date.now();
const log = m => console.log(`[+${String(Math.round((Date.now() - start) / 1000)).padStart(3)}s] ${m}`);
const waitUntil = s => new Promise(r => setTimeout(r, Math.max(0, start + s * 1000 - Date.now())));

const hunters = await Promise.all([13, 14, 15].map(n => signIn('hunter', n)));
const jobs = [];
for (let n = offset + 1; n <= offset + count; n++) {
  const poster = await signIn('poster', n);
  const { data, error } = await poster.client.from('bounties').insert({
    title: `[shoal] Proofread my cover letter (${n})`,
    description: 'One page, for a job I apply to on Friday. Fix typos and tell me if any sentence is confusing. Send it back with your changes marked.',
    amount: 5, is_for_honor: false, work_type: 'online', location: 'Online', poster_id: poster.id, user_id: poster.id, status: 'open',
  }).select('id').single();
  if (error) throw new Error(error.message);
  jobs.push({ poster, id: data.id });
  log(`${poster.email} posted ${data.id}`);
}
const apply = async (hunter, message) => {
  for (const job of jobs) {
    const { error } = await hunter.client.from('bounty_requests').insert({ bounty_id: job.id, hunter_id: hunter.id, poster_id: job.poster.id, status: 'pending', message });
    log(`${hunter.email} -> ${job.poster.email}: ${error ? `FAILED ${error.message}` : 'applied'}`);
  }
};
try {
  await waitUntil(first);
  await apply(hunters[0], 'I edit a student paper and can do this tonight.');
  await waitUntil(second);
  await Promise.all([apply(hunters[1], 'Former recruiter, happy to help.'), apply(hunters[2], null)]);
  await waitUntil(until);
} finally {
  for (const job of jobs) {
    const { data } = await job.poster.client.from('bounties').select('status').eq('id', job.id).single();
    if (data?.status === 'open') await job.poster.client.from('bounties').update({ status: 'cancelled' }).eq('id', job.id);
    log(`${job.id} was ${data?.status}`);
  }
}
process.exit(0);
