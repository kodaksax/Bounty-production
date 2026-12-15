#!/usr/bin/env node
/* scripts/sync-staging-functions.mjs
 *
 * Keeps STAGING's edge functions equal to this checkout.
 *
 *   node scripts/sync-staging-functions.mjs            report only; exit 1 on drift
 *   node scripts/sync-staging-functions.mjs --deploy   deploy what differs, then re-check
 *   ... [function ...]                                 limit to these functions
 *
 * Why: deploy-edge-functions.yml deploys to production only. By 2026-12-14
 * staging's payment functions were two to three months old and three were stubs
 * pointing at old commits, so payment tests there said nothing about main.
 *
 * It compares what is DEPLOYED (downloaded source and verify_jwt) with the
 * repo, not what a push changed, so a failed run, a hand deploy or a dashboard
 * edit is caught too.
 *
 * STAGING_HOLD_FUNCTIONS="wallet connect": leave these alone, e.g. while a PR
 * branch is being tested on staging. They are listed, never deployed.
 *
 * Staging only: the project ref comes from lib/config/supabase-refs.json and
 * the script refuses to run if it is production's. Needs SUPABASE_ACCESS_TOKEN
 * or a logged-in CLI. Functions on staging that are not in the repo are ignored.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FUNCTIONS = path.join(REPO, 'supabase', 'functions');
const PARALLEL_DOWNLOADS = 3;

export function stagingRef(refs) {
  const { staging, production } = refs.byAppEnv;
  if (!staging || !production || staging === production) {
    throw new Error('Refusing: supabase-refs.json does not name a staging project separate from production');
  }
  return staging;
}

/** [functions.<name>] verify_jwt from config.toml; the CLI default is true. */
export function verifyJwtByFunction(toml) {
  const out = new Map();
  let current = null;
  for (const line of toml.split(/\r?\n/)) {
    const section = line.match(/^\s*\[(.+?)\]\s*$/);
    if (section) {
      current = section[1].match(/^functions\.([\w-]+)$/)?.[1] ?? null;
      if (current && !out.has(current)) out.set(current, true);
      continue;
    }
    const value = line.match(/^\s*verify_jwt\s*=\s*(true|false)\b/);
    if (current && value) out.set(current, value[1] === 'true');
  }
  return out;
}

const lf = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

/**
 * Deployed files that are missing from, or differ in, the repo. Both arguments
 * are repo roots: a function can import from lib/, outside supabase/functions.
 */
export function changedFiles(deployed, source) {
  return fs
    .readdirSync(deployed, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(deployed, path.join(e.parentPath ?? e.path, e.name)))
    .filter((rel) => {
      const mine = path.join(source, rel);
      return !fs.existsSync(mine) || lf(mine) !== lf(path.join(deployed, rel));
    })
    .map((rel) => rel.split(path.sep).join('/'))
    .filter((rel) => !rel.startsWith('supabase/.temp/')) // the CLI's own cache
    .sort();
}

/**
 * What to do with one function.
 *   same | drift | missing (not on staging) | unchecked (source can't be downloaded)
 */
export function classify({ live, download, wantJwt }) {
  if (!live) return { state: 'missing', why: 'not deployed' };
  const why = [];
  if (live.verify_jwt !== wantJwt) why.push(`verify_jwt is ${live.verify_jwt}, config.toml says ${wantJwt}`);
  if (download.changed?.length) why.push(`differs: ${download.changed.join(', ')}`);
  if (why.length) return { state: 'drift', why: why.join('; ') };
  if (!download.ok) return { state: 'unchecked', why: download.error };
  return { state: 'same', why: '' };
}

function supabase(args) {
  // CI sets SUPABASE_BIN to the CLI it pinned; locally use that same version.
  const bin = process.env.SUPABASE_BIN;
  return bin
    ? run(bin, args, { cwd: REPO, maxBuffer: 64 * 1024 * 1024 })
    : run('npx', ['-y', 'supabase@2.93.1', ...args], { cwd: REPO, maxBuffer: 64 * 1024 * 1024, shell: process.platform === 'win32' });
}

