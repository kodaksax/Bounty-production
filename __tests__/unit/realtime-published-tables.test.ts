/**
 * One unpublished table in a postgres_changes channel makes the Realtime
 * server reject every binding on it, while the client still says SUBSCRIBED.
 * That silenced the job thread. These hold the client to the publication.
 */
import { execFileSync } from 'child_process';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { REALTIME_PUBLISHED_TABLES } from '../../lib/realtime/published-tables';

const ROOT = join(__dirname, '../..');

it('the list matches what the migrations publish', () => {
  const dir = join(ROOT, 'supabase/migrations');
  const published = new Set<string>();
  for (const file of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(join(dir, file), 'utf8').replace(/--.*$/gm, '');
    const re = /ALTER PUBLICATION supabase_realtime (ADD|DROP) TABLE (?:ONLY )?(?:public\.)?(\w+)/gi;
    for (const [, verb, table] of sql.matchAll(re)) {
      if (verb.toUpperCase() === 'ADD') published.add(table);
      else published.delete(table);
    }
  }
  expect([...published].sort()).toEqual([...REALTIME_PUBLISHED_TABLES].sort());
});

it('every subscription in the app names a published table', () => {
  const files = execFileSync('git', ['ls-files', 'app', 'components', 'hooks', 'lib', 'providers'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(f => /\.tsx?$/.test(f) && !f.includes('__tests__'));
  const used: string[] = [];
  for (const file of files) {
    const source = readFileSync(join(ROOT, file), 'utf8');
    for (const [, config] of source.matchAll(/'postgres_changes',\s*\{([^}]*(?:\$\{[^}]*\}[^}]*)*)\}/g)) {
      const table = /table: '(\w+)'/.exec(config)?.[1];
      if (table) used.push(`${table} (${file})`);
    }
  }
  expect(used.length).toBeGreaterThan(8); // the scan still finds the subscriptions
  const allowed = new Set<string>(REALTIME_PUBLISHED_TABLES);
  expect(used.filter(u => !allowed.has(u.split(' ')[0]))).toEqual([]);
});
