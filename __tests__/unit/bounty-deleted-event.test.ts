/** `bounty_deleted` says how old the bounty was and whether it was the poster's first. */
const mockTrack = jest.fn();
const mockFrom = jest.fn();
jest.mock('lib/services/analytics-service', () => ({ analyticsService: { trackEvent: (...a: unknown[]) => mockTrack(...a) } }));
jest.mock('lib/supabase', () => ({ supabase: { from: (...a: unknown[]) => mockFrom(...a) } }));

import { trackBountyDeleted } from '../../lib/analytics/bounty-deleted';

function rows(row: unknown, earlier: { count: number | null; error: unknown } = { count: 0, error: null }) {
  mockFrom.mockImplementation(() => ({
    select: (cols: string) =>
      cols === 'id'
        ? { eq: () => ({ lt: () => Promise.resolve(earlier) }) }
        : { eq: () => ({ maybeSingle: () => Promise.resolve({ data: row, error: null }) }) },
  }));
}
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

beforeEach(() => {
  mockTrack.mockReset();
  mockFrom.mockReset();
});

it('a first bounty taken down after two minutes', async () => {
  rows({ created_at: minutesAgo(2), poster_id: 'p1' });
  await trackBountyDeleted('b1', 'my_jobs');
  expect(mockTrack.mock.calls).toEqual([
    ['bounty_deleted', { bountyId: 'b1', source_screen: 'my_jobs', minutes_since_posted: 2, within_60m: true, is_first_bounty: true }],
  ]);
});

it('a later bounty, days old', async () => {
  rows({ created_at: minutesAgo(3000), poster_id: 'p1' }, { count: 4, error: null });
  await trackBountyDeleted('b1', 'posting_detail');
  expect(mockTrack.mock.calls[0][1]).toMatchObject({ minutes_since_posted: 3000, within_60m: false, is_first_bounty: false });
});

it.each([
  ['the row cannot be read', () => rows(null)],
  ['the read throws', () => mockFrom.mockImplementation(() => { throw new Error('offline'); })],
])('is still sent, with nulls, when %s', async (_name, arrange) => {
  arrange();
  await trackBountyDeleted(7);
  expect(mockTrack.mock.calls).toEqual([
    ['bounty_deleted', { bountyId: '7', source_screen: 'unknown', minutes_since_posted: null, within_60m: null, is_first_bounty: null }],
  ]);
});

it('does not guess "first" when the count fails', async () => {
  rows({ created_at: minutesAgo(5), poster_id: 'p1' }, { count: null, error: { message: 'x' } });
  await trackBountyDeleted('b1');
  expect(mockTrack.mock.calls[0][1]).toMatchObject({ within_60m: true, is_first_bounty: null });
});
