#!/usr/bin/env node
/* scripts/apply-staging-migrations.js
 *
 * Applies to STAGING the migrations that check-staging-migrations.js reports as
 * missing, and records each one's version. `supabase db push` can't do this:
 * staging's ledger is incomplete before the baseline, so a push would re-run old
 * files, including one left unapplied on purpose.
 *
 * Run it from the "Sync staging edge functions" workflow (mode: migrate).
 *
 *   - It connects only when the URL names the staging project.
 *   - Each file and its ledger row commit together, or not at all. The first
 *     failure stops the run.
 *   - All files are checked before the first one runs. It refuses a file it can't
 *     run in one transaction, and a missing file that redefines a function a
 *     LATER, already recorded migration also defines: running the older file last
 *     would put the old function back.
 *
 *   DATABASE_URL=postgres://... node scripts/apply-staging-migrations.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { connectStaging, missingMigrations, DIR } = require('./check-staging-migrations.js');

const FUNCTION_RE = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?"?([a-z0-9_]+)"?\s*\(/gi;
const stripComments = (sql) => sql.replace(/^\s*--.*$/gm, '');
const functionsIn = (sql) => new Set([...stripComments(sql).matchAll(FUNCTION_RE)].map((m) => m[1].toLowerCase()));

/** The file's own BEGIN;/COMMIT; removed, so the ledger row can share its transaction. */
function transactionBody(file, sql) {
  const code = stripComments(sql);
  if (/\bCONCURRENTLY\b/i.test(code)) throw new Error(`${file} uses CONCURRENTLY, which can't run in a transaction. Apply it by hand.`);
  const begins = sql.match(/^BEGIN;[ \t]*$/gim) || [];
  const commits = sql.match(/^COMMIT;[ \t]*$/gim) || [];
  if (!begins.length && !commits.length) return sql;
  const wrapped = begins.length === 1 && commits.length === 1 && /^\s*BEGIN;/i.test(code) && /COMMIT;\s*$/i.test(code);
  if (!wrapped) throw new Error(`${file} is not one BEGIN; ... COMMIT; block. Apply it by hand.`);
  return sql.replace(/^BEGIN;[ \t]*$/im, '').replace(/^COMMIT;[ \t]*$/im, '');
}

/** What to run, in order. Throws before anything runs if a file isn't safe to apply this way. */
function planMigrations(files, ledger, read, baseline) {
  const missing = missingMigrations(files, ledger, baseline);
  const recorded = files.filter((f) => /^\d{14}_.+\.sql$/.test(f) && !missing.includes(f));
  return missing.map((file) => {
    const sql = read(file);
    const mine = functionsIn(sql);
    for (const later of recorded.filter((f) => f > file)) {
      const clash = [...functionsIn(read(later))].filter((fn) => mine.has(fn));
      if (clash.length) throw new Error(`${file} redefines ${clash.join(', ')}, which ${later} (already on staging) defines later. Apply it by hand.`);
    }
    const [, version, name] = file.match(/^(\d{14})_(.+)\.sql$/);
    return { file, version, name, body: transactionBody(file, sql) };
  });
}

/** `client.query` must accept a multi-statement string (node-postgres does). */
async function applyPlan(client, plan, log = console.log) {
  for (const { file, version, name, body } of plan) {
    await client.query('BEGIN');
    try {
      await client.query(body);
      await client.query('INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ($1, $2)', [version, name]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw new Error(`${file} failed and was rolled back: ${e.message}`);
    }
    log(`Applied to staging: ${file}`);
  }
}

async function main() {
  const client = await connectStaging(process.env.DATABASE_URL);
  try {
    const { rows } = await client.query('SELECT version, name FROM supabase_migrations.schema_migrations');
    const plan = planMigrations(fs.readdirSync(DIR), rows, (f) => fs.readFileSync(path.join(DIR, f), 'utf8'));
    if (!plan.length) console.log('Staging already has every migration.');
    // Fail instead of queueing behind, and so blocking, other staging traffic.
    await client.query("SET lock_timeout = '10s'");
    await applyPlan(client, plan);
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`::error::${e.message}`);
    process.exit(1);
  });
}

module.exports = { planMigrations, applyPlan };
