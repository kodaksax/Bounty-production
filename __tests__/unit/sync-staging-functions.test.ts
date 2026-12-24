/**
 * scripts/sync-staging-functions.mjs, run for real against a throwaway repo and
 * a fake Supabase CLI, plus the migration gate that runs before it
 * (.github/workflows/sync-staging-functions.yml).
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const STAGING = 'stagingref';
const PRODUCTION = 'productionref';

const write = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

// Preloaded into every node process. It answers only when node is started as the
// CLI (SUPABASE_BIN=node, so argv[1] is ".../functions"); otherwise it does nothing.
const FAKE_CLI = `
const fs = require('fs'), path = require('path');
if (path.basename(process.argv[1] || '') === 'functions') {
  const [verb, ...rest] = process.argv.slice(2);
  const opt = (n) => rest[rest.indexOf(n) + 1];
  const live = process.env.FAKE_LIVE;
  fs.appendFileSync(process.env.FAKE_LOG, [verb, ...rest].join(' ') + '\\n');
  const meta = () => JSON.parse(fs.readFileSync(live + '/meta.json', 'utf8'));
  if (verb === 'list') console.log(JSON.stringify(Object.entries(meta()).map(([slug, verify_jwt]) => ({ slug, verify_jwt }))));
  if (verb === 'download') {
    if (rest[0] === process.env.FAKE_BROKEN) { console.error('cannot read bundle'); process.exit(1); }
    fs.cpSync(live + '/' + rest[0], opt('--workdir'), { recursive: true });
  }
  if (verb === 'deploy') {
    const m = meta();
    for (const fn of rest.slice(0, rest.indexOf('--project-ref'))) {
      if (process.env.FAKE_DEPLOY_NOOP) continue;
      fs.rmSync(live + '/' + fn, { recursive: true, force: true });
      for (const p of ['supabase/functions/' + fn, 'supabase/functions/_shared', 'lib']) fs.cpSync(p, live + '/' + fn + '/' + p, { recursive: true });
      m[fn] = fn !== 'open';
    }
    fs.writeFileSync(live + '/meta.json', JSON.stringify(m));
  }
  process.exit(0);
}
`;

describe('sync-staging-functions', () => {
  let tmp: string, repo: string, live: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-staging-'));
    repo = path.join(tmp, 'repo');
    live = path.join(tmp, 'live');
    write(path.join(tmp, 'fake.cjs'), FAKE_CLI);
    write(path.join(tmp, 'log'), '');
    write(path.join(repo, 'scripts/sync-staging-functions.mjs'), fs.readFileSync(path.join(ROOT, 'scripts/sync-staging-functions.mjs'), 'utf8'));
    write(path.join(repo, 'lib/config/supabase-refs.json'), JSON.stringify({ byAppEnv: { staging: STAGING, production: PRODUCTION } }));
    write(path.join(repo, 'lib/rank.ts'), 'export const r = 1;\n');
    write(path.join(repo, 'supabase/config.toml'), '[functions]\n\n[functions.open]\nverify_jwt = false # public\n\n[functions.pay]\nverify_jwt = true\n');
    write(path.join(repo, 'supabase/functions/_shared/util.ts'), 'export const u = 1;\n');
    for (const fn of ['open', 'pay']) write(path.join(repo, `supabase/functions/${fn}/index.ts`), `// ${fn}\n`);
    // Staging starts equal to the repo, in CRLF: line endings are not drift.
    for (const fn of ['open', 'pay']) {
      write(path.join(live, fn, `supabase/functions/${fn}/index.ts`), `// ${fn}\r\n`);
      write(path.join(live, fn, 'supabase/functions/_shared/util.ts'), 'export const u = 1;\r\n');
      write(path.join(live, fn, 'supabase/.temp/cli-latest'), 'v9');
      write(path.join(live, fn, 'lib/rank.ts'), 'export const r = 1;\n');
    }
    write(path.join(live, 'meta.json'), JSON.stringify({ open: false, pay: true, 'old-thing': true }));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function run(args: string[] = [], env: Record<string, string> = {}) {
    const r = spawnSync(process.execPath, ['scripts/sync-staging-functions.mjs', ...args], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_STEP_SUMMARY: '',
        STAGING_HOLD_FUNCTIONS: '',
        SUPABASE_BIN: process.execPath,
        NODE_OPTIONS: `--require "${path.join(tmp, 'fake.cjs').replace(/\\/g, '/')}"`,
        FAKE_LIVE: live,
        FAKE_LOG: path.join(tmp, 'log'),
        ...env,
      },
    });
    const log = fs.readFileSync(path.join(tmp, 'log'), 'utf8');
    return { code: r.status, out: r.stdout + r.stderr, deploys: log.split('\n').filter((l) => l.startsWith('deploy')), log };
  }

  it('passes when staging matches, ignoring line endings and functions the repo does not have', () => {
    const r = run();
    expect(r.out).toContain('Staging matches this checkout.');
    expect(r.code).toBe(0);
  });

  it.each([
    ['its own code', 'supabase/functions/pay/index.ts'],
    ['a shared module', 'supabase/functions/_shared/util.ts'],
    ['code imported from lib/', 'lib/rank.ts'],
  ])('reports drift in %s without deploying', (_what, file) => {
    write(path.join(repo, file), '// newer\n');
    const r = run(['pay']);
    expect(r.out).toContain(`| pay | drift | differs: ${file} |`);
    expect(r.code).toBe(1);
    expect(r.deploys).toEqual([]);
  });

  it('counts a wrong verify_jwt and a function missing from staging as drift', () => {
    write(path.join(live, 'meta.json'), JSON.stringify({ open: true }));
    const r = run();
    expect(r.out).toContain('| open | drift | verify_jwt is true, config.toml says false |');
    expect(r.out).toContain('| pay | missing |');
    expect(r.code).toBe(1);
  });

  it('--deploy ships only what differs, to staging, and re-checks it', () => {
    write(path.join(repo, 'supabase/functions/pay/index.ts'), '// newer\n');
    const r = run(['--deploy']);
    expect(r.code).toBe(0);
    expect(r.deploys).toEqual([`deploy pay --project-ref ${STAGING} --use-api`]);
    expect(r.log).not.toContain(PRODUCTION);
  });

  it('fails when a deploy reports success but changes nothing', () => {
    write(path.join(repo, 'supabase/functions/pay/index.ts'), '// newer\n');
    expect(run(['--deploy'], { FAKE_DEPLOY_NOOP: '1' }).code).toBe(1);
  });

  it('never deploys a held function, and says it is held', () => {
    write(path.join(repo, 'supabase/functions/pay/index.ts'), '// newer\n');
    const r = run(['--deploy'], { STAGING_HOLD_FUNCTIONS: 'pay' });
    expect(r.deploys).toEqual([]);
    expect(r.out).toContain('| pay | drift (held) |');
    expect(r.code).toBe(0);
  });

  it('does not call unreadable source a match', () => {
    const r = run([], { FAKE_BROKEN: 'pay' });
    expect(r.out).toContain('| pay | unchecked | cannot read bundle |');
  });

  it('refuses when the staging ref is the production ref, or the arguments are wrong', () => {
    expect(run(['--yes']).code).toBe(2);
    expect(run(['nope']).code).toBe(2);
    write(path.join(repo, 'lib/config/supabase-refs.json'), JSON.stringify({ byAppEnv: { staging: PRODUCTION, production: PRODUCTION } }));
    const r = run(['--deploy']);
    expect(r.code).toBe(2);
    expect(r.log).toBe('');
  });
});

describe('check-staging-migrations', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { missingMigrations } = require('../../scripts/check-staging-migrations.js');
  const files = ['20260101000000_old.sql', '20270101000000_a.sql', '20270102000000_b.sql', 'README.md'];

  it('lists only newer migrations with no ledger row by version or name', () => {
    expect(missingMigrations(files, [], '20261211200000')).toEqual(['20270101000000_a.sql', '20270102000000_b.sql']);
    expect(missingMigrations(files, [{ version: '20270101000000', name: 'a' }, { version: '20270109999999', name: 'b' }], '20261211200000')).toEqual([]);
  });

  it.each(['check-staging-migrations.js', 'apply-staging-migrations.js'])('%s refuses production, an unknown database and a missing URL', (script) => {
    const { production } = JSON.parse(fs.readFileSync(path.join(ROOT, 'lib/config/supabase-refs.json'), 'utf8')).byAppEnv;
    for (const url of [`postgres://postgres.${production}:x@127.0.0.1:1/postgres`, 'postgres://postgres:x@127.0.0.1:1/postgres', '']) {
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', script)], { encoding: 'utf8', env: { ...process.env, DATABASE_URL: url } });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/Refusing|NOT checked/);
    }
  });
});

describe('apply-staging-migrations plan', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { planMigrations } = require('../../scripts/apply-staging-migrations.js');
  const FN = 'CREATE OR REPLACE FUNCTION public.fn_x() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;\n';
  const plan = (sql: Record<string, string>, applied: string[] = []) =>
    planMigrations(Object.keys(sql), applied.map((version) => ({ version, name: '' })), (f: string) => sql[f], '20261211200000');

  it('orders the missing files and drops their own BEGIN and COMMIT', () => {
    const p = plan({ '20270102000000_b.sql': 'SELECT 2;\n', '20270101000000_a.sql': '-- why\nBEGIN;\nSELECT 1;\nCOMMIT;\n' });
    expect(p.map((m: { file: string }) => m.file)).toEqual(['20270101000000_a.sql', '20270102000000_b.sql']);
    expect(p[0].body).toContain('SELECT 1;');
    expect(p[0].body).not.toMatch(/BEGIN|COMMIT/);
  });

  it.each([
    ['CONCURRENTLY', 'CREATE INDEX CONCURRENTLY i ON t (id);\n'],
    ['two transactions', 'BEGIN;\nSELECT 1;\nCOMMIT;\nBEGIN;\nSELECT 2;\nCOMMIT;\n'],
    ['work outside the transaction', 'BEGIN;\nSELECT 1;\nCOMMIT;\nSELECT 2;\n'],
  ])('refuses the whole run for a file with %s', (_what, sql) => {
    expect(() => plan({ '20270101000000_a.sql': 'SELECT 1;\n', '20270102000000_b.sql': sql })).toThrow(/20270102000000_b\.sql.*by hand/);
  });

  it('refuses to put back a function a later, already applied migration replaced', () => {
    const files = { '20270101000000_a.sql': FN, '20270102000000_b.sql': FN };
    expect(() => plan(files, ['20270102000000'])).toThrow(/redefines fn_x/);
    expect(plan(files)).toHaveLength(2);
  });
});
