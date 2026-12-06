/**
 * POS-01 / POS-04 / POS-18, through the real useBountyPublish submit body.
 *
 *  - Escrow fails and the bounty can't be taken back down: the poster is told
 *    it may still be live (never "not posted"), offered the bounty, the draft
 *    is kept, and nothing reports a publish.
 *  - Stripe payment fails and can't be undone: the bounty is kept, not deleted.
 *  - Offline: queued copy, the draft is kept, no "posted" screen.
 *  - A failed publish on native is one dialog.
 */
import { act, renderHook } from '@testing-library/react-native';

const mockCreateBounty = jest.fn();
const mockDeleteBounty = jest.fn();
const mockKeepUnresolved = jest.fn();
const mockCreateEscrow = jest.fn();
const mockCreatePayment = jest.fn();
const mockCancelPayment = jest.fn();
const mockConfirm = jest.fn();
const mockPush = jest.fn();
let mockStripeNative = false;

jest.mock('lib/services/bounty-funding-service', () => ({
  canDeferBountyFunding: jest.fn().mockResolvedValue(false),
  amountBucket: () => '25_49',
}));
jest.mock('app/services/bountyService', () => ({
  bountyService: {
    createBounty: (...a: unknown[]) => mockCreateBounty(...a),
    deleteBounty: (...a: unknown[]) => mockDeleteBounty(...a),
    keepUnresolvedBounty: (...a: unknown[]) => mockKeepUnresolved(...a),
  },
}));
jest.mock('lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('lib/services/bounty-payments-service', () => ({
  bountyPaymentsService: {
    createBountyPayment: (...a: unknown[]) => mockCreatePayment(...a),
    cancelBountyPayment: (...a: unknown[]) => mockCancelPayment(...a),
  },
}));
jest.mock('lib/services/stripe-service', () => ({
  stripeService: { confirmPaymentSecure: (...a: unknown[]) => mockConfirm(...a) },
}));
jest.mock('lib/utils/payment-architecture', () => ({
  shouldUseStripeNativeFunding: () => mockStripeNative,
}));
jest.mock('expo-router', () => ({ router: { push: (...a: unknown[]) => mockPush(...a) } }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useBountyPublish } = require('app/screens/CreateBounty/useBountyPublish');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Alert, Platform } = require('react-native');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { BountyRollbackFailedError } = require('app/services/bountyPublishErrors');

const UUID = '3f2a9c1e-7b4d-4e8a-9f10-2c6b5d8e1a47';
const DRAFT = {
  title: 'Walk my dog',
  description: 'Twice round the block',
  amount: 30,
  isForHonor: false,
  category: 'errands',
  workType: 'online',
  attachments: [],
};

async function setup() {
  const onPublished = jest.fn();
  const onCancelGate = jest.fn();
  const clearDraft = jest.fn().mockResolvedValue(undefined);
  const { result } = renderHook(() =>
    useBountyPublish({
      surface: 'create_flow',
      draft: DRAFT,
      clearDraft,
      balance: 100,
      createEscrow: mockCreateEscrow,
      paymentMethods: [{ id: 'pm_1' }],
      sessionUserId: 'poster-1',
      canPostBounties: true,
      onPublished,
      onEditAmount: jest.fn(),
      onCancelGate,
      suppressSuccessAlert: true,
    })
  );
  await act(async () => {});
  return { result, onPublished, onCancelGate, clearDraft };
}

const alerts = () => (Alert.alert as jest.Mock).mock.calls;

beforeEach(() => {
  jest.clearAllMocks();
  mockStripeNative = false;
  Platform.OS = 'ios';
  (Alert.alert as jest.Mock).mockImplementation(() => {});
  mockCreateBounty.mockResolvedValue({ bounty: { id: UUID, funding_mode: 'at_post' }, created: true });
});

