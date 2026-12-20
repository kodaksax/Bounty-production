/**
 * The poster's receipt (#1241): the server's record or nothing. The old
 * placeholder printed the date the job was posted as the payment date.
 */
import type { JobStoryKind, JobStoryRow } from '../../lib/services/job-story-service';
import { jobReceipt, receiptLine, receiptText } from '../../lib/utils/job-receipt';

const row = (kind: JobStoryKind, at: string, extra: Partial<JobStoryRow> = {}): JobStoryRow => ({
  kind,
  at,
  actor: null,
  amount: null,
  revision: null,
  isEstimate: false,
  ...extra,
});

const JOB = { id: 'b-1', title: ' Fix the garden fence ', amount: 60, is_for_honor: false };
const ROWS = [
  row('posted', '2026-12-10T18:00:00Z'),
  row('chosen', '2026-12-12T18:00:00Z'),
  row('paid_in', '2026-12-12T18:00:00Z', { amount: 60 }),
  row('approved', '2026-12-14T18:00:00Z'),
  row('paid', '2026-12-14T18:00:00Z'),
];
const build = (over: { bounty?: Partial<typeof JOB>; rows?: JobStoryRow[]; helperName?: string | null } = {}) =>
  jobReceipt({ bounty: { ...JOB, ...over.bounty }, rows: over.rows ?? ROWS, helperName: over.helperName === undefined ? 'Ana R.' : over.helperName });

it('says what was paid, when, and to whom it went', () => {
  const receipt = build()!;
  expect(receiptLine(receipt)).toBe('You paid $60 on December 12');
  expect(receiptText(receipt)).toBe(
    [
      'Bounty receipt',
      '',
      'Job: Fix the garden fence',
      'Done by: Ana R.',
      '',
      'Paid: $60.00 on December 12, 2026',
      'Released to Ana: December 14, 2026',
      'Total: $60.00',
      '',
      'Job number: b-1',
    ].join('\n')
  );
});

it('takes off money that came back', () => {
  const text = receiptText(build({ rows: [...ROWS, row('refunded', '2026-12-15T18:00:00Z', { amount: 12.5 })] })!);
  expect(text).toContain('Returned to you: $12.50');
  expect(text).toContain('Total: $47.50');
});

it('works for a card payment that was held and then released', () => {
  const rows = [row('card_held', '2026-12-12T18:00:00Z', { amount: 60 }), row('paid', '2026-12-14T18:00:00Z')];
  expect(receiptLine(build({ rows })!)).toBe('You paid $60 on December 12');
});

it('leaves out a day the server only estimated, and a helper nobody can name', () => {
  const rows = ROWS.map((r) => (r.kind === 'paid_in' || r.kind === 'paid' ? { ...r, isEstimate: true } : r));
  const receipt = build({ rows, helperName: null })!;
  expect(receiptLine(receipt)).toBe('You paid $60');
  expect(receiptText(receipt)).toContain('Released to your helper');
  expect(receiptText(receipt)).not.toMatch(/Done by|December/);
});

it('keeps the cents when there are any', () => {
  const rows = ROWS.map((r) => (r.kind === 'paid_in' ? { ...r, amount: 24.5 } : r));
  expect(receiptLine(build({ bounty: { amount: 24.5 }, rows })!)).toBe('You paid $24.50 on December 12');
});

describe('no receipt rather than a wrong one', () => {
  it.each([
    ['a for-honor job', { bounty: { is_for_honor: true } }],
    ['nothing recorded as paid', { rows: ROWS.filter((r) => r.kind !== 'paid_in') }],
    ['not released yet', { rows: ROWS.filter((r) => r.kind !== 'paid') }],
    ['an amount that does not match the job', { bounty: { amount: 80 } }],
    ['no record at all', { rows: [] }],
  ])('%s', (_name, over) => {
    expect(build(over)).toBeNull();
  });
});
