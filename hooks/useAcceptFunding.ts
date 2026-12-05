/**
 * The pay-at-accept gate: everything that has to happen between the poster
 * tapping "Select" on a hunter and the acceptance actually being attempted.
 *
 * Split out of useAcceptRequest on purpose. useAcceptRequest is a large
 * optimistic-UI orchestrator; the money decision needs to be readable and
 * testable on its own, and both screens that accept hunters
 * (app/tabs/postings-screen.tsx and the bounty thread) need the exact
 * same behaviour.
 *
 * THE SHAPE OF THE GATE
 * ---------------------
 * One sheet, two variants, decided by the server's `shortfall`:
 *
 *   shortfall <= 0  ->  'confirm'   "Confirm & hire"      (1 tap)
 *   shortfall  > 0  ->  'pay'       "Pay $X & hire"       (1 tap + payment auth)
 *
 * The 'pay' variant charges exactly the shortfall through the existing deposit
 * path (hooks/use-wallet-deposit) and, once the server confirms the balance,
 * resolves on its own so useAcceptRequest calls acceptRequest without the
 * poster tapping anything else. The old confirm -> insufficient -> top-up ->
 * re-check chain that this replaces lost posters at every hop; the funnel
 * showed 0/8 organic pay-at-accept hires and a poster who reached
 * balanceCovers=false and never came back.
 *
 * WHAT THIS DOES NOT DO
 * ---------------------
 * It does not fund anything. Reserving escrow happens server-side, inside the
 * same transaction as the acceptance (fn_accept_bounty_request ->
 * fn_reserve_escrow_for_acceptance). All this hook does is make sure the
 * poster has (a) seen the amount and agreed to it and (b) got enough balance
 * for that transaction to succeed — so the common case is a clean success
 * rather than a server-side rejection the poster has to interpret.
 *
 * That ordering matters: because the gate is advisory, a poster whose balance
 * changes between the gate and the acceptance simply gets the acceptance
 * rejected and lands back in the gate. There is no window in which the gate
 * passing implies money moved. The deposit the 'pay' variant makes is a
 * wallet top-up, not an escrow: a cancelled or failed one leaves the bounty
 * open with nothing charged, and a successful one that somehow still leaves
 * the balance short is simply re-prompted for the remainder.
 */

import {
  amountBucket,
  classifyAcceptFundingError,
  describeAcceptFundingFailure,
  getBountyFundingRequirement,
  type AcceptFundingFailureReason,
  type BountyFundingRequirement,
} from 'lib/services/bounty-funding-service';
import {
  loadUnresolvedDeposit,
  reconcileUnresolvedDeposit,
  saveUnresolvedDeposit,
  type UnresolvedDepositRecord,
} from 'lib/services/unresolved-deposit';
import { analyticsService } from 'lib/services/analytics-service';
import { failureEventProps, type FailureEventProps } from 'lib/utils/stripe-error';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState } from 'react-native';

export type AcceptFundingStage =
  /** Gate closed. */
  | 'idle'
  /** Reading the authoritative amount from the server. */
  | 'checking'
  /** Balance covers it — "Confirm & hire". */
  | 'confirm'
  /** Balance is short — "Pay $shortfall & hire" runs the deposit sheet. */
  | 'pay'
  /**
   * The deposit was captured; waiting for the server to reflect it. Lasts one
   * RPC in the common case, a short bounded poll if the webhook is slow.
   */
  | 'settling'
  /** Stripe's result is indeterminate; block another charge until reconciled. */
  | 'pending';

/** How the deposit sheet ended when it did not end in a captured payment. */
export type AcceptFundingPaymentOutcome =
  /** Poster dismissed Apple Pay / the card sheet. */
  | 'cancelled'
  /** Stripe or the network refused the charge. */
  | 'failed';

/**
 * The payment UI that opened. 'paymentSheet' = Stripe Payment Sheet (Apple Pay /
 * Google Pay / saved or new card). 'linkCard' is the add-a-card sheet the gate
 * opens when no card is on file; it moves no money.
 */
