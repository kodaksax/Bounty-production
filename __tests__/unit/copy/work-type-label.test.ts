/**
 * The work type reads "Online" / "In person" everywhere (mobile-first polish
 * pass, #1058). The sweep first missed components/bounty-confirmation-card.tsx,
 * which the posting flow renders; this keeps the old title-case spelling from
 * coming back in any screen.
 */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '../../..');
const DIRS = ['app', 'components', 'lib', 'hooks'];

function sourceFiles(dir: string): string[] {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(rel));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(rel);
  }
  return out;
}

it('no screen spells the work type "In Person"', () => {
  const offenders: string[] = [];
  for (const dir of DIRS) {
    for (const rel of sourceFiles(dir)) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      if (/(['"`>])In Person\b/.test(text)) offenders.push(rel.split(path.sep).join('/'));
    }
  }
  expect(offenders).toEqual([]);
});
