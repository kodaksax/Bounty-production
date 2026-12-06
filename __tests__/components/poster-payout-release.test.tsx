/**
 * POS-05 / POS-06: the poster's payout screen (app/postings/[bountyId]/payout.tsx).
 *
 *  - Bounty ids are UUID strings. Number(uuid) is NaN, so the wallet release
 *    and the delete/archive updates all failed with misleading copy.
 *  - Once the release went through, a failure to mark the bounty complete is
 *    bookkeeping only: it must not say "Payout Not Finalized".
 *  - A release whose answer never came back is "not confirmed", not failed.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';
import { lightTheme } from '../../lib/themes/lightTheme';

const UUID = '3f2a9c1e-7b4d-4e8a-9f10-2c6b5d8e1a47';
const mockGetById = jest.fn();
const mockUpdate = jest.fn();
const mockReleaseFunds = jest.fn();
const mockReleaseBountyPayment = jest.fn();
let mockStripeNative = false;

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ bountyId: '3f2a9c1e-7b4d-4e8a-9f10-2c6b5d8e1a47' }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock('../../hooks/useSafeBack', () => ({ FEED_FALLBACK: '/', useSafeBack: () => jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('../../components/ui/success-animation', () => ({
  ConfettiAnimation: () => null,
  SuccessAnimation: () => null,
}));
jest.mock('../../components/ui/trust-safety-notice', () => ({ TrustSafetyNotice: () => null }));
jest.mock('../../lib/wallet-context', () => ({
  useWallet: () => ({ releaseFunds: mockReleaseFunds, logTransaction: jest.fn(), balance: 100 }),
}));
jest.mock('../../lib/utils/data-utils', () => ({ getCurrentUserId: () => 'poster-1' }));
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../lib/services/bounty-request-service', () => ({
  getHoursSinceClaimed: jest.fn().mockResolvedValue(1),
}));
jest.mock('../../lib/services/bounty-service', () => ({
  bountyService: {
    getById: (...a: unknown[]) => mockGetById(...a),
    update: (...a: unknown[]) => mockUpdate(...a),
  },
}));
jest.mock('../../lib/services/bounty-payments-service', () => {
  class BountyPaymentError extends Error {
    code?: string;
    httpStatus: number;
    constructor(message: string, httpStatus: number, code?: string) {
      super(message);
      this.httpStatus = httpStatus;
      this.code = code;
    }
  }
  return {
    BountyPaymentError,
    bountyPaymentsService: { releaseBountyPayment: (...a: unknown[]) => mockReleaseBountyPayment(...a) },
  };
});
jest.mock('../../lib/utils/payment-architecture', () => ({
  bountyHoldsUnreleasedEscrow: () => false,
  isPhase2Bounty: () => mockStripeNative,
  isStripeNativeBounty: () => mockStripeNative,
  isV3Bounty: () => false,
}));

import PayoutScreen from '../../app/postings/[bountyId]/payout';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { BountyPaymentError } = require('../../lib/services/bounty-payments-service');

const BOUNTY = {
  id: UUID,
  title: 'Clear the garage',
  amount: 60,
  is_for_honor: false,
  status: 'in_progress',
  poster_id: 'poster-1',
  accepted_by: 'hunter-1',
};

const alertTitles = () => (Alert.alert as jest.Mock).mock.calls.map((c) => c[0]);
const lastAlert = () => {
  const calls = (Alert.alert as jest.Mock).mock.calls;
  return { title: calls[calls.length - 1][0], message: calls[calls.length - 1][1] };
};

async function release() {
  render(<PayoutScreen />);
  await screen.findByText('Summary');
  const toggle = screen.UNSAFE_getByType('Switch' as any);
  await act(async () => {
    fireEvent(toggle, 'onValueChange', true);
  });
  const buttons = screen.getAllByText('Release payment');
  await act(async () => {
    fireEvent.press(buttons[buttons.length - 1]);
  });
}

// The shared react-native mock (jest.setup.js) has no Switch.
beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  require('react-native').Switch = 'Switch';
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.useRealTimers();
  mockStripeNative = false;
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  mockGetById.mockResolvedValue({ ...BOUNTY });
  mockUpdate.mockResolvedValue({ ...BOUNTY, status: 'completed' });
});

describe('payout release', () => {
  it('releases with the UUID unchanged (never Number(uuid))', async () => {
    mockReleaseFunds.mockResolvedValue(true);
    await release();
    await waitFor(() => expect(mockReleaseFunds).toHaveBeenCalled());
    expect(mockReleaseFunds.mock.calls[0][0]).toBe(UUID);
    expect(mockUpdate.mock.calls[0][0]).toBe(UUID);
  });

  it('a wallet release that is not confirmed says so, not "no active escrow"', async () => {
    mockReleaseFunds.mockResolvedValue(false);
    await release();
    await waitFor(() => expect(Alert.alert).toHaveBeenCalled());
    expect(lastAlert().message).toMatch(/couldn't confirm the payout/i);
    expect(lastAlert().message).not.toMatch(/no active escrow/i);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('release went through but completing the bounty failed: says the payment went through', async () => {
    mockReleaseFunds.mockResolvedValue(true);
    mockUpdate.mockRejectedValue(new Error("This bounty has moved on, so that change isn't allowed."));
    await release();
    await waitFor(() => expect(Alert.alert).toHaveBeenCalled());
    expect(alertTitles()).not.toContain('Payout Not Finalized');
    expect(lastAlert().title).toBe('Payment sent');
    expect(lastAlert().message).toMatch(/went through/);
    // Re-read so the screen shows the real state.
    await waitFor(() => expect(mockGetById).toHaveBeenCalledTimes(2));
  });

  it('Stripe release went through but completing the bounty failed: same', async () => {
    mockStripeNative = true;
    mockReleaseBountyPayment.mockResolvedValue({ released: true, status: 'released' });
    mockUpdate.mockRejectedValue(new Error('update failed'));
    await release();
    await waitFor(() => expect(Alert.alert).toHaveBeenCalled());
    expect(mockReleaseBountyPayment).toHaveBeenCalledWith(UUID, 'hunter-1');
    expect(lastAlert().title).toBe('Payment sent');
  });

  it('Stripe release with no answer is "not confirmed", never raw text', async () => {
    mockStripeNative = true;
    mockReleaseBountyPayment.mockRejectedValue(
      new BountyPaymentError('Network error. Please check your connection and try again.', 0, 'network_error')
    );
    await release();
    await waitFor(() => expect(Alert.alert).toHaveBeenCalled());
    expect(lastAlert().title).toBe('Payout Not Finalized');
    expect(lastAlert().message).toMatch(/couldn't confirm the payout/i);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('Stripe release refused with server text: shows a plain reason, not the raw string', async () => {
    mockStripeNative = true;
    mockReleaseBountyPayment.mockRejectedValue(
      new BountyPaymentError('function public.fn_release(uuid) does not exist', 500, 'server_error')
    );
    await release();
    await waitFor(() => expect(Alert.alert).toHaveBeenCalled());
    expect(lastAlert().message).not.toMatch(/fn_release|does not exist/);
  });
});

describe('archive and delete', () => {
  it('archive updates by UUID', async () => {
    mockGetById.mockResolvedValue({ ...BOUNTY, status: 'completed' });
    render(<PayoutScreen />);
    const archive = await screen.findByText('Archive');
    await act(async () => {
      fireEvent.press(archive);
    });
    const confirm = (Alert.alert as jest.Mock).mock.calls[0][2].find((b: any) => b.text === 'Archive');
    await act(async () => {
      await confirm.onPress();
    });
    expect(mockUpdate).toHaveBeenCalledWith(UUID, { status: 'archived' });
  });

  it('delete updates by UUID', async () => {
    render(<PayoutScreen />);
    const del = await screen.findByText('Delete');
    await act(async () => {
      fireEvent.press(del);
    });
    const confirm = (Alert.alert as jest.Mock).mock.calls[0][2].find((b: any) => b.text === 'Delete');
    await act(async () => {
      await confirm.onPress();
    });
    expect(mockUpdate).toHaveBeenCalledWith(UUID, { status: 'deleted' });
  });
});

// A failed read is "couldn't load", never "Bounty not found".
describe('loading the bounty', () => {
  it('asks for a thrown failure instead of a null', async () => {
    render(<PayoutScreen />);
    await screen.findByText('Summary');
    expect(mockGetById).toHaveBeenCalledWith(UUID, { throwOnError: true });
  });

  it('shows the connection copy, not "not found", when the read failed', async () => {
    mockGetById.mockRejectedValue(new TypeError('Network request failed'));
    render(<PayoutScreen />);

    await screen.findByText(/couldn't connect|check your (internet )?connection/i);
    expect(screen.queryByText(/not found/i)).toBeNull();
  });

  it('says the bounty is gone only when it really is', async () => {
    mockGetById.mockResolvedValue(null);
    render(<PayoutScreen />);

    await screen.findByText("This bounty isn't available any more.");
  });
});
