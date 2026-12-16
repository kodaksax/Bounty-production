/**
 * The poster's answer to a hunter's cancellation request
 * (error-handling audit 2026-12-04):
 *
 *  - POS-11: a failed load shows an error with "Try again", not "not found".
 *  - POS-10: a Stripe refund that is on its way (refund_pending) counts as
 *    done, and the poster is told it's on its way.
 *  - PAY-09: never "the bounty has been cancelled" when it wasn't; a refund
 *    issued before a failed write is reported as issued.
 *  - POS-12: one answer per tap, however many times it's pressed.
 *  - #1112: a wallet-funded job can be reopened for other hunters instead.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';

const mockBack = jest.fn();
const mockReplace = jest.fn();
let mockCanGoBack = true;
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ id: 'job-a' }),
  useRouter: () => ({ push: jest.fn(), replace: mockReplace, back: mockBack, canGoBack: () => mockCanGoBack }),
}));
jest.mock('lib/supabase', () => ({ isSupabaseConfigured: true, supabase: { from: jest.fn(), rpc: jest.fn() } }));
jest.mock('hooks/use-auth-context', () => ({ useAuthContext: () => ({ session: { user: { id: 'poster-1' } } }) }));
const mockRefundEscrow = jest.fn();
jest.mock('lib/wallet-context', () => ({ useWallet: () => ({ refundEscrow: mockRefundEscrow }) }));

const JOB = { id: 'job-a', title: 'Paint the fence', status: 'cancellation_requested', poster_id: 'poster-1', user_id: 'poster-1', accepted_by: 'helper-1', amount: 40, payment_architecture_version: 2 };
const REQUEST = { id: 'c-1', bountyId: 'job-a', requesterId: 'helper-1', requesterType: 'hunter', reason: 'Family emergency', status: 'pending', refundPercentage: 100 };
const mockGetBounty = jest.fn();
jest.mock('lib/services/bounty-service', () => ({ bountyService: { getById: (...a: unknown[]) => mockGetBounty(...a) } }));
const mockGetRequest = jest.fn();
const mockAccept = jest.fn();
const mockReject = jest.fn();
const mockReopen = jest.fn();
let mockReopenEnabled = false;
jest.mock('lib/cancellation/reopen-flag', () => ({ useReopenAfterCancellationEnabled: () => mockReopenEnabled }));
jest.mock('lib/services/cancellation-service', () => ({
  cancellationService: {
    getCancellationByBountyId: (...a: unknown[]) => mockGetRequest(...a),
    acceptCancellationWithOutcome: (...a: unknown[]) => mockAccept(...a),
    rejectCancellationWithOutcome: (...a: unknown[]) => mockReject(...a),
    reopenAfterHunterCancellation: (...a: unknown[]) => mockReopen(...a),
  },
}));
const mockCancelPayment = jest.fn();
jest.mock('lib/services/bounty-payments-service', () => ({
  bountyPaymentsService: { cancelBountyPayment: (...a: unknown[]) => mockCancelPayment(...a) },
}));
jest.mock('lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn() } }));
const mockShowToast = jest.fn();
jest.mock('../../lib/toast', () => ({ showToast: (...a: unknown[]) => mockShowToast(...a) }));
jest.mock('lucide-react-native', () => {
  const Icon = () => null;
  return { ArrowLeft: Icon, AlertCircle: Icon, CheckCircle: Icon, XCircle: Icon, HelpCircle: Icon, Phone: Icon, Mail: Icon, Flag: Icon, RotateCcw: Icon };
});

import CancellationResponseScreen from '../../app/bounty/[id]/cancellation-response';

const ALL = { includeHiddenElements: true } as const;
type Button = { text?: string; onPress?: () => unknown };
const alerts = () => (Alert.alert as jest.Mock).mock.calls as [string, string, Button[] | undefined][];

/** The accept dialog's own "Accept" handler, as the user would tap it. */
function confirmButton(text: string) {
  const call = alerts().find((c) => c[2]?.some((b) => b.text === text));
  return call![2]!.find((b) => b.text === text)!.onPress!;
}

