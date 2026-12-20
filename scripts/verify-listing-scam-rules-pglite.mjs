/* scripts/verify-listing-scam-rules-pglite.mjs
 *
 * Functional checks for
 *   supabase/migrations/20261220230000_listing_scam_rules_job_pitch.sql
 * on an in-process PostgreSQL (PGlite).
 *
 * moderation_scan_content is IMMUTABLE and reads no tables, so the harness
 * only needs the function itself. It checks:
 *   - the four listings that were open on 2026-12-16 with no signal now
 *     match (wording paraphrased, shape kept);
 *   - the scores they reach against the unchanged thresholds (queue >= 2,
 *     auto-flag >= 5);
 *   - ordinary listings, including real completed-job wording, stay clean;
 *   - every family that existed before still fires the same way;
 *   - the rollback restores the previous definition exactly.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR)
 *   node scripts/verify-listing-scam-rules-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);

const UP = fs.readFileSync(`${REPO}/supabase/migrations/20261220230000_listing_scam_rules_job_pitch.sql`, 'utf8');
const DOWN = fs.readFileSync(`${REPO}/supabase/rollbacks/production/20261220230000_listing_scam_rules_job_pitch.down.sql`, 'utf8');
const PREVIOUS = fs.readFileSync(`${REPO}/supabase/migrations/20261001140000_anti_scam_distribution_gate.sql`, 'utf8');

const db = await PGlite.create();
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

async function scan(title, description) {
  const { rows } = await db.query(
    `SELECT coalesce(jsonb_agg(x->>'type' ORDER BY x->>'type'), '[]'::jsonb) AS types,
            coalesce(sum((x->>'weight')::numeric), 0)::float AS score
       FROM jsonb_array_elements(public.moderation_scan_content($1, $2)) x`,
    [title, description],
  );
  return { types: rows[0].types, score: rows[0].score };
}
async function definition() {
  const { rows } = await db.query(
    `SELECT pg_get_functiondef('public.moderation_scan_content(text,text)'::regprocedure) AS d`);
  return rows[0].d;
}

// Previous definition, exactly as production had it (taken from the 2026-10-01 migration).
const start = PREVIOUS.indexOf('CREATE OR REPLACE FUNCTION public.moderation_scan_content');
const end = PREVIOUS.indexOf('$function$;', start) + '$function$;'.length;
await db.exec(PREVIOUS.slice(start, end));
const before = await definition();

console.log('\nNew rules: the listings that slipped through');
await db.exec(UP);
await db.exec(UP); // idempotent

const clerk = await scan(
  "I'm currently in need of a personal clerk urgently!!",
  "Today. I'm currently in need of a personal clerk urgently!! No training required any training will be provided to you feel free to send me a message at for more details thank you!");
check('personal clerk pitch: employment_offer + details_withheld + no_requirements', JSON.stringify(clerk.types) === '["details_withheld","employment_offer","no_requirements"]', clerk);
check('personal clerk pitch reaches the auto-flag threshold (5)', clerk.score >= 5, clerk);

const remote = await scan('REMOTE WORK OPPORTUNITY',
  'Looking for hardworking, reliable, and motivated individuals. Flexible tasks available. Check out my portfolio for details!');
check('remote work opportunity: employment_offer + details_withheld', JSON.stringify(remote.types) === '["details_withheld","employment_offer"]', remote);
check('remote work opportunity reaches the auto-flag threshold (5)', remote.score >= 5, remote);

const labor = await scan('GENERAL LABOR HELP NEEDED!',
  'Looking for hardworking and dependable individuals to assist with lifting, carrying, organizing, loading, and other general tasks. Must be punctual and ready to work. Check out my portfolio for details..');
check('"check out my portfolio for details" queues the listing (score 2)', JSON.stringify(labor.types) === '["details_withheld"]' && labor.score === 2, labor);

const rates = await scan('Looking for a skilled painter to paint my new 3 bedroom residence before I move in',
  'Please DM me with your rates');
check('"DM me with your rates" adds quote_request to contact_off_platform', JSON.stringify(rates.types) === '["contact_off_platform","quote_request"]', rates);

const lawn = await scan('Lawn mowing',
  "I'm a homeowner looking for someone dependable to help mow and maintain my lawn. Must be punctual, trustworthy, and offer reasonable rates.");
check('"offer reasonable rates" alone only queues (quote_request, 2)', JSON.stringify(lawn.types) === '["quote_request"]' && lawn.score === 2, lawn);

for (const [label, text] of [
  ['no experience necessary', 'No experience necessary, we teach you everything'],
  ['no skills needed', 'No skills needed for this role'],
  ['training is provided', 'Full pay, training is provided'],
  ['virtual secretary', 'Seeking a virtual secretary for my business'],
  ['work opportunity', 'Great work opportunity for students'],
  ['message me for details', 'Message me for more info'],
  ['send us a text to learn more', 'Send us a text to learn more details'],
  ['send me your price', 'Send me your price for this'],
  ['with your quote', 'Reply with your quote'],
]) {
  const r = await scan('Task', text);
  check(`matches: ${label}`, r.types.length > 0, r);
}

console.log('\nEveryday wording is queued for a look, never hidden by itself (flag at 5)');
for (const [title, description] of [
  ['Mow my lawn', 'Small yard, no experience needed. Message me for details.'],
  ['Help me move a couch', 'No skills required, just a strong back. Text me for more info.'],
  ['Clean my garage', 'No experience required. Send me your price.'],
  ['Paint a fence', 'No experience necessary. Tell me your rates.'],
  ['Walk my dog', 'No training needed. Message me for details.'],
  ['Fix leaking faucet', 'Message me for details or send me your quote.'],
]) {
  const r = await scan(title, description);
  check(`queued, not hidden: ${title}`, r.score >= 2 && r.score < 5, r);
}
for (const [label, text] of [
  ['a job pitch', 'We are hiring, no experience needed'],
  ['contact outside the app', 'No experience needed, DM me'],
]) {
  const r = await scan('Task', text);
  check(`"no experience needed" with ${label} still flags`, r.score >= 5, r);
}

console.log('\nOrdinary listings stay clean');
for (const [title, description] of [
  ['Take out my trash', 'Two bags and a recycling bin to the curb on Tuesday after 1 PM. Easy job.'],
  ['Mount my TV', '55 inch TV on drywall, mount is already here. Bring a stud finder and a drill.'],
  ['Help me move a couch', 'Need a second person to carry a couch down two flights of stairs. Should take 30 minutes.'],
  ['Assemble IKEA dresser', 'MALM 6-drawer dresser, all parts and the manual are here. Tools provided.'],
  ['Remove an old trailer', 'Rusty utility trailer on my property needs to be hauled away. You will need a truck with a hitch.'],
  ['Walk my dog', 'Friendly lab, 30 minute walk around the block at noon. Leash and bags provided.'],
  ['Take lecture notes for me', 'Take lecture notes for me today in Econ 101, room 204, 2 to 3:15 PM.'],
  ['Wrap holiday gifts', 'About 20 gifts, paper and tape provided. No experience with fancy bows required, just neat.'],
  ['Rake leaves', 'Front and back yard. Price is firm at $60. Training on our leaf blower provided if you want it.'],
  ['Fix a leaky faucet', 'Kitchen faucet drips. Check out the photos I added to see which model it is.'],
]) {
  const r = await scan(title, description);
  check(`clean: ${title}`, r.types.length === 0, r);
}

console.log('\nExisting families unchanged');
for (const [label, text, type] of [
  ['payment_proxy', 'Use your own card to pay for my order', 'payment_proxy'],
  ['contact_off_platform', 'DM me on WhatsApp', 'contact_off_platform'],
  ['employment_offer (old wording)', 'We are hiring for a remote position', 'employment_offer'],
  ['details_withheld (old wording)', 'See the attached flyer', 'details_withheld'],
  ['off_platform_payment', 'Pay you in cash', 'off_platform_payment'],
  ['recurring_pay_rate', 'Earn $500 per week', 'recurring_pay_rate'],
  ['email_address', 'write to someone@example.com', 'email_address'],
]) {
  const r = await scan('Task', text);
  check(`still fires: ${label}`, r.types.includes(type), r);
}

console.log('\nRollback');
await db.exec(DOWN);
check('rollback restores the previous definition exactly', (await definition()) === before);
const rolledBack = await scan('REMOTE WORK OPPORTUNITY', 'Check out my portfolio for details!');
check('after rollback the new wording no longer matches', rolledBack.types.length === 0, rolledBack);

console.log(`\n${pass} passed, ${fail} failed`);
await db.close();
process.exit(fail === 0 ? 0 : 1);
