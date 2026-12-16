// The pay-at-accept gate state machine (hooks/useAcceptFunding).
//
// This is the seam between "the poster tapped Select" and "the acceptance is
// attempted". The invariants under test:
//
//   * a bounty that needs no funding resolves TRUE with no UI at all, so
//     existing posters gain zero friction;
//   * when the balance covers it, ONE tap ("Confirm & hire") resolves true;
//   * when it is short, the gate opens straight on the pay sheet — no
//     "insufficient" summary, no keypad — and resolves true ON ITS OWN once
//     the SERVER says the shortfall is covered, never off the amount the
//     sheet reported;
//   * a cancelled or failed charge resolves nothing and leaves the sheet up:
//     the bounty stays open, nothing is charged;
//   * a partial deposit re-prompts for the remainder, but a deposit the server
//     has not seen yet never does (that would charge the same money twice);
//   * backing out — by tapping cancel, by unmounting, or by backgrounding —
//     emits accept_blocked_by_payment ONCE per gate; cancel and unmount also
//     resolve false so the caller never accepts anything;
//   * failures are surfaced by bucketed reason and only funding failures
//     reopen the gate in place.

import { act, renderHook, waitFor } from '@testing-library/react-native';

const mockGetRequirement = jest.fn();
const mockTrackEvent = jest.fn();

// lib/supabase pulls in expo-secure-store/Platform at import time; the funding
// service only needs `supabase.rpc` here, and every RPC in this suite is stubbed
// at the service boundary below anyway.
jest.mock('lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: { rpc: jest.fn().mockResolvedValue({ data: null, error: null }) },
}));

jest.mock('lib/services/bounty-funding-service', () => {
  const actual = jest.requireActual('lib/services/bounty-funding-service');
  return {
    ...actual,
    // Only the network read is stubbed. classifyAcceptFundingError,
    // describeAcceptFundingFailure and amountBucket run for real, so this suite
    // exercises the same classification the app ships.
    getBountyFundingRequirement: (...args: unknown[]) => mockGetRequirement(...args),
  };
});

const mockLoad = jest.fn();
const mockReconcile = jest.fn();
const mockSave = jest.fn();
jest.mock('lib/services/unresolved-deposit', () => ({
  loadUnresolvedDeposit: (...a: unknown[]) => mockLoad(...a),
  reconcileUnresolvedDeposit: (...a: unknown[]) => mockReconcile(...a),
  saveUnresolvedDeposit: (...a: unknown[]) => mockSave(...a),
}));

jest.mock('lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: (...args: unknown[]) => mockTrackEvent(...args) },
}));

// react-native (including Alert.alert and AppState as jest.fns) is already
// mocked globally in jest.setup.js — mocking it again here would strip
// Platform/StyleSheet from everything that imports it transitively.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const RN = require('react-native');
const mockAlert = RN.Alert.alert as jest.Mock;
const mockAppStateListen = RN.AppState.addEventListener as jest.Mock;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useAcceptFunding } = require('hooks/useAcceptFunding');

const NEEDS_FUNDING = {
  bountyId: 'b1',
  fundingMode: 'at_accept' as const,
  requiresFunding: true,
  amountRequired: 50,
  alreadyFunded: false,
  posterBalance: 50,
  shortfall: 0,
};

const NEEDS_TOPUP = { ...NEEDS_FUNDING, posterBalance: 20, shortfall: 30 };
const COVERED_AFTER_TOPUP = { ...NEEDS_FUNDING, posterBalance: 50, shortfall: 0 };

const NO_FUNDING = {
  bountyId: 'b2',
  fundingMode: 'at_post' as const,
  requiresFunding: false,
  amountRequired: 0,
  alreadyFunded: true,
  posterBalance: 0,
  shortfall: 0,
};

const eventNames = () => mockTrackEvent.mock.calls.map(c => c[0]);
const propsFor = (name: string) => mockTrackEvent.mock.calls.find(c => c[0] === name)?.[1];
const allPropsFor = (name: string) =>
  mockTrackEvent.mock.calls.filter(c => c[0] === name).map(c => c[1]);

// No real waiting in the settle poll: the hook accepts the cadence as options
// precisely so tests can exercise the poll without fake timers.
const FAST = { settlePollAttempts: 2, settlePollDelayMs: 1, pendingPollDelayMs: 1 };

/**
 * Opens the gate and returns a probe for the still-pending promise.
 *
 * The promise settles a tick before React renders the closed gate, so after
 * waiting for the probe, read `gate` inside waitFor. Read directly, it could
 * still show the stage before on a busy machine (#1156).
 */