export type AcceptFundingPaymentMethod = 'card' | 'applePay' | 'paymentSheet' | 'linkCard';

export interface AcceptFundingContext {
  /** Shown in the confirmation copy. Falls back to "this hunter". */
  hunterName?: string;
  /** Shown beside the name. Absent -> initial-letter fallback. */
  hunterAvatar?: string | null;
  /** Tags the experiment arm onto every event this gate emits. */
  variant?: string;
  /**
   * The application being hired. Carried onto `accept_blocked_by_payment` so
   * it joins to `application_viewed` / `application_accepted` on
   * application_id without a lookup.
   */
  applicationId?: string;
  /** The hunter being hired, for the same join. */
  hunterId?: string;
  /**
   * Stripe checked their photo ID (deriveCoarseVerificationStatus). Drives
   * screen E's ID line; absent → no line, never a guessed "not verified".
   */
  hunterIdVerified?: boolean;
}

/**
 * How a hire attempt ended at the payment step without anyone being hired.
 * See `accept_blocked_by_payment` in lib/services/analytics-service.ts.
 */
export type AcceptBlockedTrigger =
  /** Poster closed the sheet ("Not now" / back). */
  | 'cancel'
  /** App went to the background with the sheet up and no payment in flight. */
  | 'background'
  /** The screen holding the sheet unmounted (tab switch, sign-out, reset). */
  | 'unmount'
  /** Stripe took a top-up but the server never reflected it; sheet closed. */
  | 'deposit_unconfirmed'
  /** A previous top-up was still unconfirmed, so the sheet refused to open. */
  | 'prior_deposit_unconfirmed'
  /** Poster left E.3 while the payment was still confirming. */
  | 'left_pending';

export interface AcceptFundingGate {
  /** True whenever the gate should be rendered over the current screen. */
  active: boolean;
  stage: AcceptFundingStage;
  /** Server-authoritative amounts. Null until the check resolves. */
  requirement: BountyFundingRequirement | null;
  hunterName: string;
  hunterAvatar: string | null;
  /** For screen E's ID line: their own name (no placeholder) and whether Stripe checked their ID. Null when not known. */
  idCheck: { name: string | null; verified: boolean } | null;
  /**
   * True when a deposit went through but the server still reports a
   * shortfall (a partial deposit, or a balance that moved underneath us). The
   * sheet is showing the remainder, not the original amount.
   */
  remainderAfterDeposit: boolean;
  /**
   * Why the last payment attempt failed, while the sheet is still up. The
   * sheet explains it in plain words; cleared when the next attempt starts.
   */
  paymentFailure: FailureEventProps | null;
  /** Balance covers it and the poster agreed. Resolves the gate `true`. */
  onConfirm: () => void;
  /**
   * A payment UI opened: the card charge, Apple Pay, or the add-a-card sheet
   * when no card is on file. Emits `accept_funding_started` each time.
   * Returns false when no hire is waiting on this sheet any more: the caller
   * must not charge, because nothing would follow the payment.
   */
  onPaymentStarted: (method: AcceptFundingPaymentMethod) => boolean | void;
  /**
   * The deposit was captured. Re-checks with the server — never with the
   * typed amount or the wallet context's optimistic balance — and resolves
   * `true` on its own once the balance covers the requirement.
   */
  onPaymentSucceeded: (amount: number, paymentIntentId?: string) => void;
  /**
   * Stripe may have captured the payment but could not confirm its result.
   * With its id, it is remembered on the device and the poster may leave.
   */
  onPaymentPending: (amount?: number, paymentIntentId?: string) => void;
  /** The pending payment is remembered, so leaving can't lead to a second charge. */
  canLeavePending: boolean;
  /** E.3 "Back to My Jobs": closes the gate, nobody is hired. */
  onLeavePending: () => void;
  /**
   * No money moved. The sheet stays up with the hunter still selected; the
   * bounty stays open. `failure` is the structured Stripe reason.
   */
  onPaymentFailed: (outcome: AcceptFundingPaymentOutcome, failure?: FailureEventProps) => void;
  /** Poster backed out entirely. Nothing is charged, nobody is assigned. */
  onCancel: () => void;
}

