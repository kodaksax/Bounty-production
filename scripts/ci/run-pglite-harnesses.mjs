#!/usr/bin/env node
/* scripts/ci/run-pglite-harnesses.mjs
 *
 * Runs every scripts/verify-*-pglite.{mjs,js} harness: functional checks of
 * migrations, RPCs and RLS on an in-process PostgreSQL (PGlite). Until this
 * runner existed, none of them ran in CI, so no CI check executed the
 * financial SQL (escrow, refunds, adjustments) that production runs.
 *
 * Each harness is a standalone script that exits non-zero when any check
 * fails. This runner:
 *   - discovers harnesses by file name, so a new one needs no registration;
 *   - runs each in its own process with a timeout;
 *   - prints the full output of every harness, grouped, and the failing
 *     ones' output again at the end;
 *   - writes a per-harness table to $GITHUB_STEP_SUMMARY when set;
 *   - exits 1 if any harness fails or times out, or if none were found
 *     (an empty run must not read as a pass).
 *
 * The harnesses are hermetic: they build their schema in memory from
 * supabase/migrations and supabase/rollbacks, and need no network, secrets
 * or database URL. Do not add one that connects to a real database; those
 * belong in the scheduled staging workflows, not in PR CI.
 *
 * Usage:
 *   PGLITE_DIR=/path/with/node_modules/@electric-sql/pglite \
 *     node scripts/ci/run-pglite-harnesses.mjs [--list] [name-filter]
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPTS = path.join(REPO, 'scripts');
const TIMEOUT_MS = Number(process.env.PGLITE_HARNESS_TIMEOUT_MS || 10 * 60 * 1000);
const HARNESS_RE = /^verify-.+-pglite\.(mjs|js)$/;

const args = process.argv.slice(2);
const listOnly = args.includes('--list');
const filter = args.find((a) => !a.startsWith('--'));

const harnesses = fs
  .readdirSync(SCRIPTS)
  .filter((f) => HARNESS_RE.test(f))
  .filter((f) => !filter || f.includes(filter))
  .sort();

if (listOnly) {
  for (const h of harnesses) console.log(`scripts/${h}`);
  process.exit(0);
}

if (harnesses.length === 0) {
  console.log(`::error::No PGlite harnesses matched scripts/verify-*-pglite.{mjs,js}${filter ? ` with filter "${filter}"` : ''}. Nothing was verified.`);
  writeSummary([], 'No harnesses found: nothing was verified.');
  process.exit(1);
}

// The exit code is the only verdict. Do not count "ok"/"FAIL" lines: the
// harnesses print in different formats, and several deliberately print FAIL
// lines for their "before the migration" run, which proves the defect
// reproduces against the old SQL.

const results = [];
for (const h of harnesses) {
  const rel = `scripts/${h}`;
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, h)], {
    cwd: REPO,
    env: process.env,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const output = `${r.stdout || ''}${r.stderr ? `\n[stderr]\n${r.stderr}` : ''}`;
  let verdict;
  if (r.error && r.error.code === 'ETIMEDOUT') verdict = 'timeout';
  else if (r.error) verdict = 'error';
  else if (r.signal) verdict = `killed (${r.signal})`;
  else verdict = r.status === 0 ? 'pass' : `fail (exit ${r.status})`;
  results.push({ rel, verdict, seconds, output });

  console.log(`::group::${verdict === 'pass' ? 'PASS' : 'FAIL'} ${rel} (${seconds}s)`);
  console.log(output.trimEnd());
  if (r.error) console.log(`[runner] ${r.error.message}`);
  console.log('::endgroup::');
  if (verdict !== 'pass') {
    console.log(`::error file=${rel}::PGlite harness ${verdict}. Its output is in the log group above.`);
  }
}

const failed = results.filter((r) => r.verdict !== 'pass');
console.log('');
console.log(`PGlite harnesses: ${results.length - failed.length} passed, ${failed.length} failed, ${results.length} run.`);
for (const f of failed) {
  console.log(`\n===== ${f.rel}: ${f.verdict} =====\n${f.output.trimEnd().split('\n').slice(-60).join('\n')}`);
}
writeSummary(results);
process.exit(failed.length ? 1 : 0);

function writeSummary(rows, note) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  const lines = ['## Database behavior (PGlite harnesses)', ''];
  if (note) lines.push(note, '');
  if (rows.length) {
    const nFail = rows.filter((r) => r.verdict !== 'pass').length;
    lines.push(
      nFail
        ? `**${nFail} of ${rows.length} harnesses FAILED.**`
        : `All ${rows.length} harnesses passed.`,
      '',
      'These run the real migration/RPC SQL on an in-process PostgreSQL. They do not touch staging or production.',
      "Each harness's exit code is its verdict; its individual checks are in the job log.",
      '',
      '| Harness | Result | Time |',
      '| --- | --- | --- |',
      ...rows.map(
        (r) => `| \`${r.rel}\` | ${r.verdict === 'pass' ? 'pass' : `**${r.verdict}**`} | ${r.seconds}s |`
      ),
      ''
    );
  }
  fs.appendFileSync(file, `${lines.join('\n')}\n`);
}
