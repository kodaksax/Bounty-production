/**
 * #1223: importing a named icon from the lucide-react-native package root
 * pulled every lucide icon into the bundle (Metro doesn't tree-shake), for
 * two screens that used ten. App code draws icons with @expo/vector-icons;
 * components/ui/line-icons.tsx covers the names those screens used.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..');
const APP_DIRS = ['app', 'components', 'lib', 'hooks', 'providers'];

function sourceFiles(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.flatMap(name => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(full);
    return /\.(ts|tsx|js|jsx)$/.test(name) ? [full] : [];
  });
}

describe('icons', () => {
  it('no app code imports lucide-react-native', () => {
    const offenders = APP_DIRS.flatMap(d => sourceFiles(join(ROOT, d))).filter(file =>
      /from\s+['"]lucide-react-native['"]|require\(\s*['"]lucide-react-native['"]\s*\)/.test(readFileSync(file, 'utf8'))
    );
    expect(offenders.map(f => f.slice(ROOT.length + 1))).toEqual([]);
  });
});