interface PendingGate {
  resolve: (proceed: boolean) => void;
  bountyId: string;
  context: AcceptFundingContext;
  /** `accept_blocked_by_payment` fires at most once per opened gate. */
  blockedTracked: boolean;
  /** Payment UIs opened from this gate (card, Apple Pay, add-a-card). */
  paymentAttempts: number;
  /** error_code of the last refused charge, if any. */
  lastFailureCode?: string;
}

interface UnresolvedDeposit {
  balanceBefore: number;
  paidAmount: number;
}

export interface UseAcceptFundingOptions {
  /**
   * How many times to re-read the requirement after a captured deposit before
   * giving up on the webhook and re-prompting. The deposit is normally
   * persisted synchronously (/wallet/deposit), so the first read usually
   * settles it; the poll only matters when that call failed and the Stripe
   * webhook is the thing that will land the money.
   */
  settlePollAttempts?: number;
  settlePollDelayMs?: number;
  /** How often E.3 asks the server about a payment that is still confirming. */
  pendingPollDelayMs?: number;
}

const DEFAULT_SETTLE_POLL_ATTEMPTS = 6;
const DEFAULT_SETTLE_POLL_DELAY_MS = 1500;
const DEFAULT_PENDING_POLL_DELAY_MS = 5000;

export interface UseAcceptFundingResult {
  gate: AcceptFundingGate;
  /**
   * Resolve `true` when the acceptance may be attempted, `false` when the
   * poster backed out.
   *
   * Resolves `true` immediately — with no UI at all — for any bounty that does
   * not require funding at acceptance: for-honor bounties, $0 bounties, and
   * every legacy 'at_post' bounty that was already escrowed when it was
   * posted. Existing posters therefore see no new friction whatsoever.
   */
  ensureFunded: (bountyId: string | number, context?: AcceptFundingContext) => Promise<boolean>;
  /**
   * Handle a failed acceptance. Returns `true` if the poster resolved the
   * problem and the acceptance should be retried once.
   */
  handleAcceptFailure: (
    error: unknown,
    bountyId: string | number,
    context?: AcceptFundingContext
  ) => Promise<boolean>;
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function useAcceptFunding(options: UseAcceptFundingOptions = {}): UseAcceptFundingResult {
  const settlePollAttempts = options.settlePollAttempts ?? DEFAULT_SETTLE_POLL_ATTEMPTS;
  const settlePollDelayMs = options.settlePollDelayMs ?? DEFAULT_SETTLE_POLL_DELAY_MS;
  const pendingPollDelayMs = options.pendingPollDelayMs ?? DEFAULT_PENDING_POLL_DELAY_MS;

  const [stage, setStage] = useState<AcceptFundingStage>('idle');
  const [requirement, setRequirement] = useState<BountyFundingRequirement | null>(null);
  const [hunterName, setHunterName] = useState('this hunter');
  const [hunterAvatar, setHunterAvatar] = useState<string | null>(null);
  const [idCheck, setIdCheck] = useState<AcceptFundingGate['idCheck']>(null);
  const [remainderAfterDeposit, setRemainderAfterDeposit] = useState(false);
  const [paymentFailure, setPaymentFailure] = useState<FailureEventProps | null>(null);
  const pendingRef = useRef<PendingGate | null>(null);
  const [pendingRecord, setPendingRecord] = useState<UnresolvedDepositRecord | null>(null);
  const unresolvedDepositRef = useRef<UnresolvedDeposit | null>(null);
  // Mirrors of state for the AppState listener and the unmount cleanup, which
  // are registered once and must not read a stale closure.
  const stageRef = useRef<AcceptFundingStage>('idle');
  const requirementRef = useRef<BountyFundingRequirement | null>(null);
  // True from "handed to Stripe / Apple Pay" until the sheet reports back.
  // Apple Pay and 3DS can send the app to the background mid-authentication;
  // that is not an abandonment and must not be counted as one.
  const paymentInFlightRef = useRef(false);

  stageRef.current = stage;
  requirementRef.current = requirement;

  /** Shared analytics properties. Never carries an exact amount or balance. */
  const eventProps = useCallback(
    (req: BountyFundingRequirement | null, context: AcceptFundingContext) => ({
      ...(req
        ? {
            bountyId: req.bountyId,
            amountBucket: amountBucket(req.amountRequired),
            fundingMode: req.fundingMode,
            firstBounty: req.fundingMode === 'at_accept',
          }
        : {}),
      variant: context.variant ?? 'unknown',
      source: 'accept_flow',
    }),
    []
  );

  /**
   * `accept_blocked_by_payment`: the poster tried to hire and the payment step
   * is where it stopped. Replaces `accept_funding_abandoned` (retired
   * 2026-11-05), which fired on every background AND again on the later
   * cancel/unmount, and was silent for the two unconfirmed-deposit exits.
   */
  const emitBlocked = useCallback(
    (args: {
      bountyId: string;
      context: AcceptFundingContext;
      req: BountyFundingRequirement | null;
      stage: AcceptFundingStage;
      trigger: AcceptBlockedTrigger;
      paymentAttempts: number;
      lastFailureCode?: string;
    }) => {
      const { bountyId: _camelBountyId, ...shared } = eventProps(args.req, args.context);
      analyticsService.trackEvent('accept_blocked_by_payment', {
        ...shared,
        bounty_id: args.req?.bountyId ?? args.bountyId,
        application_id: args.context.applicationId,
        hunter_id: args.context.hunterId,
        trigger: args.trigger,
        stage: args.stage,
        // Same cut as accept_funding_required: "hesitated at the price" (the
        // balance already covered it) vs. "had to go and find money".
        balanceCovers: args.req ? args.req.shortfall <= 0 : undefined,
        paymentAttempts: args.paymentAttempts,
        lastFailureCode: args.lastFailureCode,
      });
    },
    [eventProps]
  );

  const trackBlocked = useCallback(
    (pending: PendingGate, trigger: AcceptBlockedTrigger) => {
      if (pending.blockedTracked) return;
      pending.blockedTracked = true;
      emitBlocked({
        bountyId: pending.bountyId,
        context: pending.context,
        req: requirementRef.current,
        stage: stageRef.current,
        trigger,
        paymentAttempts: pending.paymentAttempts,
        lastFailureCode: pending.lastFailureCode,
      });
    },
    [emitBlocked]
  );

  const close = useCallback((proceed: boolean) => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    paymentInFlightRef.current = false;
    setStage('idle');
    setRequirement(null);
    setRemainderAfterDeposit(false);
    setPaymentFailure(null);
    setPendingRecord(null);
    pending?.resolve(proceed);
  }, []);

