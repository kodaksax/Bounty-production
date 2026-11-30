/**
 * Whole-Job Test rerun (2026-11-29), "Get paid": money held for a helper must
 * stay "on the way" until it lands. A v2 job the poster approved has status
 * `completed` while bounty_payments is still `release_pending`; it used to drop
 * out of heldJobs (only `in_progress` counted) before reaching the balance.
 */
import { renderHook, waitFor } from '@testing-library/react-native';

const BOUNTIES = [
  // v1, hired, working: held.
  { id: 'b1', title: 'Pick up my dry cleaning', amount: 25, is_for_honor: false, status: 'in_progress', payment_architecture_version: 1, poster_id: 'lee', user_id: 'lee' },
  // v2, approved, transfer not landed: still on the way.
  { id: 'b2', title: 'Fix a dripping kitchen tap', amount: 45, is_for_honor: false, status: 'completed', payment_architecture_version: 2, poster_id: 'lee', user_id: 'lee' },
  // v2, approved and released: in the balance, not on the way.
  { id: 'b3', title: 'Hang two shelves', amount: 60, is_for_honor: false, status: 'completed', payment_architecture_version: 2, poster_id: 'lee', user_id: 'lee' },
  // v1, completed: released in the same request, never on the way.
  { id: 'b4', title: 'Walk the dog', amount: 20, is_for_honor: false, status: 'completed', payment_architecture_version: 1, poster_id: 'lee', user_id: 'lee' },
];

function builder(result: unknown) {
  const b: any = {};
  for (const m of ['select', 'eq', 'in', 'or', 'limit', 'order']) b[m] = jest.fn(() => b);
  b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(result).then(resolve, reject);
  return b;
}

jest.mock('../../../lib/supabase', () => ({
  supabase: {
    from: jest.fn((table: string) => {
      if (table === 'public_profiles') return builder({ data: [{ id: 'lee', username: 'Lee' }], error: null });
      return builder({ data: BOUNTIES, error: null, count: 0 });
    }),
  },
}));

jest.mock('../../../lib/services/completion-service', () => ({
  completionService: { getLatestSubmissionsForBounties: jest.fn(async () => new Map()) },
}));

jest.mock('../../../lib/services/dispute-service', () => ({
  disputeService: { getOpenDisputeBountyIds: jest.fn(async () => new Set()) },
}));

const mockSettlement = jest.fn();
jest.mock('../../../lib/services/bounty-payments-service', () => ({
  getBountyPaymentSettlementStates: (...a: unknown[]) => mockSettlement(...a),
}));

// eslint-disable-next-line import/first
import { useHelperWallet } from '../../../hooks/use-helper-wallet';

describe('useHelperWallet: approved but not yet landed is still on the way', () => {
  it('keeps a v2 job whose release is pending, and only that one', async () => {
    mockSettlement.mockResolvedValue(new Map([['b2', 'pending'], ['b3', 'released']]));
    const { result } = renderHook(() => useHelperWallet('helper-21', []));
    await waitFor(() => expect(result.current.loading).toBe(false));
    // Only completed v2 jobs are asked about.
    expect(mockSettlement).toHaveBeenCalledWith(['b2', 'b3']);
    expect(result.current.heldJobs.map((j) => [j.id, !!j.releasing])).toEqual([
      ['b1', false],
      ['b2', true],
    ]);
  });

  it('a failed payment read leaves completed jobs out, and keeps the Wallet working', async () => {
    mockSettlement.mockRejectedValue(new Error('network'));
    const { result } = renderHook(() => useHelperWallet('helper-21', []));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
    expect(result.current.heldJobs.map((j) => j.id)).toEqual(['b1']);
  });
});
