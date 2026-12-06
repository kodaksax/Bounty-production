#!/usr/bin/env node
/* scripts/ci/audit-gate.mjs
 *
 * The "Security Audit" check, made truthful.
 *
 * Before: `npm audit --audit-level=moderate` ran with continue-on-error, so the
 * required check was green while the audit itself failed (150 advisories, 6
 * critical, on main at e001b4e3). Green meant nothing.
 *
 * Now the check has one stated meaning, and it fails when that is not true:
 *
 *   GATE: this change introduces no new high or critical advisory.
 *         (The head lockfile is compared with the base commit's lockfile.)
 *
 * Advisories that already exist on the base are pre-existing debt. They are
 * not gated, because gating them would block every PR until the debt is
 * paid, which is the owner's call. They are reported in full in the job
 * summary and as a warning annotation, never hidden.
 *
 * With no base to compare against (workflow_dispatch, first push of a
 * branch), the gate is reported as NOT EVALUATED, not as passed.
 *
 * If npm audit cannot run (registry outage, malformed lockfile), the gate
 * fails with "could not verify": an unverified change is not a passing one.
 *
 * Env: BASE_SHA  the commit to compare against (PR base or push `before`).
 * Uses `npm audit --package-lock-only`, so no install is needed.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GATED = new Set(['critical', 'high']);
const SEVERITIES = ['critical', 'high', 'moderate', 'low', 'info'];
const baseSha = (process.env.BASE_SHA || '').trim();
const lines = [];
const emit = (s = '') => lines.push(s);

function audit(dir) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = spawnSync('npm', ['audit', '--json', '--package-lock-only'], {
      cwd: dir,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      shell: process.platform === 'win32',
    });
    try {
      const j = JSON.parse(r.stdout);
      if (j.metadata && j.vulnerabilities) return j;
      if (j.error) throw new Error(`${j.error.code}: ${j.error.summary}`);
      throw new Error('unexpected npm audit output');
    } catch (e) {
      if (attempt === 2) throw new Error(`npm audit failed in ${dir}: ${e.message}\n${(r.stderr || '').slice(0, 800)}`);
    }
  }
}

// One entry per (vulnerable package, advisory).
function advisories(report) {
  const m = new Map();
  for (const v of Object.values(report.vulnerabilities)) {
    for (const via of v.via) {
      if (typeof via !== 'object') continue;
      const key = `${via.name}|${via.source}`;
      if (!m.has(key)) m.set(key, { pkg: via.name, title: via.title, url: via.url, severity: via.severity, range: via.range });
    }
  }
  return m;
}

const counts = (r) => SEVERITIES.map((s) => `${r.metadata.vulnerabilities[s] || 0} ${s}`).join(', ');
const fmt = (a) => `- **${a.severity}** \`${a.pkg}\` ${a.range ? `(${a.range})` : ''}: [${a.title}](${a.url})`;

let exitCode = 0;
let head;
try {
  head = audit(process.cwd());
} catch (e) {
  emit('## Security Audit: COULD NOT VERIFY');
  emit('');
  emit('`npm audit` did not produce a report for this commit, so nothing about its dependencies was verified.');
  emit('');
  emit('```');
  emit(e.message);
  emit('```');
  finish(1, `npm audit could not run; dependency security is unverified. ${e.message.split('\n')[0]}`);
}

const headAdv = advisories(head);
let gateLine;

if (!baseSha || /^0+$/.test(baseSha)) {
  gateLine = 'NOT EVALUATED: there is no base commit to compare against (manual run or new branch). Nothing was gated.';
} else {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-base-'));
  let baseAdv;
  try {
    const show = (f) => execFileSync('git', ['show', `${baseSha}:${f}`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    fs.writeFileSync(path.join(tmp, 'package.json'), show('package.json'));
    fs.writeFileSync(path.join(tmp, 'package-lock.json'), show('package-lock.json'));
    baseAdv = advisories(audit(tmp));
  } catch (e) {
    emit('## Security Audit: COULD NOT VERIFY');
    emit('');
    emit(`The base commit \`${baseSha.slice(0, 8)}\` could not be audited, so new advisories cannot be told apart from existing ones.`);
    emit('');
    emit('```');
    emit(String(e.message).slice(0, 2000));
    emit('```');
    finish(1, `could not audit base ${baseSha.slice(0, 8)}; the new-advisory gate is unverified.`);
  }
  const introduced = [...headAdv.entries()].filter(([k, a]) => GATED.has(a.severity) && !baseAdv.has(k)).map(([, a]) => a);
  const resolved = [...baseAdv.entries()].filter(([k, a]) => GATED.has(a.severity) && !headAdv.has(k)).length;
  if (introduced.length) {
    exitCode = 1;
    gateLine = `**FAILED: this change introduces ${introduced.length} new high/critical advisor${introduced.length === 1 ? 'y' : 'ies'}** (compared with base \`${baseSha.slice(0, 8)}\`).`;
    emit(`## Security Audit: FAILED`);
    emit('');
    emit(gateLine);
    emit('');
    for (const a of introduced) {
      emit(fmt(a));
      console.log(`::error::New ${a.severity} advisory introduced: ${a.pkg}: ${a.title} (${a.url})`);
    }
    emit('');
  } else {
    gateLine = `PASSED: no new high/critical advisories compared with base \`${baseSha.slice(0, 8)}\`${resolved ? `; this change resolves ${resolved}` : ''}.`;
  }
}

if (!exitCode) {
  emit('## Security Audit');
  emit('');
  emit(`Gate (new high/critical advisories): ${gateLine}`);
  emit('');
}

const debt = [...headAdv.values()].filter((a) => GATED.has(a.severity));
emit(`### Dependency advisories present on this commit (pre-existing debt, NOT gated)`);
emit('');
emit(`npm audit: ${counts(head)}. Total ${head.metadata.vulnerabilities.total}.`);
emit('');
if (debt.length) {
  emit('<details><summary>High and critical advisories</summary>');
  emit('');
  for (const a of debt.sort((x, y) => SEVERITIES.indexOf(x.severity) - SEVERITIES.indexOf(y.severity) || x.pkg.localeCompare(y.pkg))) emit(fmt(a));
  emit('');
  emit('</details>');
  const c = head.metadata.vulnerabilities;
  console.log(
    `::warning title=Dependency audit::npm audit reports ${c.critical} critical and ${c.high} high advisories on this commit. They are pre-existing and not gated; see the Security Audit job summary.`
  );
}
finish(exitCode);

function finish(code, errorAnnotation) {
  if (errorAnnotation) console.log(`::error title=Security Audit::${errorAnnotation}`);
  const text = `${lines.join('\n')}\n`;
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  else process.stdout.write(text);
  if (process.env.GITHUB_OUTPUT) {
    const c = head ? head.metadata.vulnerabilities : null;
    const gate = code ? 'failed' : baseSha && !/^0+$/.test(baseSha) ? 'passed' : 'not-evaluated';
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `gate=${gate}\ndebt=${c ? `${c.critical} critical, ${c.high} high, ${c.moderate} moderate, ${c.low} low` : 'unknown'}\n`
    );
  }
  process.exit(code);
}