  const depositReflected = useCallback(
    (req: BountyFundingRequirement | null, deposit: UnresolvedDeposit) =>
      !!req &&
      (!req.requiresFunding ||
        req.shortfall <= 0 ||
        req.posterBalance >= deposit.balanceBefore + deposit.paidAmount - 0.01),
    []
  );

  // Abandonment that never goes through onCancel: the screen unmounting with
  // the gate open (tab switch, sign-out, navigation reset) and the app being
  // backgrounded. Both are exactly the "never returned" exits the funnel was
  // blind to.
  //
  // Unmount also RESOLVES the pending promise (false), so the awaiting
  // useAcceptRequest call settles instead of hanging forever and nothing
  // downstream is accepted for a gate nobody can see.
  //
  // Background does not close the gate: the poster may well come back, and
  // closing under an in-flight payment would be actively harmful.
  useEffect(() => {
    const subscription = AppState?.addEventListener?.('change', next => {
      if (next !== 'background') return;
      const pending = pendingRef.current;
      if (!pending) return;
      if (paymentInFlightRef.current || stageRef.current === 'settling') return;
      trackBlocked(pending, 'background');
    });

    return () => {
      subscription?.remove?.();
      const pending = pendingRef.current;
      if (!pending) return;
      pendingRef.current = null;
      paymentInFlightRef.current = false;
      trackBlocked(pending, 'unmount');
      pending.resolve(false);
      // Fast Refresh runs this cleanup but keeps state. Left open, the sheet
      // would still charge with no hire behind it.
      setStage('idle');
      setRequirement(null);
    };
  }, [trackBlocked]);

