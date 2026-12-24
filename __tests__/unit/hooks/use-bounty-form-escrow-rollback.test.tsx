/**
 * Posting a bounty from the postings screen when the funding call fails
 * (PAY-04).
 *
 * The bounty INSERT trigger reserves the escrow in the same transaction as
 * the row, so an escrow call that errors or times out does not mean the
 * poster's money is still in the wallet. Deleting the bounty then left the
 * held escrow attached to nothing. Now the server is asked first:
 *   funded      -> the bounty stays and is shown as posted
 *   not funded  -> undone through cancelAndRefundBounty (refund first, then
 *                  delete), never a bare delete
 *   can't tell  -> nothing is deleted; the poster is told to check
 * The card-funded path likewise keeps the bounty when a charge's result is
 * unknown and could not be cancelled.
 */
import { act, renderHook } from '@testing-library/react-native';
import { Alert } from 'react-native';

const mockCreate = jest.fn();
const mockDelete = jest.fn();
const mockGetFunding = jest.fn();
const mockCancelAndRefund = jest.fn();
const mockCreateBountyPayment = jest.fn();
const mockCancelBountyPayment = jest.fn();
const mockConfirm = jest.fn();
const mockTrack = jest.fn().mockResolvedValue(undefined);
let mockNative = false;

jest.mock('lib/services/bounty-service', () => ({
  bountyService: { create: (...a: unknown[]) => mockCreate(...a), delete: (...a: unknown[]) => mockDelete(...a) },
}));
jest.mock('lib/services/bounty-funding-service', () => ({
  getBountyFundingRequirement: (...a: unknown[]) => mockGetFunding(...a),
}));
jest.mock('lib/services/bounty-cancel-refund', () => {
  class BountyRefundFailedError extends Error {}
  return {
    BountyRefundFailedError,
    cancelAndRefundBounty: (...a: unknown[]) => mockCancelAndRefund(...a),
  };
});
jest.mock('lib/services/bounty-payments-service', () => {
  class BountyPaymentError extends Error {
    code?: string;
    constructor(message: string, public httpStatus: number, code?: string) {
      super(message);
      this.code = code;
    }
  }
  return {
    BountyPaymentError,
    bountyPaymentsService: {
      createBountyPayment: (...a: unknown[]) => mockCreateBountyPayment(...a),
      cancelBountyPayment: (...a: unknown[]) => mockCancelBountyPayment(...a),
    },
  };
});
jest.mock('lib/services/stripe-service', () => ({
  stripeService: { confirmPaymentSecure: (...a: unknown[]) => mockConfirm(...a) },
  isPaymentOutcomeUnknown: (e: any) => e?.code === 'payment_outcome_unknown',
  paymentOutcomeUnknownError: (id?: string) => ({ code: 'payment_outcome_unknown', payment_intent_id: id }),
}));
jest.mock('lib/stripe-context', () => ({ useStripe: () => ({ paymentMethods: [{ id: 'pm_1' }] }) }));
jest.mock('lib/utils/error-logger', () => ({ logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() } }));
jest.mock('lib/utils/payment-architecture', () => ({ shouldUseStripeNativeFunding: () => mockNative }));
jest.mock('lib/moments/momentsService', () => ({ momentsService: { enqueue: jest.fn() } }));
jest.mock('lib/services/analytics-service', () => ({ analyticsService: { trackEvent: (...a: unknown[]) => mockTrack(...a) } }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useBountyForm } = require('../../../hooks/useBountyForm');

const BOUNTY = { id: 'b-1', title: 'Fix fence', amount: 40, is_for_honor: false, status: 'open', poster_id: 'u1' };

function setup() {
  const params = {
    currentUserId: 'u1',
    balance: 100,
    createEscrow: jest.fn().mockRejectedValue(new Error('Connection timed out')),
    refundEscrow: jest.fn().mockResolvedValue(true),
    refreshWallet: jest.fn(),
    isEmailVerified: true,
    setActiveScreen: jest.fn(),
    setMyBounties: jest.fn(),
    onError: jest.fn(),
  };
  const hook = renderHook(() => useBountyForm(params));
  act(() => {
    hook.result.current.setFormData((prev: any) => ({ ...prev, title: 'Fix fence', amount: 40, isForHonor: false }));
  });
  return { ...hook, params };
}

async function post(result: any) {
  await act(async () => {
    await result.current.handlePostBounty();
  });
}

const alertTitles = () => (Alert.alert as jest.Mock).mock.calls.map((c) => c[0]);

beforeEach(() => {
  jest.clearAllMocks();
  mockNative = false;
  mockCreate.mockResolvedValue({ ...BOUNTY });
  mockDelete.mockResolvedValue(true);
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

describe('wallet-funded bounty, escrow call failed', () => {
  test('the server holds the money: the bounty stays and is shown as posted', async () => {
    mockGetFunding.mockResolvedValue({ alreadyFunded: true });
    const { result, params } = setup();

    await post(result);

    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockCancelAndRefund).not.toHaveBeenCalled();
    expect(params.setMyBounties).toHaveBeenCalled();
    expect(params.refreshWallet).toHaveBeenCalled();
    expect(mockTrack.mock.calls.filter((c) => c[0] === 'payment_failed')).toHaveLength(0);
  });

  test('nothing is held: undone through cancelAndRefundBounty, never a bare delete', async () => {
    mockGetFunding.mockResolvedValue({ alreadyFunded: false });
    mockCancelAndRefund.mockResolvedValue({ refundAmount: 0, destination: null });
    const { result, params } = setup();

    await post(result);

    expect(mockCancelAndRefund).toHaveBeenCalledWith(expect.objectContaining({ id: 'b-1' }), {
      refundEscrow: params.refundEscrow,
      source: 'publish_rollback',
    });
    expect(mockDelete).not.toHaveBeenCalled();
    expect(params.setMyBounties).not.toHaveBeenCalled();
    expect(alertTitles()).toEqual(['Escrow Failed']);
  });

  test("the funding state can't be read: nothing is deleted and the poster is told to check", async () => {
    mockGetFunding.mockRejectedValue(new Error('rpc failed'));
    const { result, params } = setup();

    await post(result);

    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockCancelAndRefund).not.toHaveBeenCalled();
    expect(params.setMyBounties).not.toHaveBeenCalled();
    expect(alertTitles()).toEqual(["We couldn't confirm this bounty"]);
  });

  test('a funding read the server did not answer (known: false) is unknown, not "funded"', async () => {
    // getBountyFundingRequirement's fallback on a failed RPC says "already funded".
    mockGetFunding.mockResolvedValue({ alreadyFunded: true, known: false });
    const { result, params } = setup();

    await post(result);

    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockCancelAndRefund).not.toHaveBeenCalled();
    expect(params.setMyBounties).not.toHaveBeenCalled();
    expect(alertTitles()).toEqual(["We couldn't confirm this bounty"]);
  });

  test('an undo that fails leaves the bounty and says so', async () => {
    mockGetFunding.mockResolvedValue({ alreadyFunded: false });
    mockCancelAndRefund.mockRejectedValue(new Error('Failed to delete bounty'));
    const { result } = setup();

    await post(result);

    expect(mockDelete).not.toHaveBeenCalled();
    expect(alertTitles()).toEqual(["We couldn't confirm this bounty"]);
  });
});

