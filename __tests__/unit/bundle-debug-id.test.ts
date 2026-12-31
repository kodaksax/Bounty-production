/**
 * #1179: source maps were uploaded to Sentry with a debug ID the bundle did not
 * carry, so no Android event ever matched one. The check runs in CI on the real
 * exports; these cover what it accepts and rejects.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
const { findDebugIdProblems } = require('../../scripts/ci/check-bundle-debug-id.js') as {
  findDebugIdProblems: (dir: string) => string[];
};

const ID = '26e4f716-5476-4dea-8a94-9b903b940d86';
let dir: string;

function write(name: string, content: string) {
  const file = path.join(dir, '_expo', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debug-id-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

it('accepts bundles that carry the ID of their map', () => {
  write('android/index.hbc', `\0\x01${ID}\0`);
  write('android/index.hbc.map', JSON.stringify({ debugId: ID }));
  expect(findDebugIdProblems(dir)).toEqual([]);
});

it('rejects the #1179 case: ID in the map, not in the bundle', () => {
  write('android/index.hbc', 'bytecode');
  write('android/index.hbc.map', JSON.stringify({ debugId: ID }));
  expect(findDebugIdProblems(dir)).toEqual([expect.stringContaining('not in the bundle')]);
});

it('rejects a map without an ID', () => {
  write('ios/index.hbc', ID);
  write('ios/index.hbc.map', '{}');
  expect(findDebugIdProblems(dir)).toEqual([expect.stringContaining('no debug ID')]);
});

it('rejects an export with no source maps, or no export at all', () => {
  write('ios/index.hbc', ID);
  expect(findDebugIdProblems(dir)).toEqual([expect.stringContaining('no source maps')]);
  expect(findDebugIdProblems(path.join(dir, 'missing'))).toEqual([expect.stringContaining('no source maps')]);
});
