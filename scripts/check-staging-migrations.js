#!/usr/bin/env node
/* scripts/check-staging-migrations.js
 *
 * Fails if a migration in this checkout is not recorded on staging. Functions
 * depend on database objects, so staging's functions must not move ahead of its
 * schema (the production workflow has the RLS gate for the same reason).
 *
 * Read-only. Looks only at versions after BASELINE: staging's ledger is
 * incomplete before that (objects exist without a row, or under a different
 * version), so older files can't be judged from it. Compared object by object on
 * 2026-12-14. Known not applied before the baseline, on purpose:
 *   20261210120000_dispute_auto_escalation  its first run flags old disputes.
 * Do not raise BASELINE to silence a failure: apply the migration to staging
 * (scripts/apply-staging-migrations.js, or this workflow's `migrate` mode).
 *
 *   DATABASE_URL=postgres://... node scripts/check-staging-migrations.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const BASELINE = '20261211200000';
const DIR = path.resolve(__dirname, '..', 'supabase', 'migrations');

/** Migration files after the baseline with no ledger row by version or by name. */
function missingMigrations(files, ledger, baseline = BASELINE) {
  const versions = new Set(ledger.map((r) => r.version));
  const names = new Set(ledger.map((r) => r.name));
  return files
    .map((f) => f.match(/^(\d{14})_(.+)\.sql$/))
    .filter((m) => m && m[1] > baseline)
    // apply_migration records a fresh version, so the name counts too.
    .filter((m) => !versions.has(m[1]) && !names.has(m[2]))
    .map((m) => m[0])
    .sort();
}

/** Connects to staging and nothing else. */
async function connectStaging(url) {
  if (!url) throw new Error('DATABASE_URL is not set; staging migrations were NOT checked');
  const { production, staging } = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '..', 'lib', 'config', 'supabase-refs.json'), 'utf8')
  ).byAppEnv;
  // The ref is in the host, or in the username on a pooler URL.
  if (url.includes(production)) throw new Error('Refusing: DATABASE_URL is production, this is for staging');
  if (!url.includes(staging)) throw new Error('Refusing: DATABASE_URL does not name the staging project');

  const { Client } = require('pg');
  const client = new Client({ connectionString: url, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 15000 });
  await client.connect();
  return client;
}

async function main() {
  const client = await connectStaging(process.env.DATABASE_URL);
  try {
    await client.query('BEGIN READ ONLY');
    const { rows } = await client.query('SELECT version, name FROM supabase_migrations.schema_migrations');
    const missing = missingMigrations(fs.readdirSync(DIR), rows);
    if (missing.length) {
      console.log(`::error::Not applied to staging: ${missing.join(', ')}. Run this workflow from main with mode: migrate.`);
      process.exitCode = 1;
    } else {
      console.log(`Every migration after ${BASELINE} is recorded on staging.`);
    }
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

module.exports = { connectStaging, missingMigrations, BASELINE, DIR };