/** Runs the screen's refund callback the way the real service does. */
function acceptCallingRefund(after: (refunded: boolean) => object) {
  mockAccept.mockImplementation(async (_id, _uid, _msg, refund: (b: string, t: string, p: number) => Promise<boolean>) =>
    after(await refund('job-a', 'Paint the fence', 100))
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockReopenEnabled = false;
  mockCanGoBack = true;
  mockGetBounty.mockResolvedValue(JOB);
  mockGetRequest.mockResolvedValue(REQUEST);
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

async function openAndAccept() {
  render(<CancellationResponseScreen />);
  fireEvent.press(await screen.findByText('Accept Cancellation', ALL));
  await confirmButton('Accept')();
}

describe('loading', () => {
  it('POS-11: a failed load offers "Try again", and trying again loads the request', async () => {
    mockGetRequest.mockRejectedValueOnce({ code: '', message: 'TypeError: Network request failed' });

    render(<CancellationResponseScreen />);

    expect(await screen.findByText("We couldn't load this cancellation request", ALL)).toBeTruthy();
    expect(screen.queryByText('Cancellation request not found', ALL)).toBeNull();
    expect(mockGetRequest).toHaveBeenCalledWith('job-a', { throwOnError: true });

    fireEvent.press(screen.getByText('Try again', ALL));
    expect(await screen.findByText('Accept Cancellation', ALL)).toBeTruthy();
  });

  it('POS-11: a request whose bounty did not load is a failed load too', async () => {
    mockGetBounty.mockResolvedValueOnce(null);
    render(<CancellationResponseScreen />);
    expect(await screen.findByText("We couldn't load this cancellation request", ALL)).toBeTruthy();
  });

  it('no request at all is still "not found"', async () => {
    mockGetRequest.mockResolvedValueOnce(null);
    render(<CancellationResponseScreen />);
    expect(await screen.findByText('Cancellation request not found', ALL)).toBeTruthy();
  });
});

// #1202: the push about a request opens this screen with nothing under it.
describe('leaving the page', () => {
  it("opened by a notification: Back goes to the poster's own page for the job", async () => {
    mockCanGoBack = false;
    render(<CancellationResponseScreen />);
    fireEvent.press(await screen.findByLabelText('Go back', ALL));
    expect(mockReplace).toHaveBeenCalledWith({ pathname: '/bounty/[id]', params: { id: 'job-a' } });
    expect(mockBack).not.toHaveBeenCalled();
  });

  it('opened from the job: Back returns to it', async () => {
    render(<CancellationResponseScreen />);
    fireEvent.press(await screen.findByLabelText('Go back', ALL));
    expect(mockBack).toHaveBeenCalledTimes(1);
    expect(mockReplace).not.toHaveBeenCalled();
  });
});

describe("the helper's reason", () => {
  it("is shown as they wrote it, without the app's own tag", async () => {
    mockGetRequest.mockResolvedValue({ ...REQUEST, reason: '[category:changed_mind] My car broke down' });
    render(<CancellationResponseScreen />);
    expect(await screen.findByText('My car broke down', ALL)).toBeTruthy();
    expect(screen.queryByText(/category:/, ALL)).toBeNull();
  });
});

describe('accepting', () => {
  it('POS-10: a refund on its way counts as done, and the poster is told so', async () => {
    mockCancelPayment.mockResolvedValue({ refunded: true, status: 'refund_pending' });
    acceptCallingRefund((ok) => ({ accepted: ok, refund: ok ? 'issued' : 'failed', bountyCancelled: ok }));

    await openAndAccept();

    expect(mockCancelPayment).toHaveBeenCalledWith('job-a', { allowRefundPending: true });
    await waitFor(() =>
      expect(Alert.alert).toHaveBeenCalledWith(
        'Success',
        'Cancellation accepted. The bounty has been cancelled and your refund is on its way to your card.',
        expect.any(Array)
      )
    );
  });

  it('PAY-09: accepted but the bounty did not change: never "has been cancelled"', async () => {
    mockCancelPayment.mockResolvedValue({ refunded: true, status: 'refunded' });
    acceptCallingRefund(() => ({ accepted: true, refund: 'issued', bountyCancelled: false, error: new Error('refused') }));

    await openAndAccept();

    await waitFor(() => expect(alerts().some((c) => c[0] === 'Cancellation accepted')).toBe(true));
    const [, message] = alerts().find((c) => c[0] === 'Cancellation accepted')!;
    expect(message).toMatch(/^Your refund was issued\. The job still shows as active/);
    expect(alerts().map((c) => c[1])).not.toContain('Cancellation accepted. The bounty has been cancelled.');
  });

  it('PAY-09: refund issued but the answer not recorded: says the refund was issued, offers no retry', async () => {
    mockCancelPayment.mockResolvedValue({ refunded: true, status: 'refunded' });
    acceptCallingRefund(() => ({ accepted: false, refund: 'issued', bountyCancelled: false, error: { code: '42501' } }));

    await openAndAccept();

    await waitFor(() => expect(alerts().some((c) => c[0] === 'Refund issued')).toBe(true));
    const [, message] = alerts().find((c) => c[0] === 'Refund issued')!;
    expect(message).toMatch(/^Your refund was issued\. We couldn't record your answer/);
    expect(alerts().map((c) => c[0])).not.toContain("Couldn't accept cancellation");
    expect(mockShowToast).not.toHaveBeenCalledWith(expect.objectContaining({ action: expect.anything() }));
  });

  it('a refund that may have gone through asks for a refresh, not a retry', async () => {
    mockCancelPayment.mockRejectedValue(Object.assign(new Error('Network error.'), { code: 'network_error' }));
    // The service catches the callback's throw and classifies it.
    mockAccept.mockImplementation(async (_id, _uid, _msg, refund: (b: string, t: string, p: number) => Promise<boolean>) => {
      await refund('job-a', 'Paint the fence', 100).catch(() => undefined);
      return { accepted: false, refund: 'unknown', bountyCancelled: false };
    });

    await openAndAccept();

    await waitFor(() => expect(alerts().some((c) => c[0] === 'Not confirmed yet')).toBe(true));
    const [, message, buttons] = alerts().find((c) => c[0] === 'Not confirmed yet')!;
    expect(message).toMatch(/couldn't confirm whether the refund went through/);
    expect(buttons?.map((b) => b.text)).toEqual(['Refresh', 'OK']);
  });

  it('a refused refund changed nothing: toast with "Try again"', async () => {
    acceptCallingRefund(() => ({ accepted: false, refund: 'failed', bountyCancelled: false, error: new Error('declined') }));
    mockCancelPayment.mockResolvedValue({ status: 'canceled' });

    await openAndAccept();

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(
        expect.objectContaining({ tone: 'error', action: expect.objectContaining({ label: 'Try again' }) })
      )
    );
  });

  it('POS-12: pressing "Accept" twice answers once', async () => {
    let finish: (v: object) => void = () => {};
    mockAccept.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    render(<CancellationResponseScreen />);
    fireEvent.press(await screen.findByText('Accept Cancellation', ALL));
    const accept = confirmButton('Accept');

    const first = accept();
    const second = accept();
    finish({ accepted: true, refund: 'issued', bountyCancelled: true });
    await Promise.all([first, second]);

    expect(mockAccept).toHaveBeenCalledTimes(1);
  });

  it('POS-12: an already-answered request reloads instead of failing', async () => {
    mockAccept.mockResolvedValue({ accepted: false, refund: 'not_attempted', bountyCancelled: false, notPending: true });

    await openAndAccept();

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'This request was already answered.' }))
    );
    await waitFor(() => expect(mockGetRequest).toHaveBeenCalledTimes(2));
  });
});

