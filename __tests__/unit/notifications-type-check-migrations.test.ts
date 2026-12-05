/**
 * notifications_type_check is rebuilt in full (DROP + ADD with the complete
 * list) by every migration that adds a notification type. A rebuild that
 * leaves out a type added by an earlier migration drops it: the validated ADD
 * then fails if rows of that type exist, or, before they exist, silently
 * refuses every later insert of it. This pins that each rebuild, in filename
 * (apply) order, keeps every type the previous rebuild allowed.
 *
 * Added for the masked-calls (#1054) and support-chat (#1062) migrations,
 * which were written in parallel and each left out the other's types.
 */
import * as fs from 'fs';
import * as path from 'path';

const DIR = path.resolve(__dirname, '../../supabase/migrations');

/** The type list of every ADD CONSTRAINT notifications_type_check in a file. */
function typeLists(sql: string): string[][] {
  const lists: string[][] = [];
  const re = /ADD CONSTRAINT notifications_type_check CHECK\s*\(([\s\S]*?)\);/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql))) {
    lists.push([...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]));
  }
  return lists;
}

const rebuilds = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .flatMap((file) =>
    typeLists(fs.readFileSync(path.join(DIR, file), 'utf8')).map((types) => ({ file, types: new Set(types) }))
  );

describe('notifications_type_check rebuilds', () => {
  it('finds the rebuilds', () => {
    expect(rebuilds.length).toBeGreaterThan(1);
  });

  it('never drop a type an earlier rebuild allowed', () => {
    // From the first rebuild that is a superset of everything before it: the
    // earliest migrations predate this rule and are history.
    const latestFirst = [...rebuilds].reverse();
    const dropped: string[] = [];
    for (let i = 0; i < latestFirst.length - 1; i++) {
      const later = latestFirst[i];
      const earlier = latestFirst[i + 1];
      for (const t of earlier.types) {
        if (!later.types.has(t)) dropped.push(`${later.file} drops '${t}' (allowed by ${earlier.file})`);
      }
      // Older history is not policed past the 2026-11 rebuilds.
      if (earlier.file < '20261101') break;
    }
    expect(dropped).toEqual([]);
  });
});
