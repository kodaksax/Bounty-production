#!/usr/bin/env node
// Migration hygiene: checks the migration files a change adds or edits.
//
// Why: supabase/migrations has history that `supabase db push` cannot apply
// in order. 15 files have a letter suffix (20260715i_...), which the CLI's
// <digits>_<name>.sql pattern skips, and four 14-digit versions are used by
// two or three files each, which collide on schema_migrations' primary key.
// That history is applied and cannot be renamed. This stops new files from
// adding to it. Nothing here touches a database.
//
// Errors (exit 1), for files added by the change:
//   - name is not <14 digits>_<lowercase name>.sql
//   - version is already used by another migration file
// Warnings (reported, never fail), for review:
//   - version is not newer than every migration on the base commit. On an
//     environment that already has the newer one, `supabase db push` refuses
//     it without --include-all. Not an error: a PR's migration is applied to
//     staging before merge (the RLS check requires it), so renaming it late
//     can itself desync staging. The author decides.
//   - an existing migration was edited, renamed or deleted (environments that
//     already applied it never re-run it)
//   - an added file drops or truncates tables, columns, schemas or types, or
//     deletes rows. Migrations are never applied by CI; a human must.
//
// Usage: BASE_SHA=<commit> node scripts/ci/migration-hygiene.mjs
//        node scripts/ci/migration-hygiene.mjs --base <ref>

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const MIGRATIONS_DIR = 'supabase/migrations';
const NEW_NAME = /^(\d{14})_[a-z0-9_]+\.sql$/;
const ANY_VERSION = /^(\d+)[a-z]?_.*\.sql$/;

// Comparable version: digits right-padded to 14, so 20260715 sorts as
// 20260715000000 next to full timestamps.
export function versionKey(file) {
  const m = ANY_VERSION.exec(file);
  return m ? m[1].padEnd(14, '0') : null;
}

const DESTRUCTIVE = [
  [/\bdrop\s+table\b/i, 'DROP TABLE'],
  [/\bdrop\s+schema\b/i, 'DROP SCHEMA'],
  [/\bdrop\s+type\b/i, 'DROP TYPE'],
  [/\bdrop\s+column\b/i, 'DROP COLUMN'],
  [/\btruncate\b/i, 'TRUNCATE'],
  [/\bdelete\s+from\b/i, 'DELETE FROM'],
];

// Drop -- line comments and /* */ block comments so commented-out SQL and
// prose do not trigger warnings. Quoted strings are left alone (good enough
// for a warning).
export function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

export function destructiveStatements(sql) {
  const body = stripSqlComments(sql);
  return DESTRUCTIVE.filter(([re]) => re.test(body)).map(([, label]) => label);
}

/**
 * @param {object} p
 * @param {string[]} p.baseFiles  migration file names on the base commit
 * @param {string[]} p.headFiles  migration file names on the head commit
 * @param {{status: string, file: string}[]} p.changes  name-status for top-level *.sql under the dir (A, M, D, R)
 * @param {(file: string) => string} p.readHead  reads an added file's SQL
 */
export function checkMigrations({ baseFiles, headFiles, changes, readHead }) {
  const errors = [];
  const warnings = [];

  const baseMax = baseFiles.map(versionKey).filter(Boolean).sort().at(-1) ?? null;
  const headVersions = new Map();
  for (const f of headFiles) {
    const v = versionKey(f);
    if (v) headVersions.set(v, [...(headVersions.get(v) ?? []), f]);
  }

  for (const { status, file } of changes) {
    if (status !== 'A') {
      const verb = { M: 'edited', D: 'deleted', R: 'renamed' }[status] ?? status;
      warnings.push(`${file}: existing migration ${verb}. Environments that already applied it will not re-run it; ship the change as a new migration unless this file has never been applied anywhere.`);
      continue;
    }
    const m = NEW_NAME.exec(file);
    if (!m) {
      errors.push(`${file}: name must be <14-digit timestamp>_<lowercase_name>.sql (e.g. 20261206120000_add_x.sql). The Supabase CLI skips names that do not match, and short versions sort out of order.`);
      continue;
    }
    const v = m[1];
    const sharing = (headVersions.get(v) ?? []).filter((f) => f !== file);
    if (sharing.length) {
      errors.push(`${file}: version ${v} is already used by ${sharing.join(', ')}. Versions are the primary key of supabase_migrations.schema_migrations; pick a new timestamp.`);
    }
    if (baseMax && v <= baseMax) {
      warnings.push(`${file}: version ${v} is older than the latest migration on the base branch (${baseMax}). \`supabase db push\` refuses it on any environment that already has ${baseMax} unless run with --include-all. If this file has not been applied anywhere yet, rename it to a timestamp after ${baseMax}.`);
    }
    const hits = destructiveStatements(readHead(file));
    if (hits.length) {
      warnings.push(`${file}: contains ${hits.join(', ')}. Review for data loss before applying; CI never applies migrations.`);
    }
  }
  return { errors, warnings, baseMax };
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function listSql(ref) {
  return git('ls-tree', '--name-only', `${ref}:${MIGRATIONS_DIR}`)
    .split('\n')
    .filter((f) => f.endsWith('.sql'));
}

function main() {
  const i = process.argv.indexOf('--base');
  const base = i > -1 ? process.argv[i + 1] : process.env.BASE_SHA;
  const summary = process.env.GITHUB_STEP_SUMMARY;
  const out = (line = '') => {
    console.log(line);
    if (summary) appendFileSync(summary, `${line}\n`);
  };

  if (!base || /^0+$/.test(base)) {
    out('## Migration hygiene');
    out('');
    out('No base commit (first push or manual run without --base), so there is nothing to compare against. Not checked.');
    return 0;
  }

  const changes = git('diff', '--name-status', '--no-renames', base, 'HEAD', '--', `${MIGRATIONS_DIR}/*.sql`)
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [status, path] = line.split('\t');
      return { status: status[0], file: path.slice(MIGRATIONS_DIR.length + 1) };
    })
    // Top level only: archive/, staged/ etc. are not applied by the CLI.
    .filter(({ file }) => !file.includes('/'));

  const { errors, warnings, baseMax } = checkMigrations({
    baseFiles: listSql(base),
    headFiles: listSql('HEAD'),
    changes,
    readHead: (f) => readFileSync(`${MIGRATIONS_DIR}/${f}`, 'utf8'),
  });

  out('## Migration hygiene');
  out('');
  out(`Compared with ${base.slice(0, 12)} (latest migration there: ${baseMax ?? 'none'}). Files changed: ${changes.length}.`);
  for (const e of errors) {
    out(`- ❌ ${e}`);
    if (summary) console.log(`::error title=Migration hygiene::${e}`);
  }
  for (const w of warnings) {
    out(`- ⚠️ ${w}`);
    if (summary) console.log(`::warning title=Migration review::${w}`);
  }
  if (!errors.length && !warnings.length) out('- No problems found.');
  return errors.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main());
}
