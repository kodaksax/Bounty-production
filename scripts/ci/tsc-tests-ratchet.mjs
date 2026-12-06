#!/usr/bin/env node
/* scripts/ci/tsc-tests-ratchet.mjs
 *
 * Type-checks the test files (tsconfig.tests.json) and fails on any type
 * error that is not in the recorded backlog (scripts/ci/tsc-tests-baseline.json).
 *
 * Why: no test file was ever type-checked (tsconfig.json excludes them and
 * ts-jest uses isolatedModules). Tests kept calling functions with signatures
 * those functions no longer had. Some crashed at runtime; at least one passed
 * silently, verifying nothing. On 2026-12-05 there were 300+ such errors in
 * existing tests. Fixing them all at once would collide with every open PR,
 * so they are recorded as a baseline, and the gate is: no NEW ones.
 *
 * The baseline counts errors per (file, TS code). Line numbers move with
 * unrelated edits, and message text is not stable either: TypeScript prints
 * union members in program-dependent order, and inference changes when other
 * files change. So a file failing with more TS2554s than recorded fails the
 * gate, whatever the lines or wording. Only errors located in
 * test files (__tests__/, tests/) are gated. Errors in imported app code are
 * the app type check's job, and errors in imported Deno edge-function code are
 * `deno check`'s job; both are reported here as out of scope.
 *
 *   node scripts/ci/tsc-tests-ratchet.mjs           check (CI)
 *   node scripts/ci/tsc-tests-ratchet.mjs --update  rewrite the baseline
 *
 * Only run --update to record errors you FIXED (the baseline shrinks). Adding
 * errors to the baseline to get a green check defeats the gate; fix the test.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASELINE = path.join(REPO, 'scripts', 'ci', 'tsc-tests-baseline.json');
const update = process.argv.includes('--update');
const IN_SCOPE = /^(__tests__|tests)\//;

const tscBin = path.join(REPO, 'node_modules', 'typescript', 'bin', 'tsc');
const r = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.tests.json', '--pretty', 'false'], {
  cwd: REPO,
  encoding: 'utf8',
  maxBuffer: 256 * 1024 * 1024,
});
if (r.error || (r.status !== 0 && r.status !== 1 && r.status !== 2)) {
  fail(`tsc did not run: ${r.error ? r.error.message : `exit ${r.status}`}\n${r.stderr}`);
}

// Normalise machine-specific absolute paths so keys match across machines.
const norm = (s) =>
  s
    .replace(/(?:[A-Za-z]:)?[\\/][^'"\s]*?[\\/]node_modules[\\/]/g, 'node_modules/')
    .split(REPO.replace(/\\/g, '/'))
    .join('.')
    .split(REPO)
    .join('.');

const ERR = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const all = [];
for (const line of `${r.stdout}`.split(/\r?\n/)) {
  const m = ERR.exec(line);
  if (!m) continue; // continuation lines of multi-line messages
  const file = m[1].replace(/\\/g, '/');
  all.push({ file, line: Number(m[2]), code: m[4], msg: norm(m[5]), key: `${file} | ${m[4]}` });
}
if (r.status !== 0 && all.length === 0) {
  fail(`tsc exited ${r.status} but printed no parseable errors:\n${r.stdout}\n${r.stderr}`);
}

const gated = all.filter((e) => IN_SCOPE.test(e.file));
const outOfScope = all.length - gated.length;
const current = new Map();
for (const e of gated) current.set(e.key, (current.get(e.key) || 0) + 1);

if (update) {
  const sorted = Object.fromEntries([...current.entries()].sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(
    BASELINE,
    `${JSON.stringify(
      {
        _comment:
          'Type errors in test files that existed when the gate was added (2026-12-05). CI fails on any error not listed here. Shrink this by fixing tests and running `node scripts/ci/tsc-tests-ratchet.mjs --update`; never grow it to get a green check.',
        total: gated.length,
        errors: sorted,
      },
      null,
      2
    )}\n`
  );
  console.log(`Baseline written: ${gated.length} errors in ${new Set(gated.map((e) => e.file)).size} test files.`);
  process.exit(0);
}

let baseline;
try {
  baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8')).errors;
} catch (e) {
  fail(`cannot read ${path.relative(REPO, BASELINE)}: ${e.message}`);
}

// A (file, code) pair with more errors than recorded has new errors. Which
// occurrences are the new ones cannot be told, so all of them are listed.
const over = [...current.entries()]
  .filter(([k, n]) => n > (baseline[k] || 0))
  .map(([k, n]) => ({ key: k, extra: n - (baseline[k] || 0), errors: gated.filter((e) => e.key === k) }));
const newCount = over.reduce((a, o) => a + o.extra, 0);
const baselineTotal = Object.values(baseline).reduce((a, b) => a + b, 0);
const fixed = Object.entries(baseline).reduce((a, [k, n]) => a + Math.max(0, n - (current.get(k) || 0)), 0);

const out = [];
out.push(`## Test files type check: ${newCount ? 'FAILED' : 'passed'}`);
out.push('');
out.push(`- New type errors in test files (gated): **${newCount}**`);
out.push(`- Recorded backlog still present (not gated, not verified as type-correct): ${gated.length - newCount} of ${baselineTotal}`);
if (fixed) out.push(`- Backlog errors fixed by this change: ${fixed}. Run \`node scripts/ci/tsc-tests-ratchet.mjs --update\` to lock that in.`);
if (outOfScope) out.push(`- Errors in imported non-test code (checked elsewhere: app type check, deno check): ${outOfScope}`);
out.push('');
if (newCount) {
  out.push('### New errors');
  out.push('A test that does not type-check often calls code with a signature it no longer has; it can pass while verifying nothing.');
  out.push('');
  for (const o of over) {
    const [file, code] = o.key.split(' | ');
    const recorded = baseline[o.key] || 0;
    out.push(`- \`${file}\` ${code}: ${o.errors.length} now, ${recorded} recorded${recorded ? ' (the new one is among these)' : ''}`);
    for (const e of o.errors) {
      out.push(`  - line ${e.line}: ${e.msg.replace(/[<>]/g, '')}`);
      console.log(`::error file=${e.file},line=${e.line}::${e.code}: ${e.msg}`);
    }
  }
  out.push('');
}
const text = `${out.join('\n')}\n`;
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
console.log(text);
process.exit(newCount ? 1 : 0);

function fail(msg) {
  console.log(`::error title=Test type check::${msg.split('\n')[0]}`);
  console.error(msg);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Test files type check: COULD NOT RUN\n\n\`\`\`\n${msg.slice(0, 3000)}\n\`\`\`\n`);
  }
  process.exit(1);
}
