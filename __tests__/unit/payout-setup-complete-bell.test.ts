/**
 * #1238: "Payout setup complete" reaches the bell, not just push and email.
 * Every other webhook notice writes its own bell row first and must keep
 * skipping the worker's, or people would see it twice.
 */
import * as fs from 'fs';
import * as path from 'path';

const read = (p: string) => fs.readFileSync(path.join(__dirname, '../..', p), 'utf8');
const webhooks = read('supabase/functions/webhooks/index.ts');

/** Each enqueuePushEmailFanout(supabase, { ... }) call, up to its closing `});`. */
const calls = webhooks
  .split('await enqueuePushEmailFanout(supabase, {')
  .slice(1)
  .map((rest) => rest.slice(0, rest.indexOf('});')));

it('asks for a bell entry for payout_setup_complete only', () => {
  expect(calls.length).toBeGreaterThan(5);
  const withBell = calls.filter((c) => /\bbell: true\b/.test(c));
  expect(withBell).toHaveLength(1);
  expect(withBell[0]).toContain("type: 'payout_setup_complete'");
});

it('skips the bell unless asked', () => {
  expect(webhooks).toContain('...(params.bell ? {} : { skipInApp: true })');
});

it('is a type the bell accepts', () => {
  const dir = path.join(__dirname, '../../supabase/migrations');
  const latest = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .filter((sql) => /ADD CONSTRAINT notifications_type_check CHECK/.test(sql))
    .pop()!;
  expect(latest).toMatch(/ADD CONSTRAINT notifications_type_check CHECK[^;]*'payout_setup_complete'/);
});