describe('reopening for other hunters (#1112)', () => {
  const WALLET_JOB = { ...JOB, payment_architecture_version: 1, is_for_honor: false };

  beforeEach(() => {
    mockReopenEnabled = true;
    mockGetBounty.mockResolvedValue(WALLET_JOB);
  });

  async function openAndReopen() {
    render(<CancellationResponseScreen />);
    fireEvent.press(await screen.findByText('Reopen for other hunters', ALL));
    await confirmButton('Reopen')();
  }

  it('reopens without refunding, and says the money is still held', async () => {
    mockReopen.mockResolvedValue({ reopened: true });

    await openAndReopen();

    expect(mockReopen).toHaveBeenCalledWith('c-1', undefined);
    expect(mockAccept).not.toHaveBeenCalled();
    expect(mockRefundEscrow).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(Alert.alert).toHaveBeenCalledWith(
        'Bounty reopened',
        "It's open to other hunters again, and your $40.00 is still held for the next one.",
        expect.any(Array)
      )
    );
  });

  it('a server refusal is explained, not retried', async () => {
    mockReopen.mockResolvedValue({ reopened: false, refusal: 'work_submitted' });

    await openAndReopen();

    await waitFor(() =>
      expect(Alert.alert).toHaveBeenCalledWith(
        "Couldn't reopen the bounty",
        expect.stringMatching(/already submitted work/),
        expect.any(Array)
      )
    );
  });

  it('is hidden while the flag is off', async () => {
    mockReopenEnabled = false;
    render(<CancellationResponseScreen />);
    expect(await screen.findByText('Accept Cancellation', ALL)).toBeTruthy();
    expect(screen.queryByText('Reopen for other hunters', ALL)).toBeNull();
  });

  it('is hidden for a job paid by card', async () => {
    mockGetBounty.mockResolvedValue(JOB);
    render(<CancellationResponseScreen />);
    expect(await screen.findByText('Accept Cancellation', ALL)).toBeTruthy();
    expect(screen.queryByText('Reopen for other hunters', ALL)).toBeNull();
  });

  it('an answered request that reopened the job says so, not "cancelled"', async () => {
    mockGetBounty.mockResolvedValue({ ...WALLET_JOB, status: 'open', accepted_by: null });
    mockGetRequest.mockResolvedValue({ ...REQUEST, status: 'accepted', refundAmount: 0 });
    render(<CancellationResponseScreen />);
    expect(
      await screen.findByText('This cancellation request was accepted and the bounty was reopened for other hunters.', ALL)
    ).toBeTruthy();
  });
});
