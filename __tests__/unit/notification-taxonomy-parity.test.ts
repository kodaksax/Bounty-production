/**
 * The app (lib/config/notification-taxonomy.ts) and the push worker
 * (supabase/functions/process-notification, TYPE_CATEGORY) each decide which
 * settings switch a notification type obeys. They drifted once: #1310 filed
 * `payout_setup_complete` under payments in the app, while the worker still
 * fell back to marketplace, so turning off marketplace alerts silenced a
 * payment notice (#1238). Every type either side names must get the same
 * category from both.
 */
import fs from 'fs';
import path from 'path';
import { categoryForNotificationType } from '../../lib/config/notification-taxonomy';

const read = (p: string) => fs.readFileSync(path.join(__dirname, '../..', p), 'utf8').replace(/\r\n/g, '\n');

/** The worker's TYPE_CATEGORY entries; anything else falls back to marketplace. */
function workerMap(): Record<string, string> {
  const src = read('supabase/functions/process-notification/index.ts');
  const body = src
    .slice(src.indexOf('const TYPE_CATEGORY'), src.indexOf('function categoryForType'))
    .replace(/\/\/.*$/gm, '');
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/([a-z_]+):\s*'([a-z]+)'/g)) out[m[1]] = m[2];
  return out;
}

/** The app's own entries, read the same way. */
function appTypes(): string[] {
  const src = read('lib/config/notification-taxonomy.ts');
  return Array.from(src.matchAll(/^\s+([a-z_]+):\s*'([a-z]+)',?/gm), (m) => m[1]);
}

const worker = workerMap();
const workerCategory = (type: string) => worker[type] ?? 'marketplace';

it('reads both maps', () => {
  expect(Object.keys(worker).length).toBeGreaterThan(40);
  expect(appTypes().length).toBeGreaterThan(40);
});

it('files payout_setup_complete under payments on both sides (#1238)', () => {
  expect(workerCategory('payout_setup_complete')).toBe('payments');
  expect(categoryForNotificationType('payout_setup_complete')).toBe('payments');
});

it.each(Array.from(new Set([...Object.keys(worker), ...appTypes()])).sort())(
  '%s: same category in the app and the push worker',
  (type) => {
    expect(workerCategory(type)).toBe(categoryForNotificationType(type));
  }
);
