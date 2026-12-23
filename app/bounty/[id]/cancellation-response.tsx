import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  Alert,
  Linking,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { ArrowLeft, AlertCircle, CheckCircle, XCircle, HelpCircle, Phone, Mail, Flag, RotateCcw } from 'components/ui/line-icons';
import {
  cancellationService,
  type AcceptCancellationOutcome,
  type ReopenRefusal,
} from 'lib/services/cancellation-service';
import { analyticsService } from 'lib/services/analytics-service';
import { failureEventProps } from 'lib/utils/stripe-error';
import { bountyPaymentsService } from 'lib/services/bounty-payments-service';
import { bountyService } from 'lib/services/bounty-service';
import { reportError } from 'lib/services/monitoring';
import { useAuthContext } from 'hooks/use-auth-context';
import { useSafeBack } from 'hooks/useSafeBack';
import { useSingleFlight } from 'hooks/useSingleFlight';
import { useWallet } from 'lib/wallet-context';
import { isPhase2Bounty, isStripeNativeBounty, isV3Bounty } from 'lib/utils/payment-architecture';
import { normalizeError, type AppError } from 'lib/utils/app-error';
import { presentError } from 'lib/utils/present-error';
import { cancellationReasonText } from 'lib/utils/shared-job-copy';
import type { BountyCancellation } from 'lib/types';
import type { Bounty } from 'lib/services/database.types';
import { SUPPORT_EMAIL, SUPPORT_RESPONSE_TIMES, EMAIL_SUBJECTS, createSupportTel } from 'lib/constants/support';
import { KeyboardAwareScrollView } from '../../../components/ui/keyboard-avoiding';
import { ErrorState } from '../../../components/ui/error-state';
import { withReplayMask } from '../../../components/replay-mask';
import { useAppThemeContext } from '../../../lib/themes/AppThemeContext';
import { withAlpha } from '../../../lib/utils';
import { showToast } from '../../../lib/toast';
import { BusyLabel } from '../../../components/ui/loading';
import { ScreenLoader } from '../../../components/ui/screen-loader';

const SCREEN = 'bounty/[id]/cancellation-response';

const REOPEN_REFUSAL_COPY: Record<ReopenRefusal, string> = {
  card_payment:
    "This bounty was paid by card, so it can't be reopened. Accept the cancellation to get your refund, then post it again.",
  dispute_open: "There's an open dispute on this bounty, so it can't be reopened right now.",
  refund_in_progress: "A refund for this bounty is already under way, so it can't be reopened.",
  work_submitted:
    "The hunter already submitted work on this bounty, so it can't be reopened. Accept the cancellation or open a dispute instead.",
  no_escrow: "The money for this bounty isn't held any more, so it can't be reopened. Refresh to see where it is.",
  unavailable: "Reopening isn't available yet. Accept the cancellation to get your refund instead.",
};

/** The refund may have gone through; the page must be re-read before anything else. */
function refundNotConfirmed(cause: unknown): AppError {
  return {
    ...normalizeError(cause, { operation: 'cancellation.accept.refund', workflow: 'payment', kind: 'payment' }),
    code: 'outcome_unknown',
    category: 'payment',
    severity: 'critical',
    recoverability: 'payment_critical',
    outcome: 'unknown',
    title: 'Not confirmed yet',
    message: "We couldn't confirm whether the refund went through. Refresh this page before trying again.",
    action: 'Refresh',
    retryable: false,
  };
}