async function download(fn, ref, root) {
  // One directory each: every download writes its own copy of _shared/.
  const dir = path.join(root, fn);
  fs.mkdirSync(path.join(dir, 'supabase'), { recursive: true });
  let error = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await supabase(['functions', 'download', fn, '--project-ref', ref, '--use-api', '--workdir', dir]);
      // An empty download must not read as "no differences".
      if (!fs.existsSync(path.join(dir, 'supabase', 'functions', fn))) throw new Error('download returned no source');
      return { ok: true, changed: changedFiles(dir, REPO) };
    } catch (e) {
      error = String(e.stderr || e.message).trim().split('\n').filter((l) => !/new version|recommend/i.test(l)).pop()?.slice(0, 160) ?? 'failed';
    }
  }
  return { ok: false, error };
}

async function inspect(names, ref, jwt) {
  const live = new Map(JSON.parse((await supabase(['functions', 'list', '--project-ref', ref, '-o', 'json'])).stdout).map((f) => [f.slug, f]));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'staging-fns-'));
  const results = new Map();
  const queue = [...names];
  try {
    await Promise.all(
      Array.from({ length: PARALLEL_DOWNLOADS }, async () => {
        for (let fn = queue.shift(); fn; fn = queue.shift()) {
          const onStaging = live.get(fn);
          results.set(fn, classify({ live: onStaging, download: onStaging ? await download(fn, ref, root) : {}, wantJwt: jwt.get(fn) ?? true }));
        }
      })
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  return results;
}

function report(title, results, held) {
  const lines = names(results).map((fn) => {
    const { state, why } = results.get(fn);
    return `| ${fn} | ${held.has(fn) && state !== 'same' ? `${state} (held)` : state} | ${why} |`;
  });
  const md = [`## ${title}`, '', '| Function | State | Detail |', '|---|---|---|', ...lines, ''].join('\n');
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
}
const names = (results) => [...results.keys()].sort();

async function main() {
  const args = process.argv.slice(2);
  const deploy = args.includes('--deploy');
  const only = args.filter((a) => !a.startsWith('--'));
  const unknownFlag = args.find((a) => a.startsWith('--') && a !== '--deploy');
  if (unknownFlag) throw new Error(`Unknown option ${unknownFlag}`);

  const ref = stagingRef(JSON.parse(fs.readFileSync(path.join(REPO, 'lib', 'config', 'supabase-refs.json'), 'utf8')));
  const jwt = verifyJwtByFunction(fs.readFileSync(path.join(REPO, 'supabase', 'config.toml'), 'utf8'));
  const all = fs
    .readdirSync(FUNCTIONS, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(FUNCTIONS, e.name, 'index.ts')))
    .map((e) => e.name)
    .sort();
  const unknown = only.filter((f) => !all.includes(f));
  if (unknown.length) throw new Error(`Not a function in supabase/functions: ${unknown.join(', ')}`);
  const held = new Set((process.env.STAGING_HOLD_FUNCTIONS ?? '').split(/[\s,]+/).filter(Boolean));

  let results = await inspect(only.length ? only : all, ref, jwt);
  report(`Staging functions vs this checkout (${ref})`, results, held);
  const behind = (r) => names(r).filter((fn) => !held.has(fn) && ['drift', 'missing'].includes(r.get(fn).state));
  let left = behind(results);

  if (deploy) {
    // Source that can't be read back can't be shown to match, so deploy it too.
    const targets = names(results).filter((fn) => !held.has(fn) && results.get(fn).state !== 'same');
    if (targets.length) {
      console.log(`Deploying to staging: ${targets.join(', ')}`);
      const { stdout, stderr } = await supabase(['functions', 'deploy', ...targets, '--project-ref', ref, '--use-api']);
      console.log(`${stdout}${stderr}`.trim());
      results = await inspect(targets, ref, jwt);
      report('After deploying', results, held);
      left = behind(results);
    }
  }
  if (left.length) {
    console.log(`::error::Staging does not match this checkout: ${left.join(', ')}.${deploy ? '' : ' Run the "Sync staging edge functions" workflow, or this script with --deploy.'}`);
    process.exit(1);
  }
  console.log('Staging matches this checkout.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`::error::${String(e.stderr || e.message).trim().slice(0, 600)}`);
    process.exit(2);
  });
}