  const openGate = useCallback(
    async (
      bountyId: string | number,
      context: AcceptFundingContext,
      startStage: 'confirm' | 'pay'
    ): Promise<boolean> => {
      const id = String(bountyId);
      setStage('checking');
      setHunterName(context.hunterName?.trim() || 'this hunter');
      setHunterAvatar(context.hunterAvatar?.trim() || null);
      setIdCheck(
        typeof context.hunterIdVerified === 'boolean'
          ? { name: context.hunterName?.trim() || null, verified: context.hunterIdVerified }
          : null
      );
      setRemainderAfterDeposit(false);
      setPaymentFailure(null);

      const stopForUnresolvedDeposit = (latest: BountyFundingRequirement | null = null) => {
        // The poster asked to hire and the sheet would not open because an
        // earlier top-up is still unconfirmed: blocked at payment, no sheet.
        emitBlocked({
          bountyId: id,
          context,
          req: latest,
          stage: 'checking',
          trigger: 'prior_deposit_unconfirmed',
          paymentAttempts: 0,
        });
        setStage('idle');
        setRequirement(null);
        Alert.alert(
          'Your payment is still confirming',
          'Nothing more will be charged. Try hiring again in a minute while we confirm your previous payment.',
          [{ text: 'OK' }]
        );
        return false;
      };
      // A payment left confirming from an earlier visit (or app launch). Ask
      // what became of it before anything here can charge again.
      let chargeBlocked = false;
      const saved = await loadUnresolvedDeposit().catch(() => null);
      if (saved) {
        if ((await reconcileUnresolvedDeposit(saved)) === 'pending') chargeBlocked = true;
        else unresolvedDepositRef.current = null;
      }

      let req: BountyFundingRequirement | null;
      try {
        req = await getBountyFundingRequirement(id);
      } catch (error) {
        if (chargeBlocked || unresolvedDepositRef.current) return stopForUnresolvedDeposit();
        throw error;
      }
      const unresolvedDeposit = unresolvedDepositRef.current;
      if (unresolvedDeposit) {
        if (depositReflected(req, unresolvedDeposit)) {
          unresolvedDepositRef.current = null;
        } else {
          for (let attempt = 0; attempt < settlePollAttempts; attempt++) {
            await wait(settlePollDelayMs);
            try {
              req = await getBountyFundingRequirement(id);
            } catch {
              break;
            }
            if (depositReflected(req, unresolvedDeposit)) {
              unresolvedDepositRef.current = null;
              break;
            }
          }
          if (unresolvedDepositRef.current === unresolvedDeposit) {
            return stopForUnresolvedDeposit(req);
          }
        }
      }

      // Hiring from a balance that covers it needs no charge, so it may go on.
      // Anything else may not: "no funding required" is also what a failed
      // read answers, and the accept itself can charge a saved card.
      if (chargeBlocked && !(req?.fundingMode === 'at_accept' && req.requiresFunding && req.shortfall <= 0)) {
        return stopForUnresolvedDeposit(req);
      }

      // Nothing to charge: legacy bounty already escrowed at post time,
      // for-honor, or $0. Proceed with zero added friction.
      //
      // A missing answer is treated the same way. That is the safe direction:
      // it lets an already-funded bounty through (the common case by far) and,
      // for an unfunded one, the acceptance is refused server-side by
      // trg_bounties_enforce_funding_before_work and lands back here through
      // handleAcceptFailure. This gate is UX; it is never the thing standing
      // between a hunter and unpaid work.
      if (!req?.requiresFunding) {
        setStage('idle');
        setRequirement(null);
        return true;
      }

      setRequirement(req);

      analyticsService.trackEvent('accept_funding_required', {
        ...eventProps(req, context),
        // Whether the poster can pay right now without topping up. The single
        // most useful cut of this funnel: it separates "hesitated at the price"
        // from "had to go and find a card".
        balanceCovers: req.shortfall <= 0,
      });

      // The server decides which variant of the sheet the poster sees. A
      // caller asking for 'pay' after an insufficient_funds rejection still
      // gets 'confirm' if the re-read says the balance now covers it.
      setStage(req.shortfall > 0 ? 'pay' : 'confirm');

      return new Promise<boolean>(resolve => {
        pendingRef.current = { resolve, bountyId: id, context, blockedTracked: false, paymentAttempts: 0 };
      });
    },
    [depositReflected, emitBlocked, eventProps, settlePollAttempts, settlePollDelayMs]
  );

