// OPS-02: admin screens showed "Hunter <id>" for everyone because names were
// read from `profiles`, which only returns the caller's own row.

const mockFrom = jest.fn();

jest.mock('../../lib/supabase', () => ({
  supabase: { from: (...a: unknown[]) => mockFrom(...a), functions: { invoke: jest.fn() }, auth: {} },
  isSupabaseConfigured: true,
}));

import { adminDataClient } from '../../lib/admin/adminDataClient';

const OFFERS = ['h1', 'h2', 'h3'].map((id, i) => ({
  id: `r${i}`,
  bounty_id: 'b1',
  hunter_id: id,
  status: 'pending',
  created_at: '2026-12-01T00:00:00Z',
}));

function query(result: { data: unknown; error: unknown }) {
  const q: any = {};
  for (const m of ['select', 'eq', 'order', 'limit', 'in']) q[m] = jest.fn(() => q);
  q.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return q;
}

function tables(names: { data: unknown; error: unknown }) {
  mockFrom.mockImplementation((table: string) =>
    table === 'bounty_requests' ? query({ data: OFFERS, error: null }) : query(names)
  );
}

beforeEach(() => mockFrom.mockReset());

describe('admin offer names', () => {
  test('three offers show three names, read from public_profiles', async () => {
    tables({
      data: [
        { id: 'h1', username: 'ana', display_name: null },
        { id: 'h2', username: null, display_name: 'Ben' },
        { id: 'h3', username: 'cy', display_name: 'Cy' },
      ],
      error: null,
    });

    const offers = await adminDataClient.fetchBountyRequests('b1');

    expect(offers.map((o) => o.hunterUsername)).toEqual(['ana', 'Ben', 'cy']);
    expect(offers.every((o) => o.namesUnavailable === false)).toBe(true);
    expect(mockFrom).toHaveBeenCalledWith('public_profiles');
    expect(mockFrom).not.toHaveBeenCalledWith('profiles');
  });

  test('a failed name read keeps the offers and says names were not checked', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    tables({ data: null, error: { message: 'permission denied' } });

    const offers = await adminDataClient.fetchBountyRequests('b1');

    expect(offers).toHaveLength(3);
    expect(offers.every((o) => o.namesUnavailable === true)).toBe(true);
    expect(offers[0].hunterUsername).toBeUndefined();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
