/**
 * #1037 review: a held job with an open problem report is not "on the way".
 * Its money's outcome is Bounty's to decide, so useHelperWallet leaves it out
 * of heldJobs (and so out of the Wallet's total and count). A failed dispute
 * read keeps every job listed, as before.
 */
import { renderHook, waitFor } from '@testing-library/react-native';

const BOUNTIES = [
  { id: 'b1', title: 'Pick up my dry cleaning', amount: 25, is_for_honor: false, status: 'in_progress', payment_architecture_version: 1, poster_id: 'lee', user_id: 'lee' },
  { id: 'b2', title: 'Fix a dripping kitchen tap', amount: 45, is_for_honor: false, status: 'in_progress', payment_architecture_version: 1, poster_id: 'lee', user_id: 'lee' },
];

/** A PostgREST-ish builder: every filter returns itself; awaiting it gives `result`. */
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
      // bounties: the helper's own rows; the "has posted" count query reads `count`.
      return builder({ data: BOUNTIES, error: null, count: 0 });
    }),
  },
}));

jest.mock('../../../lib/services/completion-service', () => ({
  completionService: { getLatestSubmissionsForBounties: jest.fn(async () => new Map()) },
}));

const mockOpenDisputes = jest.fn();
jest.mock('../../../lib/services/dispute-service', () => ({
  disputeService: { getOpenDisputeBountyIds: (...a: unknown[]) => mockOpenDisputes(...a) },
}));

// eslint-disable-next-line import/first
import { useHelperWallet } from '../../../hooks/use-helper-wallet';

describe('useHelperWallet: disputed jobs are not on the way', () => {
  it('leaves a job with an open problem report out of heldJobs', async () => {
    mockOpenDisputes.mockResolvedValue(new Set(['b2']));
    const { result } = renderHook(() => useHelperWallet('helper-16', []));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(mockOpenDisputes).toHaveBeenCalledWith(['b1', 'b2']);
    expect(result.current.heldJobs.map((j) => j.id)).toEqual(['b1']);
    // Still a helper: the disputed job counts as helper activity.
    expect(result.current.helperActivity).toBe(true);
  });

  it('keeps every held job when nothing is disputed (or the read came back empty)', async () => {
    mockOpenDisputes.mockResolvedValue(new Set());
    const { result } = renderHook(() => useHelperWallet('helper-16', []));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.heldJobs.map((j) => j.id)).toEqual(['b1', 'b2']);
    expect(result.current.heldJobs[0].posterName).toBe('Lee');
  });
});