function openGate(result: { current: any }, requirement: unknown, context = {}) {
  mockGetRequirement.mockResolvedValueOnce(requirement);
  const probe = { settled: false, resolved: undefined as boolean | undefined };
  act(() => {
    void result.current.ensureFunded('b1', { variant: 'deferred', ...context }).then((v: boolean) => {
      probe.settled = true;
      probe.resolved = v;
    });
  });
  return probe;
}

describe('useAcceptFunding', () => {
  beforeEach(() => {
    mockGetRequirement.mockReset();
    mockTrackEvent.mockReset();
    mockAlert.mockReset();
    mockAppStateListen.mockClear();
    mockLoad.mockReset().mockResolvedValue(null);
    mockReconcile.mockReset().mockResolvedValue('pending');
    mockSave.mockReset().mockResolvedValue(undefined);
  });

  test('a bounty needing no funding resolves true with no gate shown', async () => {
    mockGetRequirement.mockResolvedValue(NO_FUNDING);
    const { result } = renderHook(() => useAcceptFunding(FAST));

    let resolved: boolean | undefined;
    await act(async () => {
      resolved = await result.current.ensureFunded('b2');
    });

    expect(resolved).toBe(true);
    expect(result.current.gate.active).toBe(false);
    // No experiment UI, and no experiment events, for existing posters.
    expect(eventNames()).not.toContain('accept_funding_required');
  });

  describe('balance covers the amount', () => {
    test('shows the confirmation and resolves true on the single confirm tap', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_FUNDING, {
        hunterName: 'Ada',
        hunterAvatar: 'https://cdn/ada.png',
      });

      await waitFor(() => expect(result.current.gate.stage).toBe('confirm'));
      expect(result.current.gate.active).toBe(true);
      expect(result.current.gate.hunterName).toBe('Ada');
      expect(result.current.gate.hunterAvatar).toBe('https://cdn/ada.png');
      expect(result.current.gate.requirement?.amountRequired).toBe(50);
      // Crucially: still unresolved. Nothing may be accepted yet.
      expect(probe.settled).toBe(false);

      await act(async () => {
        result.current.gate.onConfirm();
      });

      expect(probe.resolved).toBe(true);
      expect(result.current.gate.active).toBe(false);
      expect(propsFor('accept_funding_required')).toMatchObject({ balanceCovers: true });
      expect(propsFor('accept_funding_started')).toMatchObject({ paymentRequired: false });
    });

    test('backing out resolves false, charges nothing, and emits accept_blocked_by_payment', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_FUNDING);
      await waitFor(() => expect(result.current.gate.stage).toBe('confirm'));

      await act(async () => {
        result.current.gate.onCancel();
      });

      expect(probe.resolved).toBe(false);
      expect(result.current.gate.active).toBe(false);
      expect(propsFor('accept_blocked_by_payment')).toMatchObject({
        stage: 'confirm',
        trigger: 'cancel',
      });
    });
  });

  describe('balance is short: the pay sheet', () => {
    test('opens directly on the pay sheet — no shortfall summary, no keypad', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      openGate(result, NEEDS_TOPUP);

      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));
      expect(result.current.gate.active).toBe(true);
      expect(result.current.gate.requirement?.shortfall).toBe(30);
    });

    test('keeps an indeterminate payment pending and does not allow cancellation', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_TOPUP);

      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));
      act(() => result.current.gate.onPaymentPending());

      expect(result.current.gate.stage).toBe('pending');
      expect(result.current.gate.active).toBe(true);
      act(() => result.current.gate.onCancel());
      expect(result.current.gate.stage).toBe('pending');
      expect(probe.settled).toBe(false);
      expect(result.current.gate.remainderAfterDeposit).toBe(false);
      expect(propsFor('accept_funding_required')).toMatchObject({ balanceCovers: false });
    });

    describe('leaving while a payment confirms (E.3)', () => {
      const SAVED = { paymentIntentId: 'pi_abcdefgh', amount: 30, bountyId: 'b1', hunterName: 'Sam', savedAt: new Date().toISOString() };

      test('the payment is saved first, then leaving hires nobody', async () => {
        const { result } = renderHook(() => useAcceptFunding({ ...FAST, pendingPollDelayMs: 60000 }));
        const probe = openGate(result, NEEDS_TOPUP, { hunterName: 'Sam' });
        await waitFor(() => expect(result.current.gate.stage).toBe('pay'));
        act(() => result.current.gate.onPaymentPending(30, 'pi_abcdefgh'));
        expect(mockSave).toHaveBeenCalledWith({ paymentIntentId: 'pi_abcdefgh', amount: 30, bountyId: 'b1', hunterName: 'Sam' });
        expect(result.current.gate.canLeavePending).toBe(true);
        await act(async () => result.current.gate.onLeavePending());
        expect(probe.resolved).toBe(false);
        expect(result.current.gate.active).toBe(false);
        expect(propsFor('accept_blocked_by_payment')).toMatchObject({ trigger: 'left_pending', stage: 'pending' });
      });

      test('without a payment id it cannot be remembered, so it cannot be left', async () => {
        const { result } = renderHook(() => useAcceptFunding(FAST));
        openGate(result, NEEDS_TOPUP);
        await waitFor(() => expect(result.current.gate.stage).toBe('pay'));
        act(() => result.current.gate.onPaymentPending(30));
        expect(result.current.gate.canLeavePending).toBe(false);
        act(() => result.current.gate.onLeavePending());
        expect(result.current.gate.stage).toBe('pending');
      });

      test('a saved payment that is still unresolved blocks another charge on a new screen', async () => {
        mockLoad.mockResolvedValue(SAVED);
        const { result } = renderHook(() => useAcceptFunding(FAST));
        const probe = openGate(result, NEEDS_TOPUP);
        await waitFor(() => expect(probe.resolved).toBe(false));
        await waitFor(() => expect(result.current.gate.active).toBe(false));
        expect(mockAlert.mock.calls[0][0]).toBe('Your payment is still confirming');
      });

      test('"no funding required" is not trusted while one is unresolved (a failed read says the same)', async () => {
        mockLoad.mockResolvedValue(SAVED);
        const { result } = renderHook(() => useAcceptFunding(FAST));
        const probe = openGate(result, NO_FUNDING);
        await waitFor(() => expect(probe.resolved).toBe(false));
      });

      test('a failed requirement read while one is unresolved does not let the hire through', async () => {
        mockLoad.mockResolvedValue(SAVED);
        mockGetRequirement.mockRejectedValueOnce(new Error('offline'));
        const { result } = renderHook(() => useAcceptFunding(FAST));
        let resolved: boolean | undefined;
        await act(async () => {
          resolved = await result.current.ensureFunded('b1');
        });
        expect(resolved).toBe(false);
      });

      test('a hire the balance already covers needs no charge and goes on', async () => {
        mockLoad.mockResolvedValue(SAVED);
        const { result } = renderHook(() => useAcceptFunding(FAST));
        openGate(result, NEEDS_FUNDING);
        await waitFor(() => expect(result.current.gate.stage).toBe('confirm'));
      });

      test.each([
        ['credited', COVERED_AFTER_TOPUP, 'confirm'],
        ['not_charged', NEEDS_TOPUP, 'pay'],
      ])('once %s, hiring carries on', async (verdict, requirement, stage) => {
        mockLoad.mockResolvedValue(SAVED);
        mockReconcile.mockResolvedValue(verdict);
        const { result } = renderHook(() => useAcceptFunding(FAST));
        openGate(result, requirement);
        await waitFor(() => expect(result.current.gate.stage).toBe(stage));
      });

      test('staying: a credited payment finishes the hire by itself', async () => {
        mockReconcile.mockResolvedValue('credited');
        const { result } = renderHook(() => useAcceptFunding(FAST));
        const probe = openGate(result, NEEDS_TOPUP);
        await waitFor(() => expect(result.current.gate.stage).toBe('pay'));
        mockGetRequirement.mockResolvedValue(COVERED_AFTER_TOPUP);
        act(() => result.current.gate.onPaymentPending(30, 'pi_abcdefgh'));
        await waitFor(() => expect(probe.resolved).toBe(true));
      });

      test('staying: a payment that did not happen goes back to the pay sheet and says so', async () => {
        mockReconcile.mockResolvedValue('not_charged');
        const { result } = renderHook(() => useAcceptFunding(FAST));
        const probe = openGate(result, NEEDS_TOPUP);
        await waitFor(() => expect(result.current.gate.stage).toBe('pay'));
        act(() => result.current.gate.onPaymentPending(30, 'pi_abcdefgh'));
        await waitFor(() => expect(result.current.gate.paymentFailure).toBeTruthy());
        expect(result.current.gate.stage).toBe('pay');
        expect(probe.settled).toBe(false);
      });

      test('a captured payment the wallet has not caught up with is saved too', async () => {
        const { result } = renderHook(() => useAcceptFunding(FAST));
        const probe = openGate(result, NEEDS_TOPUP, { hunterName: 'Sam' });
        await waitFor(() => expect(result.current.gate.stage).toBe('pay'));
        mockGetRequirement.mockResolvedValue(NEEDS_TOPUP);
        await act(async () => result.current.gate.onPaymentSucceeded(30, 'pi_abcdefgh'));
        await waitFor(() => expect(probe.resolved).toBe(false));
        expect(mockSave).toHaveBeenCalledWith(expect.objectContaining({ paymentIntentId: 'pi_abcdefgh', amount: 30 }));
      });
    });

    test('resolves true only after the SERVER reports the shortfall covered, with no further tap', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      act(() => result.current.gate.onPaymentStarted('card'));
      expect(propsFor('accept_funding_started')).toMatchObject({
        paymentRequired: true,
        paymentMethod: 'card',
      });
      // Handing the shortfall to Stripe does not resolve anything.
      expect(probe.settled).toBe(false);

      // The sheet says $30 was captured; the server is the one that decides.
      mockGetRequirement.mockResolvedValueOnce(COVERED_AFTER_TOPUP);
      await act(async () => {
        result.current.gate.onPaymentSucceeded(30);
      });

      await waitFor(() => expect(probe.resolved).toBe(true));
      await waitFor(() => expect(result.current.gate.active).toBe(false));
      // One read to open, one to settle — the typed/reported amount was never
      // used to decide.
      expect(mockGetRequirement).toHaveBeenCalledTimes(2);
    });

    test('a captured payment the server has not seen yet is waited for, then resolves', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      // /wallet/deposit failed and the webhook is slow: the first re-read
      // still shows the old balance; the next one has the money.
      mockGetRequirement
        .mockResolvedValueOnce(NEEDS_TOPUP)
        .mockResolvedValueOnce(COVERED_AFTER_TOPUP);

      await act(async () => {
        result.current.gate.onPaymentSucceeded(30);
      });

      await waitFor(() => expect(probe.resolved).toBe(true));
      expect(mockGetRequirement).toHaveBeenCalledTimes(3);
      // While waiting the gate was visibly settling, never back on the sheet.
      expect(allPropsFor('accept_funding_failed')).toHaveLength(0);
    });

    test('a partial deposit re-prompts for the remainder instead of resolving', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      // $10 landed (balance 20 -> 30); $20 still short.
      const PARTIAL = { ...NEEDS_TOPUP, posterBalance: 30, shortfall: 20 };
      mockGetRequirement.mockResolvedValue(PARTIAL);

      await act(async () => {
        result.current.gate.onPaymentSucceeded(10);
      });

      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));
      expect(result.current.gate.requirement?.shortfall).toBe(20);
      expect(result.current.gate.remainderAfterDeposit).toBe(true);
      expect(probe.settled).toBe(false);
      expect(propsFor('accept_funding_failed')).toMatchObject({ reason: 'partial_deposit' });

      // ...and the remainder going through resolves it.
      mockGetRequirement.mockResolvedValue(COVERED_AFTER_TOPUP);
      await act(async () => {
        result.current.gate.onPaymentSucceeded(20);
      });
      await waitFor(() => expect(probe.resolved).toBe(true));
    });

    // The charge succeeded but the server's balance never moved within the
    // bounded wait. This used to go back to 'pay' showing "Payment received.
    // $X more is needed" beside "Pay $X & hire" — the same amount again, so a
    // second tap was a second real charge.
    test('a deposit the server has not seen after the bounded wait closes instead of asking to pay again', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_TOPUP, { hunterName: 'Sam' });
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      mockGetRequirement.mockResolvedValue(NEEDS_TOPUP);
      await act(async () => {
        result.current.gate.onPaymentSucceeded(30);
      });

      await waitFor(() => expect(probe.resolved).toBe(false));
      // Open + first settle read + FAST.settlePollAttempts polls, then stop.
      expect(mockGetRequirement).toHaveBeenCalledTimes(2 + FAST.settlePollAttempts);
      await waitFor(() => expect(result.current.gate.stage).toBe('idle'));
      expect(result.current.gate.remainderAfterDeposit).toBe(false);
      expect(mockAlert).toHaveBeenCalledTimes(1);
      const [title, message] = mockAlert.mock.calls[0];
      expect(title).toBe('Your payment went through');
      expect(message).toContain('$30.00');
      expect(message).toContain('Nothing more will be charged');
      expect(message).toContain('Sam');
      expect(propsFor('accept_funding_failed')).toMatchObject({ reason: 'deposit_unconfirmed' });
      expect(allPropsFor('accept_funding_failed').some(p => p.reason === 'partial_deposit')).toBe(false);
      expect(allPropsFor('accept_blocked_by_payment')).toEqual([
        expect.objectContaining({ trigger: 'deposit_unconfirmed', stage: 'settling', bounty_id: 'b1' }),
      ]);
    });

    test('reopening after an unconfirmed deposit reconciles it before another top-up', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const firstProbe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      mockGetRequirement.mockResolvedValue(NEEDS_TOPUP);
      await act(async () => {
        result.current.gate.onPaymentSucceeded(30);
      });
      await waitFor(() => expect(firstProbe.resolved).toBe(false));

      mockGetRequirement.mockResolvedValue(NEEDS_TOPUP);
      const retryProbe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(retryProbe.resolved).toBe(false));
      await waitFor(() => expect(result.current.gate.active).toBe(false));
      await waitFor(() => expect(result.current.gate.stage).toBe('idle'));
      expect(mockAlert).toHaveBeenCalledTimes(2);
      // The second hire attempt never got a sheet: still blocked at payment.
      expect(allPropsFor('accept_blocked_by_payment').map(p => p.trigger)).toEqual([
        'deposit_unconfirmed',
        'prior_deposit_unconfirmed',
      ]);

      mockGetRequirement.mockResolvedValue(COVERED_AFTER_TOPUP);
      const reconciledProbe = openGate(result, COVERED_AFTER_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('confirm'));
      expect(reconciledProbe.settled).toBe(false);
      act(() => result.current.gate.onConfirm());
      await waitFor(() => expect(reconciledProbe.resolved).toBe(true));
    });

    test('a failed requirement fetch during retry omits unknown funding properties', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const firstProbe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      mockGetRequirement.mockResolvedValue(NEEDS_TOPUP);
      await act(async () => {
        result.current.gate.onPaymentSucceeded(30);
      });
      await waitFor(() => expect(firstProbe.resolved).toBe(false));

      mockGetRequirement.mockRejectedValueOnce(new Error('offline'));
      let retryResolved: boolean | undefined;
      await act(async () => {
        retryResolved = await result.current.ensureFunded('b1', {
          variant: 'deferred',
          applicationId: 'app1',
        });
      });

      expect(retryResolved).toBe(false);
      const blocked = allPropsFor('accept_blocked_by_payment').slice(-1)[0];
      expect(blocked).toMatchObject({
        trigger: 'prior_deposit_unconfirmed',
        bounty_id: 'b1',
        application_id: 'app1',
      });
      expect(blocked).not.toHaveProperty('amountBucket');
      expect(blocked).not.toHaveProperty('fundingMode');
      expect(blocked).not.toHaveProperty('firstBounty');
    });

    test('a cancelled payment leaves the sheet up and resolves nothing', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      act(() => result.current.gate.onPaymentStarted('applePay'));
      act(() => result.current.gate.onPaymentFailed('cancelled'));

      expect(result.current.gate.stage).toBe('pay');
      expect(result.current.gate.active).toBe(true);
      expect(probe.settled).toBe(false);
      expect(propsFor('accept_funding_failed')).toMatchObject({ reason: 'payment_cancelled' });
      // No re-read: nothing was charged, so there is nothing to re-check.
      expect(mockGetRequirement).toHaveBeenCalledTimes(1);

      // The poster can still back out entirely.
      await act(async () => {
        result.current.gate.onCancel();
      });
      expect(probe.resolved).toBe(false);
      expect(propsFor('accept_blocked_by_payment')).toMatchObject({ stage: 'pay', trigger: 'cancel' });
    });

    test('a declined payment leaves the sheet up and resolves nothing', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      act(() => result.current.gate.onPaymentStarted('card'));
      act(() => result.current.gate.onPaymentFailed('failed'));

      expect(result.current.gate.stage).toBe('pay');
      expect(probe.settled).toBe(false);
      expect(propsFor('accept_funding_failed')).toMatchObject({ reason: 'payment_failed' });
    });

    test('accept_funding_failed carries the same Stripe fields as payment_failed, and the sheet keeps them until the next try', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_TOPUP, { hunterName: 'Ada' });
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      const failure = {
        error_code: 'incorrect_zip',
        code: 'incorrect_zip',
        type: 'card_error',
        error_type: 'card_error',
        sdk_code: 'Failed',
        payment_method_type: 'apple_pay' as const,
        error_message: 'Your card could not be authorized using the postal code provided.',
      };
      act(() => result.current.gate.onPaymentStarted('applePay'));
      act(() => result.current.gate.onPaymentFailed('failed', failure));

      expect(propsFor('accept_funding_failed')).toMatchObject({
        reason: 'payment_failed',
        error_code: 'incorrect_zip',
        code: 'incorrect_zip',
        type: 'card_error',
        payment_method_type: 'apple_pay',
      });
      // Still pending: hunter selected, nothing resolved, reason on screen.
      expect(probe.settled).toBe(false);
      expect(result.current.gate.hunterName).toBe('Ada');
      expect(result.current.gate.paymentFailure).toEqual(failure);

      // The next attempt clears the explanation.
      act(() => result.current.gate.onPaymentStarted('paymentSheet'));
      expect(result.current.gate.paymentFailure).toBeNull();
    });

    test('a cancelled payment records no failure fields and shows no failure', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      act(() => result.current.gate.onPaymentStarted('paymentSheet'));
      act(() => result.current.gate.onPaymentFailed('cancelled'));

      const props = propsFor('accept_funding_failed');
      expect(props).toMatchObject({ reason: 'payment_cancelled' });
      expect(props.error_code).toBeUndefined();
      expect(result.current.gate.paymentFailure).toBeNull();
    });

    test('cancel resolves false and emits accept_blocked_by_payment from the pay sheet', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      await act(async () => {
        result.current.gate.onCancel();
      });

      expect(probe.resolved).toBe(false);
      expect(result.current.gate.active).toBe(false);
      expect(propsFor('accept_blocked_by_payment')).toMatchObject({ stage: 'pay', trigger: 'cancel' });
    });

    test('cancelling while a deposit is settling stops the poll and resolves false', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      // Never reflects the deposit, so the poll would keep going.
      mockGetRequirement.mockResolvedValue(NEEDS_TOPUP);
      act(() => {
        result.current.gate.onPaymentSucceeded(30);
      });
      await waitFor(() => expect(result.current.gate.stage).toBe('settling'));

      await act(async () => {
        result.current.gate.onCancel();
      });

      expect(probe.resolved).toBe(false);
      expect(result.current.gate.active).toBe(false);
      // Let the abandoned poll drain: it must not re-open the gate or resolve
      // the (already settled) promise a second time.
      await act(async () => {
        await new Promise(r => setTimeout(r, 20));
      });
      expect(result.current.gate.active).toBe(false);
      expect(result.current.gate.stage).toBe('idle');
    });

    test('onConfirm on a sheet whose balance is short does not resolve', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      act(() => result.current.gate.onConfirm());

      expect(result.current.gate.stage).toBe('pay');
      expect(probe.settled).toBe(false);
    });

    test('payment callbacks with no open gate are no-ops', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));

      act(() => {
        result.current.gate.onPaymentStarted('card');
        result.current.gate.onPaymentFailed('cancelled');
        result.current.gate.onPaymentSucceeded(30);
        result.current.gate.onConfirm();
        result.current.gate.onCancel();
      });

      expect(result.current.gate.active).toBe(false);
      expect(mockTrackEvent).not.toHaveBeenCalled();
      expect(mockGetRequirement).not.toHaveBeenCalled();
    });
  });

  describe('abandonment the poster never taps', () => {
    test('unmounting with the gate open emits accept_blocked_by_payment and resolves false', async () => {
      const { result, unmount } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      unmount();

      await waitFor(() => expect(probe.resolved).toBe(false));
      expect(propsFor('accept_blocked_by_payment')).toMatchObject({
        stage: 'pay',
        trigger: 'unmount',
      });
    });

    test('refuses to start a payment when no hire is waiting', () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      let started: boolean | void;
      act(() => {
        started = result.current.gate.onPaymentStarted('card');
      });
      expect(started).toBe(false);
      expect(result.current.gate.active).toBe(false);
    });

    test('unmounting with no gate open emits nothing', () => {
      const { unmount } = renderHook(() => useAcceptFunding(FAST));
      unmount();
      expect(eventNames()).not.toContain('accept_blocked_by_payment');
    });

    test('backgrounding with the gate open emits accept_blocked_by_payment but keeps the gate up', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const listener = mockAppStateListen.mock.calls.find(c => c[0] === 'change')?.[1];
      expect(typeof listener).toBe('function');

      const probe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      act(() => listener('background'));

      expect(propsFor('accept_blocked_by_payment')).toMatchObject({
        stage: 'pay',
        trigger: 'background',
      });
      // The poster may come back: nothing is resolved and the sheet is intact.
      expect(probe.settled).toBe(false);
      expect(result.current.gate.active).toBe(true);
    });

    test('backgrounding during Apple Pay / 3DS authentication is not an abandonment', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const listener = mockAppStateListen.mock.calls.find(c => c[0] === 'change')?.[1];

      openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      act(() => result.current.gate.onPaymentStarted('applePay'));
      act(() => listener('background'));
      // 'inactive' (the Apple Pay sheet itself) and 'active' never count.
      act(() => listener('inactive'));
      act(() => listener('active'));

      expect(eventNames()).not.toContain('accept_blocked_by_payment');
    });

    test('opening the add-a-card sheet is accept_funding_started, but not a charge in flight', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const listener = mockAppStateListen.mock.calls.find(c => c[0] === 'change')?.[1];

      const probe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      act(() => result.current.gate.onPaymentStarted('linkCard'));
      expect(propsFor('accept_funding_started')).toMatchObject({
        paymentRequired: true,
        paymentMethod: 'linkCard',
      });
      expect(probe.settled).toBe(false);

      // Linking a card reports no outcome, so leaving the app afterwards is
      // still an abandonment.
      act(() => listener('background'));
      expect(propsFor('accept_blocked_by_payment')).toMatchObject({ stage: 'pay', trigger: 'background' });
    });

    test('backgrounding with no gate open emits nothing', () => {
      renderHook(() => useAcceptFunding(FAST));
      const listener = mockAppStateListen.mock.calls.find(c => c[0] === 'change')?.[1];
      act(() => listener('background'));
      expect(eventNames()).not.toContain('accept_blocked_by_payment');
    });
  });

  describe('accept_blocked_by_payment', () => {
    test('fires once per gate: a background that never comes back is not re-counted on cancel', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const listener = mockAppStateListen.mock.calls.find(c => c[0] === 'change')?.[1];
      const probe = openGate(result, NEEDS_TOPUP);
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      act(() => listener('background'));
      act(() => listener('active'));
      act(() => listener('background'));
      await act(async () => {
        result.current.gate.onCancel();
      });

      expect(probe.resolved).toBe(false);
      expect(allPropsFor('accept_blocked_by_payment')).toEqual([
        expect.objectContaining({ trigger: 'background', stage: 'pay' }),
      ]);
    });

    test('a fresh gate for the same bounty can be blocked again', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      openGate(result, NEEDS_FUNDING);
      await waitFor(() => expect(result.current.gate.stage).toBe('confirm'));
      await act(async () => result.current.gate.onCancel());
      openGate(result, NEEDS_FUNDING);
      await waitFor(() => expect(result.current.gate.stage).toBe('confirm'));
      await act(async () => result.current.gate.onCancel());

      expect(allPropsFor('accept_blocked_by_payment')).toHaveLength(2);
    });

    test('carries the application, the attempts made and the last refusal, never an exact amount', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      openGate(result, NEEDS_TOPUP, { applicationId: 'r1', hunterId: 'h1' });
      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

      act(() => result.current.gate.onPaymentStarted('card'));
      act(() => result.current.gate.onPaymentFailed('failed', { error_code: 'card_declined' }));
      act(() => result.current.gate.onPaymentStarted('applePay'));
      act(() => result.current.gate.onPaymentFailed('cancelled'));
      await act(async () => result.current.gate.onCancel());

      const props = propsFor('accept_blocked_by_payment');
      expect(props).toMatchObject({
        bounty_id: 'b1',
        application_id: 'r1',
        hunter_id: 'h1',
        trigger: 'cancel',
        stage: 'pay',
        balanceCovers: false,
        paymentAttempts: 2,
        lastFailureCode: 'payment_cancelled',
        variant: 'deferred',
        fundingMode: 'at_accept',
      });
      // snake_case ids only (joins to application_*), and amounts stay bucketed.
      expect(props).not.toHaveProperty('bountyId');
      expect(props).not.toHaveProperty('amount');
      expect(props.amountBucket).toEqual(expect.any(String));
    });

    test('hiring through the gate emits nothing', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));
      const probe = openGate(result, NEEDS_FUNDING);
      await waitFor(() => expect(result.current.gate.stage).toBe('confirm'));
      act(() => result.current.gate.onConfirm());
      await waitFor(() => expect(probe.resolved).toBe(true));
      expect(eventNames()).not.toContain('accept_blocked_by_payment');
    });
  });

  describe('handleAcceptFailure', () => {
    test('insufficient funds reopens on the pay sheet for recovery in place', async () => {
      mockGetRequirement.mockResolvedValue(NEEDS_TOPUP);
      const { result } = renderHook(() => useAcceptFunding(FAST));

      act(() => {
        void result.current.handleAcceptFailure(
          new Error('insufficient_funds_for_escrow'),
          'b1',
          { variant: 'deferred' }
        );
      });

      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));
      expect(mockAlert).not.toHaveBeenCalled();
      expect(propsFor('accept_funding_failed')).toMatchObject({ reason: 'insufficient_funds' });
    });

    test('insufficient funds whose re-read says covered lands on confirm, not pay', async () => {
      // The balance moved between the rejection and the re-read (another
      // device topped up). The server, not the error, picks the sheet.
      mockGetRequirement.mockResolvedValue(NEEDS_FUNDING);
      const { result } = renderHook(() => useAcceptFunding(FAST));

      act(() => {
        void result.current.handleAcceptFailure(new Error('insufficient_funds_for_escrow'), 'b1');
      });

      await waitFor(() => expect(result.current.gate.stage).toBe('confirm'));
    });

    test('bounty_not_funded reopens at confirm, not the pay sheet', async () => {
      // Regression: this used to classify as 'insufficient_funds' and jump
      // straight to the "add funds" screen. A poster with $12 accepting a $3
      // bounty was told to top up. bounty_not_funded says nothing about the
      // balance, so it must re-check and let the server decide.
      mockGetRequirement.mockResolvedValue(NEEDS_FUNDING); // shortfall 0
      const { result } = renderHook(() => useAcceptFunding(FAST));

      act(() => {
        void result.current.handleAcceptFailure(new Error('bounty_not_funded'), 'b1', {
          variant: 'deferred',
        });
      });

      await waitFor(() => expect(result.current.gate.stage).toBe('confirm'));
      expect(mockAlert).not.toHaveBeenCalled();
      expect(propsFor('accept_funding_failed')).toMatchObject({ reason: 'not_funded' });
    });

    test('bounty_not_funded still opens the pay sheet when truly short', async () => {
      mockGetRequirement.mockResolvedValue(NEEDS_TOPUP);
      const { result } = renderHook(() => useAcceptFunding(FAST));

      act(() => {
        void result.current.handleAcceptFailure(new Error('bounty_not_funded'), 'b1');
      });

      await waitFor(() => expect(result.current.gate.stage).toBe('pay'));
    });

    test('other failures alert and resolve false without reopening the gate', async () => {
      const { result } = renderHook(() => useAcceptFunding(FAST));

      let retry: boolean | undefined;
      await act(async () => {
        retry = await result.current.handleAcceptFailure(new Error('bounty_not_open'), 'b1');
      });

      expect(retry).toBe(false);
      expect(result.current.gate.active).toBe(false);
      expect(mockAlert).toHaveBeenCalledTimes(1);
    });

    test('never reports a raw database message to analytics', async () => {
      mockGetRequirement.mockResolvedValue(NEEDS_TOPUP);
      const { result } = renderHook(() => useAcceptFunding(FAST));

      // Deliberately NOT awaited: an insufficient-funds failure reopens the
      // gate, so the returned promise stays pending until the poster pays or
      // cancels. Awaiting it here would hang the test, which is exactly the
      // behaviour the acceptance flow relies on.
      act(() => {
        void result.current.handleAcceptFailure(
          new Error('Insufficient funds: new balance would be -420.69 for user 3f2a...'),
          'b1'
        );
      });
      await waitFor(() => expect(propsFor('accept_funding_failed')).toBeDefined());

      const props = propsFor('accept_funding_failed');
      expect(props.reason).toBe('insufficient_funds');
      expect(JSON.stringify(props)).not.toContain('420.69');
      expect(JSON.stringify(props)).not.toContain('3f2a');
    });
  });

  test('analytics never carry an exact amount or balance', async () => {
    const { result } = renderHook(() => useAcceptFunding(FAST));
    openGate(result, NEEDS_TOPUP);
    await waitFor(() => expect(result.current.gate.stage).toBe('pay'));

    act(() => result.current.gate.onPaymentStarted('card'));
    act(() => result.current.gate.onPaymentFailed('failed'));
    await act(async () => {
      result.current.gate.onCancel();
    });

    const serialised = JSON.stringify(mockTrackEvent.mock.calls);
    // $50 required -> the '50_99' bucket, not the figure itself.
    expect(serialised).toContain('50_99');
    expect(serialised).not.toContain('"50"');
    expect(serialised).not.toContain('"30"');
    expect(serialised).not.toMatch(/"amountRequired"/);
    expect(serialised).not.toMatch(/"posterBalance"/);
    expect(serialised).not.toMatch(/"shortfall"/);
  });
});