function CancellationResponseScreen() {
  const { theme } = useAppThemeContext();
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const { session } = useAuthContext();
  const userId = session?.user?.id;
  const { refundEscrow } = useWallet();
  // The push about a request opens this screen with nothing under it, where a
  // bare router.back() does nothing. This route sends each person to their own
  // page for the job.
  const goBack = useSafeBack({ pathname: '/bounty/[id]', params: { id } });
  
  const [bounty, setBounty] = useState<Bounty | null>(null);
  const [cancellation, setCancellation] = useState<BountyCancellation | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<AppError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [responseMessage, setResponseMessage] = useState('');
  const [action, setAction] = useState<'accept' | 'reject' | 'reopen' | null>(null);
  // One answer at a time: accept and reject share the lock, so a double tap
  // (or both buttons) can't run the refund twice or answer twice.
  const respondFlight = useSingleFlight();
  
  useEffect(() => {
    loadData();
  }, [id]);
  
  const loadData = async () => {
    try {
      setLoading(true);
      setLoadError(null);
      const [bountyData, cancellationData] = await Promise.all([
        bountyService.getById(id),
        // Throws on a failed read, so it isn't shown as "not found".
        cancellationService.getCancellationByBountyId(id, { throwOnError: true }),
      ]);

      // bountyService.getById returns null for a failed read as well as for
      // a missing bounty. A request whose bounty didn't load is a failed load.
      if (cancellationData && !bountyData) {
        throw new Error('The bounty for this cancellation request did not load');
      }

      setBounty(bountyData);
      setCancellation(cancellationData);
    } catch (error) {
      const appError = normalizeError(error, { operation: 'cancellation.load', workflow: 'bounty', kind: 'read' });
      reportError(appError, { screen: SCREEN, recovery: 'retry_offered' });
      setLoadError(appError);
    } finally {
      setLoading(false);
    }
  };
  
  const showAcceptOutcome = (outcome: AcceptCancellationOutcome, refundPending: boolean) => {
    const refundText = refundPending ? 'Your refund is on its way to your card.' : 'Your refund was issued.';
    const where = { bounty_id: String(id), cancellation_id: cancellation ? String(cancellation.id) : null };

    if (outcome.accepted && outcome.bountyCancelled) {
      Alert.alert(
        'Success',
        refundPending
          ? 'Cancellation accepted. The bounty has been cancelled and your refund is on its way to your card.'
          : 'Cancellation accepted. The bounty has been cancelled.',
        [{ text: 'OK', onPress: goBack }]
      );
      return;
    }
    if (outcome.accepted) {
      // Accepted (and any refund issued), but the bounty itself didn't
      // change, so it must not be called cancelled.
      reportError(
        normalizeError(outcome.error ?? new Error('Bounty status not updated'), {
          operation: 'cancellation.accept.cancel_bounty',
          workflow: 'bounty',
          kind: 'write',
          metadata: where,
        }),
        { screen: SCREEN, recovery: 'none' }
      );
      Alert.alert(
        'Cancellation accepted',
        `${outcome.refund === 'issued' ? `${refundText} ` : ''}The job still shows as active and should update shortly. If it doesn't, contact support.`,
        [{ text: 'OK', onPress: goBack }]
      );
      return;
    }
    if (outcome.refund === 'issued') {
      // Money moved but the answer wasn't recorded. Never offer the accept
      // (and its refund) again; get it to support instead.
      reportError(
        {
          ...normalizeError(outcome.error ?? new Error('Cancellation not recorded'), {
            operation: 'cancellation.accept.record',
            workflow: 'payment',
            kind: 'write',
            metadata: where,
          }),
          severity: 'critical',
        },
        { screen: SCREEN, recovery: 'none' }
      );
      Alert.alert(
        'Refund issued',
        `${refundText} We couldn't record your answer to this request, so we've flagged it for our support team. You don't need to do anything else.`,
        [{ text: 'OK', onPress: () => void loadData() }]
      );
      return;
    }
    if (outcome.refund === 'unknown') {
      presentError(refundNotConfirmed(outcome.error), { onCheckStatus: () => void loadData(), screen: SCREEN });
      return;
    }
    if (outcome.notPending) {
      showToast({ tone: 'info', message: 'This request was already answered.' });
      void loadData();
      return;
    }
    // Nothing was recorded: the refund failed, or nothing was attempted.
    presentError(
      normalizeError(outcome.error ?? new Error('Cancellation not accepted'), {
        operation: 'cancellation.accept',
        workflow: 'payment',
        kind: outcome.refund === 'failed' ? 'payment' : 'write',
        userMessage: "We couldn't accept the cancellation. Please try again.",
      }),
      { onRetry: handleAccept, screen: SCREEN }
    );
  };

  const handleAccept = async () => {
    if (!userId || !cancellation) {
      Alert.alert("Couldn't accept cancellation", "Please try again.");
      return;
    }
    
    Alert.alert(
      'Accept Cancellation',
      'Are you sure you want to accept this cancellation request? The bounty will be cancelled and refunds will be processed.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Accept',
          onPress: () => respondFlight.run(async () => {
            // Stripe accepted the refund but it hasn't landed yet.
            let refundPending = false;
            try {
              setSubmitting(true);
              setAction('accept');
              
              const outcome = await cancellationService.acceptCancellationWithOutcome(
                cancellation.id,
                userId,
                responseMessage || undefined,
                async (bountyId: string, title: string, refundPercentage: number) => {
                  const useV2 = isPhase2Bounty(bounty);
                  const useV3 = isV3Bounty(bounty);
                  const useStripeNative = isStripeNativeBounty(bounty);
                  try {
                    await analyticsService.trackEvent('payment_architecture_routed', {
                      bountyId: String(bountyId),
                      version: useV3 ? 3 : useV2 ? 2 : 1,
                      context: 'cancel',
                    });
                  } catch {
                    /* analytics is best-effort */
                  }
                  try {
                    let result: boolean;
                    if (useStripeNative) {
                      // Stripe-native Phase 2 escrow only supports a full
                      // cancel/refund server-side; the v1-only partial
                      // refundPercentage isn't applicable here. refund_pending
                      // counts as done: Stripe has accepted the refund, the
                      // money is on its way back, and /cancel won't refund it
                      // twice. Calling it a failure left the request pending
                      // with the refund already issued.
                      const cancelResult = await bountyPaymentsService.cancelBountyPayment(String(bountyId), {
                        allowRefundPending: true,
                      });
                      refundPending = cancelResult.status === 'refund_pending';
                      result =
                        cancelResult.status === 'canceled' || cancelResult.status === 'refunded' || refundPending;
                    } else {
                      // refundEscrow returns false on failure instead of
                      // throwing, so escrow_refunded must be gated on the result.
                      result = await refundEscrow(bountyId, title, refundPercentage);
                    }
                    try {
                      const architecture = useV3 ? 'v3' : useV2 ? 'v2' : 'v1';
                      if (result) {
                        await analyticsService.trackEvent('escrow_refunded', {
                          bountyId: String(bountyId),
                          architecture,
                        });
                      } else {
                        await analyticsService.trackEvent('payment_failed', {
                          bountyId: String(bountyId),
                          architecture,
                          stage: 'cancel',
                          ...failureEventProps(undefined, {
                            flow: 'cancel_refund',
                            fallbackCode: 'refund_incomplete',
                          }),
                        });
                      }
                    } catch {
                      /* analytics is best-effort */
                    }
                    return result;
                  } catch (refundError) {
                    try {
                      await analyticsService.trackEvent('payment_failed', {
                        bountyId: String(bountyId),
                        architecture: useV3 ? 'v3' : useV2 ? 'v2' : 'v1',
                        stage: 'cancel',
                        ...failureEventProps(refundError, { flow: 'cancel_refund' }),
                      });
                    } catch {
                      /* analytics is best-effort */
                    }
                    throw refundError;
                  }
                }
              );

              showAcceptOutcome(outcome, refundPending);
            } catch (error) {
              console.error('Error accepting cancellation:', error);
              Alert.alert("Something went wrong", 'An unexpected error occurred');
            } finally {
              setSubmitting(false);
              setAction(null);
            }
          }),
        },
      ]
    );
  };
  
  const handleReject = async () => {
    if (!responseMessage.trim()) {
      Alert.alert("Something went wrong", 'Please provide a reason for rejection');
      return;
    }
    
    if (!userId || !cancellation) {
      Alert.alert("Couldn't reject cancellation", "Please try again.");
      return;
    }
    
    Alert.alert(
      'Reject Cancellation',
      'Are you sure you want to reject this cancellation request? The bounty will continue as normal.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Reject',
          style: 'destructive',
          onPress: () => respondFlight.run(async () => {
            try {
              setSubmitting(true);
              setAction('reject');
              
              const outcome = await cancellationService.rejectCancellationWithOutcome(
                cancellation.id,
                userId,
                responseMessage
              );

              if (outcome.rejected) {
                if (!outcome.bountyReverted) {
                  reportError(
                    normalizeError(outcome.error ?? new Error('Bounty status not reverted'), {
                      operation: 'cancellation.reject.revert_bounty',
                      workflow: 'bounty',
                      kind: 'write',
                      metadata: { bounty_id: String(id), cancellation_id: String(cancellation.id) },
                    }),
                    { screen: SCREEN, recovery: 'none' }
                  );
                }
                Alert.alert(
                  'Success',
                  outcome.bountyReverted
                    ? 'Cancellation rejected. The bounty will continue.'
                    : "Cancellation rejected. The job still shows the cancellation request and should update shortly. If it doesn't, contact support.",
                  [{ text: 'OK', onPress: goBack }]
                );
              } else if (outcome.notPending) {
                showToast({ tone: 'info', message: 'This request was already answered.' });
                void loadData();
              } else {
                // A dropped connection may have saved it: re-read, don't retry.
                presentError(
                  normalizeError(outcome.error ?? new Error('Cancellation not rejected'), {
                    operation: 'cancellation.reject',
                    workflow: 'bounty',
                    kind: 'write',
                    userMessage: "We couldn't reject the cancellation. Nothing was changed. Please try again.",
                    unknownOutcomeMessage: "We couldn't confirm your answer was saved. Refresh this page before trying again.",
                  }),
                  { onRetry: handleReject, onCheckStatus: () => void loadData(), screen: SCREEN }
                );
              }
            } catch (error) {
              console.error('Error rejecting cancellation:', error);
              Alert.alert("Something went wrong", 'An unexpected error occurred');
            } finally {
              setSubmitting(false);
              setAction(null);
            }
          }),
        },
      ]
    );
  };

  const handleReopen = async () => {
    if (!userId || !cancellation || !bounty) {
      Alert.alert("Couldn't reopen the bounty", 'Please try again.');
      return;
    }

    Alert.alert(
      'Reopen for other hunters?',
      `The hunter comes off the job and the bounty goes back to open. Your $${bounty.amount.toFixed(2)} stays held for whoever you choose next, so nothing is refunded. Earlier applicants won't come back automatically.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Reopen',
          onPress: () => respondFlight.run(async () => {
            try {
              setSubmitting(true);
              setAction('reopen');

              const outcome = await cancellationService.reopenAfterHunterCancellation(
                cancellation.id,
                responseMessage.trim() || undefined
              );

              if (outcome.reopened) {
                Alert.alert(
                  'Bounty reopened',
                  `It's open to other hunters again, and your $${bounty.amount.toFixed(2)} is still held for the next one.`,
                  [{ text: 'OK', onPress: goBack }]
                );
              } else if (outcome.notPending) {
                showToast({ tone: 'info', message: 'This request was already answered.' });
                void loadData();
              } else if (outcome.refusal) {
                Alert.alert("Couldn't reopen the bounty", REOPEN_REFUSAL_COPY[outcome.refusal], [
                  { text: 'OK', onPress: () => void loadData() },
                ]);
              } else {
                presentError(
                  normalizeError(outcome.error ?? new Error('Bounty not reopened'), {
                    operation: 'cancellation.reopen',
                    workflow: 'bounty',
                    kind: 'write',
                    userMessage: "We couldn't reopen the bounty. Nothing was changed. Please try again.",
                    unknownOutcomeMessage: "We couldn't confirm the bounty was reopened. Refresh this page before trying again.",
                  }),
                  { onRetry: handleReopen, onCheckStatus: () => void loadData(), screen: SCREEN }
                );
              }
            } catch (error) {
              console.error('Error reopening bounty:', error);
              Alert.alert('Something went wrong', 'An unexpected error occurred');
            } finally {
              setSubmitting(false);
              setAction(null);
            }
          }),
        },
      ]
    );
  };

  const handleContactSupport = () => {
    const subject = bounty ? EMAIL_SUBJECTS.cancellation(bounty.title) : EMAIL_SUBJECTS.general;
    Linking.openURL(`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}`);
  };

  const handleCallSupport = () => {
    Linking.openURL(createSupportTel());
  };

  const handleOpenDispute = () => {
    router.push(`/bounty/${id}/dispute`);
  };
  
  if (loading) {
    return (
      <ScreenLoader label="Loading the request…" />
    );
  }

  // A failed load is not "not found": say so and offer to try again.
  if (loadError) {
    return (
      <View className="flex-1 justify-center p-6" style={{ backgroundColor: theme.background }}>
        <ErrorState
          error={loadError}
          title="We couldn't load this cancellation request"
          onRetry={() => void loadData()}
          secondaryActionLabel="Go back"
          onSecondaryAction={goBack}
        />
      </View>
    );
  }

  if (!bounty || !cancellation) {
    return (
      <View className="flex-1 items-center justify-center p-6" style={{ backgroundColor: theme.background }}>
        <AlertCircle size={48} color={theme.errorText} />
        <Text className="text-lg font-semibold mt-4" style={{ color: theme.text }}>
          Cancellation request not found
        </Text>
        <Text className="text-center mt-2" style={{ color: theme.textSecondary }}>
          {"There's no cancellation request for this job. Please contact support if you believe this is an error."}
        </Text>
        <View className="mt-6 space-y-3 w-full max-w-xs">
          <TouchableOpacity accessibilityRole="button"
            onPress={handleContactSupport}
            className="bg-[#008E2A] px-6 py-3 rounded-lg flex-row items-center justify-center"
          >
            <Mail size={18} color="white" />
            <Text className="font-semibold ml-2" style={{ color: theme.onPrimary }}>Contact support</Text>
          </TouchableOpacity>
          <TouchableOpacity accessibilityRole="button"
            onPress={goBack}
            className="px-6 py-3 rounded-lg mt-3"
          >
            <Text className="font-medium text-center" style={{ color: theme.textSecondary }}>Go back</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  // Edge case: Cancellation already resolved
  if (cancellation.status !== 'pending') {
    const isAccepted = cancellation.status === 'accepted';
    const isRejected = cancellation.status === 'rejected';
    const isDisputed = cancellation.status === 'disputed';
    // Reopening records the answer as accepted with nothing refunded, and
    // leaves the bounty live rather than cancelled.
    const isReopened =
      isAccepted && cancellation.refundAmount != null && Number(cancellation.refundAmount) === 0 && bounty.status !== 'cancelled';
    
    return (
      <View className="flex-1 items-center justify-center p-6" style={{ backgroundColor: theme.background }}>
        {isAccepted && <CheckCircle size={48} color={theme.primaryLight} />}
        {isRejected && <XCircle size={48} color={theme.errorText} />}
        {isDisputed && <Flag size={48} color={theme.warningText} />}
        <Text className="text-lg font-semibold mt-4" style={{ color: theme.text }}>
          {isAccepted && 'Cancellation Accepted'}
          {isRejected && 'Cancellation Rejected'}
          {isDisputed && 'Under Dispute'}
        </Text>
        <Text className="text-center mt-2" style={{ color: theme.textSecondary }}>
          {isAccepted &&
            (isReopened
              ? 'This cancellation request was accepted and the bounty was reopened for other hunters.'
              : 'This cancellation request has already been accepted and the bounty has been cancelled.')}
          {isRejected && 'This cancellation request was rejected. If you disagree with this decision, you can open a dispute.'}
          {isDisputed && 'This cancellation is currently under dispute. Our support team will review and resolve it.'}
        </Text>
        <View className="mt-6 space-y-3 w-full max-w-xs">
          {isRejected && (
            <TouchableOpacity accessibilityRole="button"
              onPress={handleOpenDispute}
              className="px-6 py-3 rounded-lg flex-row items-center justify-center"
              style={{ backgroundColor: theme.warningTint }}
            >
              <Flag size={18} color={theme.warningText} />
              <Text className="font-semibold ml-2" style={{ color: theme.warningText }}>Open Dispute</Text>
            </TouchableOpacity>
          )}
          {isDisputed && (
            <TouchableOpacity accessibilityRole="button"
              onPress={handleContactSupport}
              className="bg-[#008E2A] px-6 py-3 rounded-lg flex-row items-center justify-center"
            >
              <Mail size={18} color="white" />
              <Text className="font-semibold ml-2" style={{ color: theme.onPrimary }}>Contact support</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity accessibilityRole="button"
            onPress={goBack}
            className="px-6 py-3 rounded-lg mt-3"
          >
            <Text className="font-medium text-center" style={{ color: theme.textSecondary }}>Go back</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }
  
  const refundAmount = cancellation.refundAmount ?? 
    (bounty.amount * (cancellation.refundPercentage ?? 100)) / 100;
  const acceptForeground = submitting ? theme.textSecondary : theme.onPrimary;
  // The server makes the final call (v1 wallet escrow still held, no dispute,
  // no submitted work); this only hides the button where it can never work.
  const canReopen =
    cancellation.requesterType === 'hunter' && !bounty.is_for_honor && !isStripeNativeBounty(bounty);
  
  return (
    <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1, backgroundColor: theme.background }}>
    <View className="flex-1" style={{ backgroundColor: theme.background }}>
      <KeyboardAwareScrollView className="flex-1">
        {/* Header */}
        <View className="px-4 py-6 pt-12" style={{ backgroundColor: theme.surface }}>
          <TouchableOpacity accessibilityRole="button" accessibilityLabel="Go back"
            onPress={goBack}
            className="mb-4"
          >
            <ArrowLeft size={24} color={theme.text} />
          </TouchableOpacity>
          <Text className="text-2xl font-bold" style={{ color: theme.text }}>
            Cancellation Request
          </Text>
          <Text className="mt-1" style={{ color: theme.textSecondary }}>
            {bounty.title}
          </Text>
        </View>
        
        {/* Content */}
        <View className="p-6">
          {/* Status Banner */}
          <View className="border rounded-lg p-4 mb-6" style={{ backgroundColor: theme.warningTint, borderColor: withAlpha(theme.warning, 0.4) }}>
            <View className="flex-row items-start">
              <AlertCircle size={20} color={theme.warningText} />
              <View className="flex-1 ml-3">
                <Text className="font-semibold mb-1" style={{ color: theme.warningText }}>
                  Action Required
                </Text>
                <Text className="text-sm" style={{ color: theme.warningText }}>
                  The {cancellation.requesterType} has requested to cancel this bounty. 
                  Please review the request and decide whether to accept or reject it.
                </Text>
              </View>
            </View>
          </View>
          
          {/* Cancellation Details */}
          <View className="rounded-lg p-4 mb-6" style={{ backgroundColor: theme.surface }}>
            <Text className="text-sm mb-1" style={{ color: theme.textSecondary }}>Requested By</Text>
            <Text className="text-base font-medium capitalize mb-3" style={{ color: theme.text }}>
              {cancellation.requesterType}
            </Text>
            
            <Text className="text-sm mb-1" style={{ color: theme.textSecondary }}>Reason</Text>
            <Text className="text-base mb-3" style={{ color: theme.text }}>
              {cancellationReasonText(cancellation.reason) ?? 'None given'}
            </Text>
            
            <Text className="text-sm mb-1" style={{ color: theme.textSecondary }}>Proposed Refund</Text>
            <Text className="text-2xl font-bold" style={{ color: theme.text }}>
              ${refundAmount.toFixed(2)}
            </Text>
            <Text className="text-sm mt-1" style={{ color: theme.textSecondary }}>
              ({cancellation.refundPercentage ?? 100}% of ${bounty.amount.toFixed(2)})
            </Text>
            {isPhase2Bounty(bounty) && (
              <Text className="text-sm mt-2" style={{ color: theme.textSecondary }}>
                Refunded automatically to the original payment method via Stripe-backed payment processing.
              </Text>
            )}
          </View>
          
          {/* Response Message */}
          <View className="mb-6">
            <Text className="text-base font-semibold mb-2" style={{ color: theme.text }}>
              Your Response {action === 'reject' && '*'}
            </Text>
            <Text className="text-sm mb-3" style={{ color: theme.textSecondary }}>
              {action === 'reject' 
                ? 'Please explain why you are rejecting this request (required).'
                : 'Optional: Add a message to the requester.'}
            </Text>
            <TextInput
              value={responseMessage}
              onChangeText={setResponseMessage}
              placeholder="Enter your message..."
              placeholderTextColor={theme.textSecondary}
              multiline
              numberOfLines={4}
              textAlignVertical="top"
              className="border rounded-lg p-3 text-base"
              style={{ color: theme.text, backgroundColor: theme.surface, borderColor: theme.border, minHeight: 100 }}
            />
          </View>
          
          {/* Action Buttons */}
          <View className="space-y-3">
            <TouchableOpacity accessibilityRole="button"
              onPress={handleAccept}
              disabled={submitting}
              className="flex-row items-center justify-center rounded-lg py-4"
              style={{ backgroundColor: submitting ? theme.surfaceSecondary : theme.primary }}
            >
              {submitting && action === 'accept' ? (
                <BusyLabel label="Accepting…" color={acceptForeground} textStyle={busyText} />
              ) : (
                <>
                  <CheckCircle size={20} color={acceptForeground} />
                  <Text className="text-center font-semibold text-base ml-2" style={{ color: acceptForeground }}>
                    Accept Cancellation
                  </Text>
                </>
              )}
            </TouchableOpacity>

            {canReopen && (
              <TouchableOpacity accessibilityRole="button"
                onPress={handleReopen}
                disabled={submitting}
                className="flex-row items-center justify-center rounded-lg py-4 border-2"
                style={{
                  backgroundColor: submitting ? theme.surfaceSecondary : theme.surface,
                  borderColor: submitting ? theme.border : theme.primary,
                }}
              >
                {submitting && action === 'reopen' ? (
                  <BusyLabel label="Reopening…" color={theme.primaryLight} textStyle={busyText} />
                ) : (
                  <>
                    <RotateCcw size={20} color={theme.primaryLight} />
                    <Text className="text-center font-semibold text-base ml-2" style={{ color: theme.primaryLight }}>
                      Reopen for other hunters
                    </Text>
                  </>
                )}
              </TouchableOpacity>
            )}
            
            <TouchableOpacity accessibilityRole="button"
              onPress={handleReject}
              disabled={submitting}
              className="flex-row items-center justify-center rounded-lg py-4 border-2"
              style={{
                backgroundColor: submitting ? theme.surfaceSecondary : theme.surface,
                borderColor: submitting ? theme.border : theme.error,
              }}
            >
              {submitting && action === 'reject' ? (
                <BusyLabel label="Rejecting…" color={theme.errorText} textStyle={busyText} />
              ) : (
                <>
                  <XCircle size={20} color={theme.errorText} />
                  <Text className="text-center font-semibold text-base ml-2" style={{ color: theme.errorText }}>
                    Reject Cancellation
                  </Text>
                </>
              )}
            </TouchableOpacity>
          </View>
          
          <TouchableOpacity accessibilityRole="button"
            onPress={goBack}
            disabled={submitting}
            className="mt-4 py-4"
          >
            <Text className="text-center font-medium" style={{ color: theme.textSecondary }}>
              Back to Bounty
            </Text>
          </TouchableOpacity>
          
          {/* Support & Dispute Section */}
          <View className="border rounded-lg p-4 mt-4" style={{ backgroundColor: theme.infoTint, borderColor: withAlpha(theme.info, 0.4) }}>
            <View className="flex-row items-start">
              <HelpCircle size={20} color={theme.infoText} />
              <View className="flex-1 ml-3">
                <Text className="font-semibold mb-1" style={{ color: theme.infoText }}>
                  Need Help Deciding?
                </Text>
                <Text className="text-sm mb-3" style={{ color: theme.infoText }}>
                  If you
                  {"'"}
                  re unsure about your decision or feel the refund amount is unfair, contact our support team for guidance. Response time: {SUPPORT_RESPONSE_TIMES.email}.
                </Text>
                <View className="flex-row flex-wrap gap-2">
                  <TouchableOpacity accessibilityRole="button"
                    onPress={handleContactSupport}
                    className="flex-row items-center bg-[#008E2A] px-3 py-2 rounded-lg"
                  >
                    <Mail size={14} color="white" />
                    <Text className="text-sm font-medium ml-1" style={{ color: theme.onPrimary }}>Email support</Text>
                  </TouchableOpacity>
                  <TouchableOpacity accessibilityRole="button"
                    onPress={handleCallSupport}
                    className="flex-row items-center bg-[#008E2A] px-3 py-2 rounded-lg"
                  >
                    <Phone size={14} color="white" />
                    <Text className="text-sm font-medium ml-1" style={{ color: theme.onPrimary }}>Call</Text>
                  </TouchableOpacity>
                </View>
              </View>
            </View>
          </View>
        </View>
      </KeyboardAwareScrollView>
    </View>
    </SafeAreaView>
  );
}

export default withReplayMask(CancellationResponseScreen);

/** The buttons' own text size (text-base, font-semibold). */
const busyText = { fontSize: 16, fontWeight: '600' } as const;