  const ensureFunded = useCallback(
    async (bountyId: string | number, context: AcceptFundingContext = {}) => {
      try {
        return await openGate(bountyId, context, 'confirm');
      } catch {
        // A failure to READ the requirement must not block acceptance of an
        // already-funded bounty. Let the attempt through; the DB trigger is the
        // real guard, and it will reject an unfunded one.
        setStage('idle');
        setRequirement(null);
        return true;
      }
    },
    [openGate]
  );

  const handleAcceptFailure = useCallback(
    async (error: unknown, bountyId: string | number, context: AcceptFundingContext = {}) => {
      const reason: AcceptFundingFailureReason = classifyAcceptFundingError(error);

      analyticsService.trackEvent('accept_funding_failed', {
        bountyId: String(bountyId),
        // A bucketed category, never the raw DB message — those interpolate
        // amounts and ids.
        reason,
        variant: context.variant ?? 'unknown',
        source: 'accept_flow',
      });

      // Recoverable in place: reopen the gate rather than re-navigating.
      //
      // Both funding reasons re-read the server, which picks the sheet
      // variant. Only 'insufficient_funds' is a statement about the balance;
      // 'not_funded' means the DB guard refused a transition for want of an
      // escrow row, which says nothing about what the poster can afford — so
      // a poster with plenty of money gets a retry, not a payment sheet.
      if (reason === 'insufficient_funds') {
        return openGate(bountyId, context, 'pay');
      }
      if (reason === 'not_funded') {
        return openGate(bountyId, context, 'confirm');
      }

      const { title, message } = describeAcceptFundingFailure(reason);
      Alert.alert(title, message, [{ text: 'OK' }]);
      return false;
    },
    [openGate]
  );

  const onConfirm = useCallback(() => {
    const pending = pendingRef.current;
    if (!pending || !requirement) {
      // Nothing is waiting on this sheet: close it rather than ignore the tap.
      setStage('idle');
      setRequirement(null);
      return;
    }

    analyticsService.trackEvent('accept_funding_started', {
      ...eventProps(requirement, pending.context),
      paymentRequired: false,
    });

    // Defensive: the sheet only offers "Confirm & hire" when the balance
    // covers it, but if the requirement changed underneath, fall back to the
    // pay variant rather than resolving a gate the server would reject.
    if (requirement.shortfall > 0) {
      setStage('pay');
      return;
    }
    close(true);
  }, [close, eventProps, requirement]);

  const onPaymentStarted = useCallback(
    (method: AcceptFundingPaymentMethod): boolean => {
      const pending = pendingRef.current;
      if (!pending) {
        setStage('idle');
        setRequirement(null);
        return false;
      }
      // Linking a card charges nothing and reports no outcome back, so it
      // must not hold the background-abandonment check off.
      if (method !== 'linkCard') paymentInFlightRef.current = true;
      pending.paymentAttempts += 1;
      setPaymentFailure(null);
      analyticsService.trackEvent('accept_funding_started', {
        ...eventProps(requirementRef.current, pending.context),
        paymentRequired: true,
        paymentMethod: method,
      });
      return true;
    },
    [eventProps]
  );