describe('escrow fails after the bounty was created (v1)', () => {
  beforeEach(() => {
    mockCreateEscrow.mockRejectedValue(new Error('Failed to create escrow on server'));
  });

  test('rollback could not delete it: says it may still be live, never "not posted"', async () => {
    mockDeleteBounty.mockResolvedValue(false);
    const { result, onPublished, clearDraft } = await setup();
    await act(async () => {
      await result.current.publish();
    });

    expect(mockDeleteBounty).toHaveBeenCalledWith(UUID);
    expect(result.current.submitError).toBeInstanceOf(BountyRollbackFailedError);
    expect(result.current.submitError.bountyId).toBe(UUID);
    expect(onPublished).not.toHaveBeenCalled();
    expect(clearDraft).not.toHaveBeenCalled();

    expect(alerts()).toHaveLength(1);
    const [title, message, buttons] = alerts()[0];
    expect(title).toBe('Check your bounty');
    expect(message).toMatch(/may still be live/);
    expect(message).not.toMatch(/not posted/i);
    expect(buttons.map((b: { text: string }) => b.text)).toEqual(['View bounty', 'OK']);

    buttons[0].onPress();
    expect(mockPush).toHaveBeenCalledWith(`/postings/${UUID}`);
  });

  test('the banner action after an unresolved rollback opens the bounty instead of posting again', async () => {
    mockDeleteBounty.mockResolvedValue(false);
    const { result } = await setup();
    await act(async () => {
      await result.current.publish();
    });
    mockCreateBounty.mockClear();
    await act(async () => {
      result.current.retry(DRAFT);
    });
    expect(mockPush).toHaveBeenCalledWith(`/postings/${UUID}`);
    expect(mockCreateBounty).not.toHaveBeenCalled();
  });

  test('rollback deleted it: an ordinary failure, the draft is kept', async () => {
    mockDeleteBounty.mockResolvedValue(true);
    const { result, onPublished, clearDraft } = await setup();
    await act(async () => {
      await result.current.publish();
    });

    expect(result.current.submitError).not.toBeInstanceOf(BountyRollbackFailedError);
    expect(onPublished).not.toHaveBeenCalled();
    expect(clearDraft).not.toHaveBeenCalled();
    // POS-18: one dialog on native (the composer's banner is web-only).
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0][1]).toMatch(/draft has been saved/);
  });

  test('web shows no dialog (the banner shows it)', async () => {
    Platform.OS = 'web';
    mockDeleteBounty.mockResolvedValue(true);
    const { result } = await setup();
    await act(async () => {
      await result.current.publish();
    });
    expect(result.current.submitError).toBeTruthy();
    expect(alerts()).toHaveLength(0);
  });
});

describe('Stripe payment fails after the bounty was created (v2)', () => {
  beforeEach(() => {
    mockStripeNative = true;
    mockCreatePayment.mockResolvedValue({ clientSecret: 'cs_1', architectureVersion: 2 });
    mockConfirm.mockRejectedValue(new Error('Network request failed'));
  });

  test('payment could not be undone: the bounty is kept, not deleted, and the poster sent to check it', async () => {
    mockCancelPayment.mockRejectedValue(new Error('Network request failed'));
    const { result, onPublished } = await setup();
    await act(async () => {
      await result.current.publish();
    });

    expect(mockDeleteBounty).not.toHaveBeenCalled();
    expect(mockKeepUnresolved).toHaveBeenCalledWith(UUID);
    expect(result.current.submitError).toBeInstanceOf(BountyRollbackFailedError);
    expect(onPublished).not.toHaveBeenCalled();
  });

  test('no payment was ever created: rolled back as before', async () => {
    mockCancelPayment.mockRejectedValue(Object.assign(new Error('no payment'), { code: 'no_payment' }));
    mockDeleteBounty.mockResolvedValue(true);
    const { result } = await setup();
    await act(async () => {
      await result.current.publish();
    });

    expect(mockDeleteBounty).toHaveBeenCalledWith(UUID);
    expect(result.current.submitError).not.toBeInstanceOf(BountyRollbackFailedError);
  });

  test('payment undone but the bounty could not be deleted: may still be live', async () => {
    mockCancelPayment.mockResolvedValue({ status: 'canceled' });
    mockDeleteBounty.mockResolvedValue(false);
    const { result } = await setup();
    await act(async () => {
      await result.current.publish();
    });
    expect(result.current.submitError).toBeInstanceOf(BountyRollbackFailedError);
  });
});

describe('offline publish (POS-04)', () => {
  beforeEach(() => {
    mockCreateBounty.mockResolvedValue({
      bounty: { id: 'temp-1-abc' },
      created: true,
      queued: true,
    });
  });

  test('says it is saved to post, keeps the draft, and shows no "posted" screen', async () => {
    const { result, onPublished, clearDraft, onCancelGate } = await setup();
    await act(async () => {
      await result.current.publish();
    });

    expect(onPublished).not.toHaveBeenCalled();
    expect(clearDraft).not.toHaveBeenCalled();
    expect(mockCreateEscrow).not.toHaveBeenCalled();
    expect(alerts()).toHaveLength(1);
    const [title, message, buttons] = alerts()[0];
    expect(title).toBe('Saved to post');
    expect(message).toMatch(/isn't posted yet/);
    expect(message).not.toMatch(/Hunters can see it/);
    // Leaving after a queued post is not an abandon.
    expect(result.current.publishedRef.current).toBe(true);
    buttons[0].onPress();
    expect(onCancelGate).toHaveBeenCalled();
  });

  test('an enqueue failure is a failure, not a queued post', async () => {
    mockCreateBounty.mockRejectedValue(new Error('storage full'));
    const { result, onPublished, clearDraft } = await setup();
    await act(async () => {
      await result.current.publish();
    });
    expect(result.current.submitError).toBeTruthy();
    expect(onPublished).not.toHaveBeenCalled();
    expect(clearDraft).not.toHaveBeenCalled();
  });
});
