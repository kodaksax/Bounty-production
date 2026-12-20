/**
 * What the app writes to the conversation tables must match what clients are
 * still allowed to write (20261216100100_conversation_access_server_only.sql).
 *
 * The database refuses anything else, so a new direct write here would pass
 * every mocked test and fail for real users. Anything beyond these columns
 * belongs in a server function.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '../..');
const manifest = JSON.parse(readFileSync(join(ROOT, 'supabase/security/rls-manifest.json'), 'utf8'));
const migration = readFileSync(join(ROOT, 'supabase/migrations/20261216100100_conversation_access_server_only.sql'), 'utf8');
const TABLES = ['conversations', 'conversation_participants', 'messages'] as const;

const updatable = (table: string): string[] => manifest.protected[table].column_grants?.authenticated?.UPDATE ?? [];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' || name === 'node_modules' ? [] : sources(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

type Write = { file: string; table: string; method: string; columns: string[] };

function directWrites(): Write[] {
  const writes: Write[] = [];
  for (const file of ['app', 'components', 'lib', 'hooks', 'providers'].flatMap(d => sources(join(ROOT, d)))) {
    const src = readFileSync(file, 'utf8');
    const re = /\.from\(\s*['"](conversations|conversation_participants|messages)['"]\s*\)\s*\.(insert|update|upsert|delete)\(([\s\S]*?)\)\s*(?:;|\.(?:eq|in|select|match))/g;
    for (const [, table, method, body] of src.matchAll(re)) {
      writes.push({
        file: file.slice(ROOT.length + 1).replace(/\\/g, '/'),
        table,
        method,
        columns: [...body.matchAll(/(?:^|[{,])\s*(\w+)\s*:/g)].map(m => m[1]),
      });
    }
  }
  return writes;
}

describe('the app writes only what the database still lets it', () => {
  const writes = directWrites();

  it('finds the writes it is meant to check', () => {
    expect(writes.map(w => `${w.table}.${w.method}`).sort()).toEqual([
      'conversation_participants.update',
      'conversation_participants.update',
      'conversations.update',
      'messages.insert',
    ]);
  });

  it('updates only allowed columns', () => {
    for (const w of writes.filter(x => x.method === 'update')) {
      expect(w.columns.length).toBeGreaterThan(0);
      for (const column of w.columns) expect([w.file, w.table, updatable(w.table)]).toEqual([w.file, w.table, expect.arrayContaining([column])]);
    }
  });

  it('never creates a conversation or a membership itself', () => {
    expect(writes.filter(w => w.table !== 'messages' && w.method !== 'update')).toEqual([]);
  });
});

describe('the migration and the manifest say the same thing', () => {
  it.each(TABLES)('%s: the same updatable columns', table => {
    const grant = migration.match(new RegExp(`GRANT UPDATE \\(([^)]+)\\)\\s+ON public\\.${table} TO authenticated`));
    const columns = grant ? grant[1].split(',').map(c => c.trim()).sort() : [];
    expect(columns).toEqual([...updatable(table)].sort());
  });

  it('who is in a conversation is never client-writable', () => {
    for (const column of ['conversation_id', 'user_id']) expect(updatable('conversation_participants')).not.toContain(column);
    for (const column of ['created_by', 'bounty_id', 'is_group']) expect(updatable('conversations')).not.toContain(column);
  });
});
