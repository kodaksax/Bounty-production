#!/usr/bin/env node
/* scripts/ci/jest-summary.mjs
 *
 * Turns Jest's --json output into a job summary that separates what was
 * verified from what was not. A green Jest step says only that no test
 * failed. It does not say how many tests were skipped or left as todo,
 * or which ones. This summary names them, so a skipped payment test cannot
 * pass for a passing one.
 *
 * Usage: node scripts/ci/jest-summary.mjs jest-results.json [label]
 * Writes to $GITHUB_STEP_SUMMARY when set, otherwise to stdout.
 * Exits 1 if the results file is missing or unreadable (Jest crashed before
 * reporting), so "no results" can never read as "no failures".
 */
import fs from 'node:fs';
import path from 'node:path';

const [file, label = 'Jest'] = process.argv.slice(2);
const out = [];
const emit = (s = '') => out.push(s);

let r;
try {
  r = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (e) {
  emit(`## ${label}: NO RESULTS`);
  emit('');
  emit(`Jest produced no readable results file (\`${file}\`): ${e.message}.`);
  emit('Nothing in this run counts as verified.');
  flush();
  console.log(`::error::Jest results file ${file} is missing or unreadable; the suite did not report.`);
  process.exit(1);
}

const rel = (p) => path.relative(process.cwd(), p).split(path.sep).join('/');
const NOT_RUN = new Set(['pending', 'skipped', 'disabled']);
const failed = [];
const skipped = new Map();
const todo = new Map();
const wholeSuiteSkipped = [];
const suiteErrors = [];

for (const suite of r.testResults || []) {
  const name = rel(suite.name);
  const a = suite.assertionResults || [];
  if (suite.status === 'failed' && a.every((t) => t.status !== 'failed')) {
    // Suite failed to run at all (syntax error, import crash, hook failure).
    suiteErrors.push({ name, message: (suite.message || '').split('\n').slice(0, 6).join(' ').slice(0, 300) });
  }
  if (a.length && a.every((t) => NOT_RUN.has(t.status) || t.status === 'todo')) wholeSuiteSkipped.push(name);
  for (const t of a) {
    if (t.status === 'failed') failed.push(`${name} › ${t.fullName}`);
    else if (NOT_RUN.has(t.status)) push(skipped, name, t.fullName);
    else if (t.status === 'todo') push(todo, name, t.fullName);
  }
}

function push(map, k, v) {
  if (!map.has(k)) map.set(k, []);
  map.get(k).push(v);
}

const ok = r.success && failed.length === 0 && suiteErrors.length === 0;
emit(`## ${label}: ${ok ? 'passed' : 'FAILED'}`);
emit('');
emit('| | Suites | Tests |');
emit('| --- | --- | --- |');
emit(`| Passed (verified) | ${r.numPassedTestSuites} | ${r.numPassedTests} |`);
emit(`| Failed | ${r.numFailedTestSuites} | ${r.numFailedTests} |`);
emit(`| Skipped (NOT verified) | ${r.numPendingTestSuites} | ${r.numPendingTests} |`);
emit(`| Todo (NOT written) | | ${r.numTodoTests} |`);
emit(`| Total | ${r.numTotalTestSuites} | ${r.numTotalTests} |`);
emit('');

if (suiteErrors.length) {
  emit(`### Suites that failed to run (${suiteErrors.length})`);
  for (const s of suiteErrors) emit(`- \`${s.name}\`: ${s.message}`);
  emit('');
}
if (failed.length) {
  emit(`### Failed tests (${failed.length})`);
  for (const f of failed.slice(0, 100)) emit(`- ${f}`);
  if (failed.length > 100) emit(`- … and ${failed.length - 100} more (see the job log)`);
  emit('');
}
if (wholeSuiteSkipped.length) {
  emit(`### Suites skipped entirely (${wholeSuiteSkipped.length}). Nothing in these ran.`);
  for (const s of wholeSuiteSkipped) emit(`- \`${s}\``);
  emit('');
}
listSection('Skipped tests: these did not run and are not verified', skipped);
listSection('Todo tests: placeholders with no test body', todo);

flush();
process.exit(0);

function listSection(title, map) {
  const n = [...map.values()].reduce((a, b) => a + b.length, 0);
  if (!n) return;
  emit(`<details><summary>${title} (${n} in ${map.size} files)</summary>`);
  emit('');
  for (const [f, tests] of [...map.entries()].sort()) {
    emit(`- \`${f}\``);
    for (const t of tests) emit(`  - ${t.replace(/[<>]/g, '')}`);
  }
  emit('');
  emit('</details>');
  emit('');
}

function flush() {
  const text = `${out.join('\n')}\n`;
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  else process.stdout.write(text);
}