describe('card-funded bounty, charge result unknown', () => {
  beforeEach(() => {
    mockNative = true;
    mockCreateBountyPayment.mockResolvedValue({ clientSecret: 'pi_b_secret_x', architectureVersion: 2 });
    mockConfirm.mockRejectedValue({ code: 'payment_outcome_unknown' });
  });

  test("a charge that can't be confirmed or cancelled keeps the bounty", async () => {
    mockCancelBountyPayment.mockRejectedValue(new Error('cannot cancel a processing intent'));
    const { result } = setup();

    await post(result);

    expect(mockDelete).not.toHaveBeenCalled();
    expect(alertTitles()).toEqual(["We couldn't confirm this bounty"]);
  });

  test('once the server has cancelled or refunded it, the bounty is removed', async () => {
    mockCancelBountyPayment.mockResolvedValue({ status: 'refund_pending' });
    const { result } = setup();

    await post(result);

    expect(mockCancelBountyPayment).toHaveBeenCalledWith('b-1', { allowRefundPending: true });
    expect(mockDelete).toHaveBeenCalledWith('b-1', 'publish_rollback');
    expect(alertTitles()).toEqual(['Bounty Not Posted']);
  });

  test('a still-processing charge is not treated as a decline', async () => {
    mockConfirm.mockResolvedValue({ id: 'pi_b', status: 'processing' });
    mockCancelBountyPayment.mockRejectedValue(new Error('cannot cancel'));
    const { result } = setup();

    await post(result);

    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockTrack.mock.calls.filter((c) => c[0] === 'payment_failed')).toHaveLength(0);
  });
});
