/**
 * A bounty edit refused before it was sent must reject, not return (POS-07).
 * The edit modal closes on a resolved save, so a refusal that only showed an
 * Alert and returned closed the modal as if it had saved and lost the edits.
 */
import { act, renderHook } from '@testing-library/react-native';

const mockGetAll = jest.fn();
const mockUpdate = jest.fn();
const mockAlert = jest.fn();

jest.mock('lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: (...a: unknown[]) => mockGetAll(...a) },
}));
jest.mock('lib/services/bounty-service', () => ({
  bountyService: { update: (...a: unknown[]) => mockUpdate(...a) },
}));
jest.mock('lib/services/application-withdrawal', () => ({
  discardApplication: jest.fn(),
  withdrawApplication: jest.fn(),
}));
jest.mock('lib/utils/bounty-visibility', () => ({ markBountyRemovedLocally: jest.fn() }));
jest.mock('../../../components/poster/confirm-dialog', () => ({
  useConfirmDialog: () => ({ ask: jest.fn(), dialog: null }),
  withdrawOfferCopy: jest.fn(),
}));
jest.mock('../../../lib/services/bounty-requirements-service', () => ({
  saveStructuredBountyEdit: jest.fn(),
}));
jest.mock('../../../lib/services/bounty-cancel-refund', () => ({
  BountyRefundFailedError: class extends Error {},
  cancelAndRefundBounty: jest.fn(),
}));
jest.mock('../../../lib/toast', () => ({ showToast: jest.fn() }));
jest.mock('../../../lib/wallet-context', () => ({ useWallet: () => ({ refundEscrow: jest.fn() }) }));

import { BountyUpdateError, describeBountyUpdateError } from '../../../lib/services/bounty-update-error';
import { useJobManagement } from '../../../hooks/useJobManagement';

const bounty = { id: 'b-1', title: 'Paint fence', amount: 50 } as any;

function setup() {
  const setMyBounties = jest.fn();
  const hook = renderHook(() =>
    useJobManagement({
      userId: 'poster-1',
      setMyBounties,
      reloadPosted: jest.fn(),
      reloadOffers: jest.fn(),
      hideForHunter: jest.fn(),
      markHiddenLocally: jest.fn(),
      setError: jest.fn(),
    } as any)
  );
  act(() => {
    hook.result.current.runJobAction(
      { key: 'edit', label: 'Edit', icon: 'edit', tone: 'neutral' } as any,
      { bounty } as any
    );
  });
  return { hook, setMyBounties };
}

beforeEach(() => {
  jest.clearAllMocks();
  require('react-native').Alert.alert = mockAlert;
});

it('rejects with the reason, keeping the edit open, when the offer check fails', async () => {
  mockGetAll.mockRejectedValue(new Error('Network request failed'));
  const { hook } = setup();

  let thrown: unknown;
  await act(async () => {
    thrown = await hook.result.current.edit.save({ title: 'Paint the whole fence' }).catch((e) => e);
  });

  expect(thrown).toBeInstanceOf(BountyUpdateError);
  expect(describeBountyUpdateError(thrown)).toMatch(/weren't saved/);
  expect(hook.result.current.edit.bounty).toBe(bounty);
  expect(mockUpdate).not.toHaveBeenCalled();
  expect(mockAlert).not.toHaveBeenCalled();
});

it('rejects when someone offered while the poster was editing', async () => {
  mockGetAll.mockResolvedValue([{ id: 'r-1' }]);
  const { hook } = setup();

  await act(async () => {
    await expect(hook.result.current.edit.save({ amount: 80 })).rejects.toMatchObject({
      code: 'terms_locked',
    });
  });

  expect(hook.result.current.edit.bounty).toBe(bounty);
  expect(mockUpdate).not.toHaveBeenCalled();
});

it('rejects when an offer arrived while the failed save was in flight', async () => {
  mockGetAll.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'r-1' }]);
  mockUpdate.mockRejectedValue(new Error('row changed'));
  const { hook, setMyBounties } = setup();

  await act(async () => {
    await expect(hook.result.current.edit.save({ amount: 80 })).rejects.toMatchObject({
      code: 'terms_locked',
    });
  });

  expect(hook.result.current.edit.bounty).toBe(bounty);
  // The optimistic change was rolled back.
  const lastUpdater = setMyBounties.mock.calls[setMyBounties.mock.calls.length - 1][0];
  expect(lastUpdater([{ ...bounty, amount: 80 }])).toEqual([bounty]);
});

it('closes the edit once the update succeeded', async () => {
  mockGetAll.mockResolvedValue([]);
  mockUpdate.mockResolvedValue({ ...bounty, title: 'Paint the whole fence' });
  const { hook } = setup();

  await act(async () => {
    await hook.result.current.edit.save({ title: 'Paint the whole fence' });
  });

  expect(hook.result.current.edit.bounty).toBeNull();
});
