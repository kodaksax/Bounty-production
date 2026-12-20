/**
 * Nothing on screen offers what the app doesn't do (#1167, #1195, #1240).
 * A control that silently does nothing costs trust in every one beside it.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');
const sources = (dir: string): string[] =>
  fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(file);
    return /\.tsx$/.test(entry.name) ? [file] : [];
  });
/** Source without comments: what a person could read on screen. */
const shown = (file: string) =>
  fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

it('no screen says "coming soon"', () => {
  expect(['app', 'components'].flatMap(sources).filter((file) => /coming soon/i.test(shown(file)))).toEqual([]);
});

it('saved searches do not offer alerts while nothing sends them', () => {
  const screen = shown('app/search/saved-searches.tsx');
  expect(screen).not.toMatch(/Alerts enabled|get notified|notifications-active/);
  expect(screen).toContain('Saved on this phone');
});
