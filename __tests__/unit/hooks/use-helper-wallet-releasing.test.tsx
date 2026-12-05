/**
 * Whole-Job Test rerun (2026-11-29), "Get paid": money held for a helper must
 * stay "on the way" until it lands, and say it is being sent once the poster
 * approved.
 *
 * A paid bounty can't be completed until bounty_payments is 'released'
 * (trg_bounties_a_paid_completion_guard), so an approved v2 job whose transfer
 * hasn't landed is normally still in_progress with bounty_payments
 * 'release_pending'. 'captured' is a funded job nobody has released yet: held,
 * but not "being sent".
 */
import { renderHook, waitFor } from '@testing-library/react-native';

const BOUNTIES = [
  // v1, hired, working: held.
  { id: 'b1', title: 'Pick up my dry cleaning', amount: 25, is_for_honor: false, status: 'in_progress', payment_architecture_version: 1, poster_id: 'lee', user_id: 'lee' },
  // v2, approved, transfer sent but not landed (the usual shape): being sent.
  { id: 'b2', title: 'Fix a dripping kitchen tap', amount: 45, is_for_honor: false, status: 'in_progress', payment_architecture_version: 2, poster_id: 'lee', user_id: 'lee' },
  // v2, released and completed: landed, not on the way.
  { id: 'b3', title: 'Hang two shelves', amount: 60, is_for_honor: false, status: 'completed', payment_architecture_version: 2, poster_id: 'lee', user_id: 'lee' },
  // v1, completed: released in the same request, never on the way.
  { id: 'b4', title: 'Walk the dog', amount: 20, is_for_honor: false, status: 'completed', payment_architecture_version: 1, poster_id: 'lee', user_id: 'lee' },
  // v2, funded and working, nothing released: held, not being sent.
  { id: 'b5', title: 'Assemble a desk', amount: 30, is_for_honor: false, status: 'in_progress', payment_architecture_version: 2, poster_id: 'lee', user_id: 'lee' },
  // v2, completed some other way while the transfer is still pending: being sent.
  { id: 'b6', title: 'Mow the lawn', amount: 40, is_for_honor: false, status: 'completed', payment_architecture_version: 2, poster_id: 'lee', user_id: 'lee' },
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

const mockStatuses = jest.fn();
jest.mock('../../../lib/services/bounty-payments-service', () => ({
  getBountyPaymentStatuses: (...a: unknown[]) => mockStatuses(...a),
}));

// eslint-disable-next-line import/first
import { useHelperWallet } from '../../../hooks/use-helper-wallet';

describe('useHelperWallet: approved but not yet landed is still on the way', () => {
  it('marks only release_pending v2 jobs as being sent, whether in progress or completed', async () => {
    mockStatuses.mockResolvedValue(
      new Map([
        ['b2', 'release_pending'],
        ['b3', 'released'],
        ['b5', 'captured'],
        ['b6', 'release_pending'],
      ])
    );
    const { result } = renderHook(() => useHelperWallet('helper-21', []));
    await waitFor(() => expect(result.current.loading).toBe(false));
    // Only v2 jobs in progress or completed are asked about.
    expect(mockStatuses).toHaveBeenCalledWith(['b2', 'b3', 'b5', 'b6']);
    expect(result.current.heldJobs.map((j) => [j.id, !!j.releasing])).toEqual([
      ['b1', false],
      ['b2', true],
      ['b5', false],
      ['b6', true],
    ]);
  });

  it('a failed payment read keeps in-progress jobs held, drops completed ones, and keeps the Wallet working', async () => {
    mockStatuses.mockRejectedValue(new Error('network'));
    const { result } = renderHook(() => useHelperWallet('helper-21', []));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
    expect(result.current.heldJobs.map((j) => [j.id, !!j.releasing])).toEqual([
      ['b1', false],
      ['b2', false],
      ['b5', false],
    ]);
  });
});