  const onPaymentFailed = useCallback(
    (outcome: AcceptFundingPaymentOutcome, failure?: FailureEventProps) => {
      const pending = pendingRef.current;
      paymentInFlightRef.current = false;
      if (!pending) return;
      pending.lastFailureCode = outcome === 'failed' ? failure?.error_code ?? 'payment_failed' : 'payment_cancelled';
      analyticsService.trackEvent('accept_funding_failed', {
        ...eventProps(requirementRef.current, pending.context),
        // Same decline_code / code / type / payment_method_type as the
        // payment_failed it follows, so the two can be read together.
        ...(outcome === 'failed' && failure ? failure : {}),
        reason: outcome === 'cancelled' ? 'payment_cancelled' : 'payment_failed',
      });
      // Stay on the sheet with the hunter still selected. Nothing was charged;
      // the poster can try another method or back out, and the bounty is
      // still open either way.
      setPaymentFailure(outcome === 'failed' ? (failure ?? null) : null);
      setStage('pay');
    },
    [eventProps]
  );

  const onPaymentSucceeded = useCallback(
    async (paidAmount: number, paymentIntentId?: string) => {
      const pending = pendingRef.current;
      paymentInFlightRef.current = false;
      if (!pending) return;

      setStage('settling');
      const before = requirementRef.current;

      // Re-read from the server rather than trusting the wallet context's
      // optimistic balance. /wallet/deposit normally persists the deposit
      // before the sheet reports success, so the first read settles it; when
      // that call failed the Stripe webhook is what lands the money, and we
      // give it a bounded wait before treating the balance as final.
      let req = await getBountyFundingRequirement(pending.bountyId);
      const unresolvedDeposit: UnresolvedDeposit = {
        balanceBefore: before?.posterBalance ?? 0,
        paidAmount,
      };

      for (let attempt = 0; attempt < settlePollAttempts && !depositReflected(req, unresolvedDeposit); attempt++) {
        await wait(settlePollDelayMs);
        // Cancelled or unmounted while we waited; the gate is no longer ours.
        if (pendingRef.current !== pending) return;
        req = await getBountyFundingRequirement(pending.bountyId);
      }
      if (pendingRef.current !== pending) return;

      if (!depositReflected(req, unresolvedDeposit)) {
        // Stripe took the money but neither /wallet/deposit nor the webhook
        // has landed it yet, so the server's shortfall has not moved. Going
        // back to 'pay' here showed "Payment received. $20.00 more is needed"
        // beside "Pay $20.00 & hire": a second tap was a second real charge.
        // Close and retain the attempt. Reopened gates reconcile the balance
        // before offering another top-up.
        analyticsService.trackEvent('accept_funding_failed', {
          ...eventProps(req, pending.context),
          reason: 'deposit_unconfirmed',
        });
        unresolvedDepositRef.current = unresolvedDeposit;
        // The ref dies with this screen; the saved record doesn't.
        if (paymentIntentId) {
          void saveUnresolvedDeposit({
            paymentIntentId,
            amount: paidAmount,
            bountyId: pending.bountyId,
            hunterName: pending.context.hunterName?.trim() || 'this hunter',
          });
        }
        trackBlocked(pending, 'deposit_unconfirmed');
        close(false);
        Alert.alert(
          'Your payment went through',
          `We're still confirming your $${paidAmount.toFixed(2)} payment. Nothing more will be charged. Try hiring ${
            pending.context.hunterName?.trim() || 'this hunter'
          } again in a minute.`,
          [{ text: 'OK' }]
        );
        return;
      }

      unresolvedDepositRef.current = null;
      setRequirement(req);

      if (!req.requiresFunding || req.shortfall <= 0) {
        // Covered. Resolve without another tap — useAcceptRequest takes it
        // from here and calls acceptRequest.
        close(true);
        return;
      }

      // Money arrived but not enough (or the balance moved underneath us).
      // Re-prompt for exactly the remainder. Recorded as a failure reason so
      // the funnel can see how often the single-sheet promise is broken.
      analyticsService.trackEvent('accept_funding_failed', {
        ...eventProps(req, pending.context),
        reason: 'partial_deposit',
      });
      setRemainderAfterDeposit(true);
      setStage('pay');
    },
    [close, depositReflected, eventProps, settlePollAttempts, settlePollDelayMs, trackBlocked]
  );

