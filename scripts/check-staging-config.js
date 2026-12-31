#!/usr/bin/env node
/* scripts/check-staging-config.js
 *
 * Fails if staging can't deliver notifications the way production does. Until
 * 2026-12-31 its vault had no SUPABASE_SERVICE_ROLE_KEY: every database job that
 * calls an edge function gave up with a warning, 3,469 notifications sat unsent
 * for months, and nothing reported it.
 *
 * Read-only. Prints names and counts, never values.
 *
 *   DATABASE_URL=postgres://... node scripts/check-staging-config.js
 */
'use strict';

const { connectStaging } = require('./check-staging-migrations');

// Names the database functions and cron jobs read from the vault.
const REQUIRED_VAULT = [
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'edge_function_base_url',
  'expire_bounty_requests_cron_secret',
  'reconciliation_cron_secret',
];

/** What is wrong, as sentences. Empty when staging is healthy. */
function problems({ vault, failingJobs, stuck }) {
  const missing = REQUIRED_VAULT.filter((name) => !vault.includes(name));
  const out = [];
  if (missing.length) out.push(`Missing from staging's vault: ${missing.join(', ')}`);
  if (failingJobs.length) out.push(`Cron jobs whose last 3 runs all failed: ${failingJobs.join(', ')}`);
  if (stuck > 0) out.push(`${stuck} notification(s) unsent for over an hour`);
  return out;
}

async function main() {
  const client = await connectStaging(process.env.DATABASE_URL);
  try {
    await client.query('BEGIN READ ONLY');
    const vault = await client.query('SELECT name FROM vault.secrets WHERE name IS NOT NULL');
    const jobs = await client.query(`
      SELECT j.jobname FROM cron.job j
      CROSS JOIN LATERAL (
        SELECT d.status FROM cron.job_run_details d
        WHERE d.jobid = j.jobid AND d.status IN ('succeeded', 'failed')
        ORDER BY d.start_time DESC LIMIT 3) last
      WHERE j.active
      GROUP BY j.jobname
      HAVING count(*) = 3 AND bool_and(last.status = 'failed')
      ORDER BY 1`);
    const outbox = await client.query(`
      SELECT count(*)::int AS n FROM public.notifications_outbox
      WHERE (status = 'pending' OR (status = 'failed' AND attempts < 5))
        AND created_at < now() - interval '1 hour'
        AND (scheduled_at IS NULL OR scheduled_at < now() + interval '5 minutes')`);
    const found = problems({
      vault: vault.rows.map((r) => r.name),
      failingJobs: jobs.rows.map((r) => r.jobname),
      stuck: outbox.rows[0].n,
    });
    for (const p of found) console.log(`::error::${p}`);
    if (found.length) process.exitCode = 1;
    else console.log('Staging can deliver notifications: vault, cron jobs and outbox are healthy.');
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`::error::${e.message}`);
    process.exit(2);
  });
}

module.exports = { problems, REQUIRED_VAULT };