  const onPaymentPending = useCallback((amount?: number, paymentIntentId?: string) => {
    paymentInFlightRef.current = false;
    const pending = pendingRef.current;
    // Saved even if the gate has gone (the sheet can report back after the
    // screen unmounted): the charge may still have happened.
    const bountyId = pending?.bountyId ?? requirementRef.current?.bountyId;
    if (paymentIntentId && amount && bountyId) {
      const record = {
        paymentIntentId,
        amount,
        bountyId: String(bountyId),
        hunterName: pending?.context.hunterName?.trim() || 'this hunter',
      };
      void saveUnresolvedDeposit(record);
      setPendingRecord({ ...record, savedAt: new Date().toISOString() });
    }
    if (pending) setStage('pending');
  }, []);

  const onLeavePending = useCallback(() => {
    const pending = pendingRef.current;
    if (stageRef.current !== 'pending' || !pending || !pendingRecord) return;
    trackBlocked(pending, 'left_pending');
    close(false);
  }, [close, pendingRecord, trackBlocked]);

  // E.3 updates itself: a credited payment carries on with the hire the
  // poster already confirmed, a payment that didn't happen goes back to the
  // pay sheet. Leaving or unmounting stops it.
  useEffect(() => {
    if (stage !== 'pending' || !pendingRecord) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const verdict = await reconcileUnresolvedDeposit(pendingRecord);
      if (!active || stageRef.current !== 'pending') return;
      if (verdict === 'pending') {
        timer = setTimeout(() => void poll(), pendingPollDelayMs);
        return;
      }
      setPendingRecord(null);
      if (verdict === 'credited') void onPaymentSucceeded(pendingRecord.amount, pendingRecord.paymentIntentId);
      else
        onPaymentFailed(
          'failed',
          failureEventProps(undefined, { flow: 'accept_funding', fallbackCode: 'payment_not_completed' })
        );
    };
    timer = setTimeout(() => void poll(), pendingPollDelayMs);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [stage, pendingRecord, pendingPollDelayMs, onPaymentSucceeded, onPaymentFailed]);

  const onCancel = useCallback(() => {
    if (stageRef.current === 'pending') return;
    const pending = pendingRef.current;
    if (pending) trackBlocked(pending, 'cancel');
    close(false);
  }, [close, trackBlocked]);

  const gate: AcceptFundingGate = {
    // 'checking' is deliberately NOT active: it lasts one RPC, and flashing a
    // gate up for a bounty that turns out to need no funding at all would put
    // the experiment's UI in front of every existing poster.
    active: stage === 'confirm' || stage === 'pay' || stage === 'settling' || stage === 'pending',
    stage,
    requirement,
    hunterName,
    hunterAvatar,
    idCheck,
    remainderAfterDeposit,
    paymentFailure,
    onConfirm,
    onPaymentStarted,
    onPaymentSucceeded: (amount: number, paymentIntentId?: string) => {
      void onPaymentSucceeded(amount, paymentIntentId);
    },
    onPaymentPending,
    canLeavePending: stage === 'pending' && !!pendingRecord,
    onLeavePending,
    onPaymentFailed,
    onCancel,
  };

  return { gate, ensureFunded, handleAcceptFailure };
}

export default useAcceptFunding;
