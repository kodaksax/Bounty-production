// app/postings/[bountyId]/payout.tsx - Payout Screen
import { MaterialIcons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { FEED_FALLBACK, useSafeBack } from '../../../hooks/useSafeBack';
import { useEffect, useState } from 'react';
import {
    Alert,
    ScrollView,
    StyleSheet,
    Switch,
    Text,
    TouchableOpacity,
    View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ConfettiAnimation, SuccessAnimation } from '../../../components/ui/success-animation';
import { TrustSafetyNotice } from '../../../components/ui/trust-safety-notice';
import { trustSafetyStrings } from '../../../lib/strings/trust-safety';
import { analyticsService } from '../../../lib/services/analytics-service';
import { failureEventProps } from '../../../lib/utils/stripe-error';
import {
    BountyPaymentError,
    bountyPaymentsService,
} from '../../../lib/services/bounty-payments-service';
import { getHoursSinceClaimed } from '../../../lib/services/bounty-request-service';
import {
  RELEASE_HELD_TITLE,
  ReleaseUnderReviewError,
  isReleaseHeldCode,
  isReleaseUnderReview,
} from '../../../lib/services/release-review';
import { bountyService } from '../../../lib/services/bounty-service';
import { normalizeReadError } from '../../../lib/utils/read-error';
import { describeBountyUpdateError } from '../../../lib/services/bounty-update-error';
import type { Bounty } from '../../../lib/services/database.types';
import { getCurrentUserId } from '../../../lib/utils/data-utils';
import { isTransportFailure } from '../../../lib/utils/app-error';
import { getUserFriendlyError } from '../../../lib/utils/error-messages';
import { isBountyPoster } from '../../../lib/utils/poster-bounty-dashboard';
import {
  bountyHoldsUnreleasedEscrow,
  isPhase2Bounty,
  isStripeNativeBounty,
  isV3Bounty,
} from '../../../lib/utils/payment-architecture';
import { useWallet } from '../../../lib/wallet-context';
import { useAppThemeContext } from '../../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../../lib/themes/types';
import { withAlpha } from '../../../lib/utils';
import { useMemo } from 'react';
import { useSingleFlightCallback } from 'hooks/useSingleFlight';
import { BusyLabel } from '../../../components/ui/loading';
import { ScreenLoader } from '../../../components/ui/screen-loader';

/** A release whose result we couldn't read: it may have gone through. */
const PAYOUT_NOT_CONFIRMED =
  "We couldn't confirm the payout went through. Check your wallet before trying again.";

export default function PayoutScreen() {
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const { bountyId } = useLocalSearchParams<{ bountyId?: string }>();
  const router = useRouter();
  // Fall back to the poster dashboard when there is no history to pop.
  const goBack = useSafeBack(
    bountyId ? { pathname: '/postings/[bountyId]', params: { bountyId } } : FEED_FALLBACK
  );
  const insets = useSafeAreaInsets();
  const currentUserId = getCurrentUserId();
  const { releaseFunds, logTransaction, balance } = useWallet();

  // guard against undefined wallet values to avoid runtime crashes
  const displayBalance = typeof balance === 'number' && Number.isFinite(balance) ? balance : 0;

  const [bounty, setBounty] = useState<Bounty | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Which action is running. One shared flag used to spin every button at once,
  // so pressing Delete also read as the payment being released.
  const [busyAction, setBusyAction] = useState<'release' | 'complete' | 'archive' | 'delete' | null>(null);
  const isProcessing = busyAction !== null;
  const [confirmRelease, setConfirmRelease] = useState(false);
  const [showSuccessAnimation, setShowSuccessAnimation] = useState(false);
  const [showConfetti, setShowConfetti] = useState(false);

  useEffect(() => {
    loadBounty();
  }, [bountyId]);

  const loadBounty = async () => {
    try {
      setIsLoading(true);
      setError(null);
      const id = Array.isArray(bountyId) ? bountyId[0] : bountyId;
      if (!id) {
        throw new Error('Invalid bounty id');
      }
      // throwOnError: a failed read lands in the catch below as "couldn't
      // load"; only a confirmed missing row says the bounty isn't there.
      const data = await bountyService.getById(id, { throwOnError: true });

      if (!data) {
        setError("This bounty isn't available any more.");
        return;
      }

      // Ownership via the shared helper: this compared `user_id` alone, so a
      // bounty carrying a distinct `poster_id` locked its real poster out of
      // their own payout screen. Non-posters are routed to the surface that is
      // theirs rather than alerted and bounced backwards.
      if (!isBountyPoster(data, currentUserId)) {
        router.replace({ pathname: '/bounty/[id]', params: { id } });
        return;
      }

      setBounty(data);
    } catch (err) {
      console.error('Error loading bounty:', err);
      setError(normalizeReadError(err, { operation: 'bounty.load', workflow: 'bounty' }).message);
    } finally {
      setIsLoading(false);
    }
  };

  // Single-flight: `isProcessing` disables the button a render late, so a fast
  // double tap could send a second release (useSingleFlightCallback).
  const handleReleasePayout = useSingleFlightCallback(async () => {
    if (!bounty || bounty.is_for_honor) {
      Alert.alert("Something went wrong", 'Cannot release payout for honor bounties.');
      return;
    }

    if (!confirmRelease) {
      Alert.alert('Confirmation Required', 'Please confirm payout release by toggling the switch.');
      return;
    }

    // Set once money has moved. From then on a failure is bookkeeping only and
    // must not read as "payout not finalized".
    let paymentReleased = false;
    // Done: the button stays busy until this screen leaves. Clearing it at once
    // put a live "Release payment" under the success animation for two seconds.
    let finished = false;
    try {
      setBusyAction('release');

      const useV2 = isPhase2Bounty(bounty);
      const useV3 = isV3Bounty(bounty);
      const useStripeNative = isStripeNativeBounty(bounty);
      try {
        await analyticsService.trackEvent('payment_architecture_routed', {
          bountyId: String(bounty.id),
          version: useV3 ? 3 : useV2 ? 2 : 1,
          context: 'release',
        });
      } catch {
        /* analytics is best-effort */
      }

      if (useStripeNative) {
        // Stripe-native Phase 2 escrow: transfer captured funds to the
        // hunter's Connect account via the bounty-payments edge function.
        try {
          const releaseResult = await bountyPaymentsService.releaseBountyPayment(
            String(bounty.id),
            bounty.accepted_by || undefined
          );
          if (!releaseResult.released || releaseResult.status !== 'released') {
            throw new Error(
              'Transfer requested. Waiting for Stripe to confirm settlement before completing this bounty.'
            );
          }
          paymentReleased = true;
          try {
            await analyticsService.trackEvent('escrow_released', {
              bountyId: String(bounty.id),
              architecture: useV3 ? 'v3' : 'v2',
              amount: bounty.amount,
              bounty_id: String(bounty.id),
              hunter_person_id: bounty.accepted_by || undefined,
              poster_person_id: currentUserId || undefined,
              via: 'payout_release',
            });
          } catch {
            /* analytics is best-effort */
          }
        } catch (releaseErr) {
          // Held for review is not a failed payment.
          if (releaseErr instanceof BountyPaymentError && isReleaseHeldCode(releaseErr.code)) {
            throw new ReleaseUnderReviewError(releaseErr.message);
          }
          try {
            await analyticsService.trackEvent('payment_failed', {
              bountyId: String(bounty.id),
              architecture: useV3 ? 'v3' : 'v2',
              stage: 'release',
              ...failureEventProps(releaseErr, { flow: 'payout' }),
            });
          } catch {
            /* analytics is best-effort */
          }
          // No answer from the server: the transfer may have been made. Say
          // so rather than "failed". Otherwise a plain reason, never raw text.
          const message =
            isTransportFailure(releaseErr) ||
            (releaseErr instanceof BountyPaymentError && releaseErr.code === 'network_error')
              ? PAYOUT_NOT_CONFIRMED
              : getUserFriendlyError(releaseErr).message;
          throw new Error(message);
        }
      } else {
        // Release escrowed funds (this updates escrow transaction and logs release).
        // Bounty ids are UUID strings: Number() made this NaN, so it always failed.
        const released = await releaseFunds(
          String(bounty.id),
          bounty.accepted_by || 'hunter', // In production, get actual hunter ID
          bounty.title
        );

        // releaseFunds answers false for a refusal and for a lost response
        // alike, so this can't say the payout failed.
        if (!released) {
          throw new Error(PAYOUT_NOT_CONFIRMED);
        }
        paymentReleased = true;
        try {
          await analyticsService.trackEvent('escrow_released', {
            bountyId: String(bounty.id),
            architecture: 'v1',
            amount: bounty.amount,
            bounty_id: String(bounty.id),
            hunter_person_id: bounty.accepted_by || undefined,
            poster_person_id: currentUserId || undefined,
            via: 'payout_release',
          });
        } catch {
          /* analytics is best-effort */
        }
      }

      // Update bounty status to completed
      const updated = await bountyService.update(bounty?.id, {
        status: 'completed',
        completed_at: new Date().toISOString(),
      });

      if (!updated) {
        throw new Error('Failed to update bounty status');
      }

      // Funnel: bounty marked complete via payout release. Tracked here (not in
      // bounty-service) because completion is fundamentally a user action.
      try {
        await analyticsService.trackEvent('bounty_completed', {
          bountyId: String(bounty.id),
          // Same key completion_submitted/escrow_released use, so the three
          // join on one property. bountyId stays for existing insights.
          bounty_id: String(bounty.id),
          via: 'payout_release',
          isForHonor: false,
          amount: bounty.amount,
          is_onboarding_demo: false,
          hours_from_claim_to_completion: await getHoursSinceClaimed(bounty.id),
        });
      } catch {
        /* analytics is best-effort */
      }

      // Show success animation with confetti
      finished = true;
      setShowSuccessAnimation(true);
      setShowConfetti(true);

      // After animations, show alert and navigate
      setTimeout(() => {
        setShowSuccessAnimation(false);
        setShowConfetti(false);
        Alert.alert(
          'Success',
          `Payout release for $${bounty.amount.toFixed(2)} has been recorded in Bounty. Check Wallet for payment status; availability depends on processing and any dispute review. The bounty is now completed and will be archived.`,
          [
            {
              text: 'OK',
              onPress: () => {
                // Navigate back to postings screen
                router.replace('/tabs/bounty-app');
              },
            },
          ]
        );
      }, 2000);
    } catch (err) {
      console.error('Error releasing payout:', err);
      if (paymentReleased) {
        // The money already moved; only marking the bounty complete failed.
        Alert.alert(
          'Payment sent',
          "The payout went through, but we couldn't mark this bounty complete yet. We've refreshed it. Check back shortly."
        );
        void loadBounty();
        return;
      }
      if (isReleaseUnderReview(err)) {
        Alert.alert(RELEASE_HELD_TITLE, err.message);
        return;
      }
      Alert.alert(
        'Payout Not Finalized',
        err instanceof Error ? err.message : 'Failed to release payout. Please try again.'
      );
    } finally {
      if (!finished) setBusyAction(null);
    }
  });

  const handleMarkComplete = async () => {
    if (!bounty) return;
    if (bounty.is_for_honor !== true) {
      Alert.alert('Use Payout Release', trustSafetyStrings.paidCompletion);
      return;
    }

    Alert.alert(
      'Mark as Complete',
      'This will mark the bounty as complete and archive it for all parties.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Confirm',
          style: 'destructive',
          onPress: async () => {
            let finished = false;
            try {
              setBusyAction('complete');

              const updated = await bountyService.update(bountyId, {
                status: 'completed',
                completed_at: new Date().toISOString(),
              });

              if (!updated) {
                throw new Error('Failed to update bounty status');
              }

              // Funnel: bounty marked complete (without escrow release).
              try {
                await analyticsService.trackEvent('bounty_completed', {
                  bountyId: String(bounty.id),
                  bounty_id: String(bounty.id),
                  via: 'mark_complete',
                  isForHonor: !!bounty.is_for_honor,
                  amount: bounty.is_for_honor ? 0 : bounty.amount,
                  is_onboarding_demo: false,
                  hours_from_claim_to_completion: await getHoursSinceClaimed(bounty.id),
                });
              } catch {
                /* analytics is best-effort */
              }

              // Record the non-monetary completion for honor bounties.
              if (bounty.is_for_honor) {
                if (typeof logTransaction === 'function') {
                  await logTransaction({
                    type: 'bounty_completed',
                    amount: 0,
                    details: {
                      title: bounty.title,
                      status: 'completed_for_honor',
                      bounty_id: bounty.id,
                    },
                  });
                } else {
                  console.warn('logTransaction not available from wallet context');
                }
              }

              // Show success animation
              finished = true;
              setShowSuccessAnimation(true);

              // After animation, show alert and navigate
              setTimeout(() => {
                setShowSuccessAnimation(false);
                Alert.alert('Success', 'Bounty marked as complete and archived.', [
                  {
                    text: 'OK',
                    onPress: () => {
                      router.replace('/tabs/bounty-app');
                    },
                  },
                ]);
              }, 1500);
            } catch (err) {
              console.error('Error marking as complete:', err);
              Alert.alert("Something went wrong", describeBountyUpdateError(err));
            } finally {
              if (!finished) setBusyAction(null);
            }
          },
        },
      ]
    );
  };

  const handleDeleteBounty = async () => {
    if (!bounty) return;

    // Do not delete a bounty that still holds escrowed funds — this path does
    // not refund, so deleting would strand the money. Route to cancellation.
    if (bountyHoldsUnreleasedEscrow(bounty)) {
      Alert.alert(
        'Cannot Delete',
        `This bounty still holds escrowed funds. Request cancellation before deleting it. ${trustSafetyStrings.escrowLimits}`,
        [{ text: 'OK' }]
      );
      return;
    }

    Alert.alert(
      'Delete Bounty',
      'Permanently delete this bounty from your postings? It will only be visible in your history. This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            try {
              setBusyAction('delete');

              // Update bounty status to deleted
              const updated = await bountyService.update(bounty.id, {
                status: 'deleted',
              });

              if (!updated) {
                throw new Error('Failed to delete bounty');
              }

              Alert.alert(
                'Deleted',
                'Bounty has been removed from your postings. You can still view it in your history.',
                [
                  {
                    text: 'OK',
                    onPress: () => {
                      router.replace('/tabs/bounty-app');
                    },
                  },
                ]
              );
            } catch (err) {
              console.error('Error deleting bounty:', err);
              Alert.alert("Something went wrong", describeBountyUpdateError(err));
            } finally {
              setBusyAction(null);
            }
          },
        },
      ]
    );
  };

  const handleArchiveBounty = async () => {
    if (!bounty) return;

    Alert.alert(
      'Archive Bounty',
      'Archive this bounty so it is hidden from active listings but retained in history?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Archive',
          style: 'default',
          onPress: async () => {
            try {
              setBusyAction('archive');

              const updated = await bountyService.update(bounty.id, {
                status: 'archived',
              });

              if (!updated) {
                throw new Error('Failed to archive bounty');
              }

              Alert.alert('Archived', 'Bounty archived successfully.', [
                {
                  text: 'OK',
                  onPress: () => {
                    router.replace('/tabs/bounty-app');
                  },
                },
              ]);
            } catch (err) {
              console.error('Error archiving bounty:', err);
              Alert.alert("Something went wrong", describeBountyUpdateError(err));
            } finally {
              setBusyAction(null);
            }
          },
        },
      ]
    );
  };

  if (isLoading) {
    return (
      <ScreenLoader label="Loading your job…" />
    );
  }

  if (error || !bounty) {
    return (
      <View style={styles.errorContainer}>
        <MaterialIcons name="error-outline" size={48} color={theme.errorText} />
        <Text style={styles.errorText}>{error || 'Bounty not found'}</Text>
        <TouchableOpacity accessibilityRole="button" style={styles.retryButton} onPress={loadBounty}>
          <Text style={styles.retryButtonText}>Try again</Text>
        </TouchableOpacity>
        <TouchableOpacity accessibilityRole="button" style={styles.backButton} onPress={goBack}>
          <Text style={styles.backButtonText}>Go back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {/* Header — meets the top of the display, so its tint runs under the
          status bar. */}
      <View style={[styles.header, { paddingTop: insets.top + 12 }]}>
        <TouchableOpacity accessibilityLabel="Go back" accessibilityRole="button" style={styles.backIcon} onPress={goBack}>
          <MaterialIcons name="arrow-back" size={24} color={theme.text} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Release payment</Text>
      </View>

      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 80 }]}
        showsVerticalScrollIndicator={false}
      >
        {/* Bounty Summary */}
        <View style={styles.summaryCard}>
          <Text style={styles.summaryTitle}>Summary</Text>
          <Text style={styles.bountyTitle} numberOfLines={2}>
            {bounty.title}
          </Text>
          <View style={styles.summaryRow}>
            <Text style={styles.summaryLabel}>Status:</Text>
            <Text style={styles.summaryValue}>
              {bounty.status === 'completed' ? 'Completed' : 'In Progress'}
            </Text>
          </View>
        </View>

        {/* Payout Amount Card */}
        <View style={styles.payoutCard}>
          <View style={styles.payoutHeader}>
            <MaterialIcons name="account-balance-wallet" size={32} color={theme.primaryLight} />
            <Text style={styles.payoutTitle}>Amount to release</Text>
          </View>

          {bounty.is_for_honor ? (
            <View style={styles.honorContainer}>
              <MaterialIcons name="favorite" size={48} color={theme.primaryLight} />
              <Text style={styles.honorLabel}>For Honor</Text>
              <Text style={styles.honorSubtext}>
                This bounty was created for honor, no payout amount.
              </Text>
            </View>
          ) : (
            <>
              <Text style={styles.payoutAmount}>${bounty.amount.toFixed(2)}</Text>
              {isPhase2Bounty(bounty) ? (
                <View style={styles.balanceInfo}>
                  <MaterialIcons name="verified-user" size={16} color={theme.primaryLight} />
                  <Text style={styles.balanceLabel}>
                    Stripe escrow — release and payout timing may vary
                  </Text>
                </View>
              ) : (
                <View style={styles.balanceInfo}>
                  <Text style={styles.balanceLabel}>Wallet balance:</Text>
                  <Text style={styles.balanceAmount}>${balance.toFixed(2)}</Text>
                </View>
              )}
            </>
          )}
        </View>

        {/* Confirmation Section (Only for paid bounties) */}
        {!bounty.is_for_honor && bounty.status !== 'completed' && (
          <View style={styles.confirmationCard}>
            <TrustSafetyNotice message={trustSafetyStrings.paymentProtection} />
            <Text style={styles.confirmationTitle}>Confirm payment release</Text>
            <Text style={styles.confirmationSubtext}>
              {trustSafetyStrings.paidCompletion} Confirm that the work is complete to request release.
              Processing, fraud checks, or dispute review may delay payment.
            </Text>
            <View style={styles.switchContainer}>
              <Text style={styles.switchLabel}>I confirm I want to release this payment</Text>
              <Switch
                value={confirmRelease}
                onValueChange={setConfirmRelease}
                trackColor={{ false: '#61656B', true: '#008E2A' }}
                thumbColor={confirmRelease ? '#fff' : '#f4f4f5'}
              />
            </View>
          </View>
        )}

        {/* Already Completed Notice */}
        {bounty.status === 'completed' && (
          <>
            <View style={styles.completedCard}>
              <MaterialIcons name="check-circle" size={48} color={theme.primaryLight} />
              <Text style={styles.completedTitle}>Bounty completed</Text>
              <Text style={styles.completedSubtext}>
                This bounty has already been completed and archived.
              </Text>
            </View>

            {/* Completed actions: allow archive or delete after completion */}
            {bounty.status === 'completed' && (
              <View style={styles.actionButtons}>
                <TouchableOpacity accessibilityRole="button"
                  accessibilityState={{ disabled: isProcessing, busy: busyAction === 'archive' }}
                  style={[styles.completeButton, isProcessing && styles.buttonDisabled]}
                  onPress={handleArchiveBounty}
                  disabled={isProcessing}
                >
                  {busyAction === 'archive' ? (
                    <BusyLabel label="Archiving…" color={theme.onPrimary} textStyle={styles.completeButtonText} />
                  ) : (
                    <>
                      <MaterialIcons name="archive" size={20} color={theme.onPrimary} />
                      <Text style={styles.completeButtonText}>Archive</Text>
                    </>
                  )}
                </TouchableOpacity>

                <TouchableOpacity accessibilityRole="button"
                  accessibilityState={{ disabled: isProcessing, busy: busyAction === 'delete' }}
                  style={[styles.deleteButton, isProcessing && styles.buttonDisabled]}
                  onPress={handleDeleteBounty}
                  disabled={isProcessing}
                >
                  {busyAction === 'delete' ? (
                    <BusyLabel label="Deleting…" color={theme.onPrimary} textStyle={styles.deleteButtonText} />
                  ) : (
                    <>
                      <MaterialIcons name="delete" size={20} color={theme.onPrimary} />
                      <Text style={styles.deleteButtonText}>Delete</Text>
                    </>
                  )}
                </TouchableOpacity>
              </View>
            )}
          </>
        )}

        {/* Action Buttons */}
        {bounty.status !== 'completed' && (
          <View style={styles.actionButtons}>
            {!bounty.is_for_honor && (
              <TouchableOpacity accessibilityRole="button"
                  accessibilityState={{ disabled: !confirmRelease || isProcessing, busy: busyAction === 'release' }}
                style={[
                  styles.releaseButton,
                  (!confirmRelease || isProcessing) && styles.buttonDisabled,
                ]}
                onPress={handleReleasePayout}
                disabled={!confirmRelease || isProcessing}
              >
                {busyAction === 'release' ? (
                  <BusyLabel label="Releasing payment…" color={theme.onPrimary} textStyle={styles.releaseButtonText} />
                ) : (
                  <>
                    <MaterialIcons name="attach-money" size={24} color={theme.onPrimary} />
                    <Text style={styles.releaseButtonText}>Release payment</Text>
                  </>
                )}
              </TouchableOpacity>
            )}

            {bounty.is_for_honor === true && (
              <TouchableOpacity accessibilityRole="button"
                  accessibilityState={{ disabled: isProcessing, busy: busyAction === 'complete' }}
                style={[styles.completeButton, isProcessing && styles.buttonDisabled]}
                onPress={handleMarkComplete}
                disabled={isProcessing}
              >
                {busyAction === 'complete' ? (
                  <BusyLabel label="Finishing…" color={theme.onPrimary} textStyle={styles.completeButtonText} />
                ) : (
                  <>
                    <MaterialIcons name="check" size={24} color={theme.onPrimary} />
                    <Text style={styles.completeButtonText}>Mark as complete</Text>
                  </>
                )}
              </TouchableOpacity>
            )}

            <TouchableOpacity accessibilityRole="button"
                  accessibilityState={{ disabled: isProcessing, busy: busyAction === 'delete' }}
              style={[styles.deleteButton, isProcessing && styles.buttonDisabled]}
              onPress={handleDeleteBounty}
              disabled={isProcessing}
            >
              {busyAction === 'delete' ? (
                <BusyLabel label="Deleting…" color={theme.onPrimary} textStyle={styles.deleteButtonText} />
              ) : (
                <>
                  <MaterialIcons name="delete" size={24} color={theme.onPrimary} />
                  <Text style={styles.deleteButtonText}>Delete</Text>
                </>
              )}
            </TouchableOpacity>
          </View>
        )}

        {/* Info Section */}
        <View style={styles.infoCard}>
          <MaterialIcons name="info-outline" size={24} color={theme.primaryLight} />
          <Text style={styles.infoText}>
            {bounty.status === 'completed'
              ? 'This bounty has been archived and is accessible in your bounty history.'
              : bounty.is_for_honor
                ? 'Once you mark as complete, the bounty will be archived for all parties.'
                : 'Complete this bounty using Release Payout. Payment remains subject to processing and dispute review.'}
          </Text>
        </View>
      </ScrollView>

      {/* Success Animations */}
      <SuccessAnimation
        visible={showSuccessAnimation}
        icon="check-circle"
        size={80}
        color={theme.primaryLight}
      />
      <ConfettiAnimation visible={showConfetti} />
    </View>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: theme.background,
  },
  loadingContainer: {
    flex: 1,
    backgroundColor: theme.background,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 16,
  },
  loadingText: {
    color: withAlpha(theme.text, 0.8),
    fontSize: 14,
  },
  errorContainer: {
    flex: 1,
    backgroundColor: theme.background,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 16,
    padding: 24,
  },
  errorText: {
    color: theme.errorText,
    fontSize: 16,
    textAlign: 'center',
  },
  retryButton: {
    backgroundColor: theme.primary,
    paddingHorizontal: 24,
    paddingVertical: 12,
    borderRadius: 8,
    marginTop: 16,
  },
  retryButtonText: {
    color: theme.onPrimary,
    fontSize: 14,
    fontWeight: '600',
  },
  backButton: {
    paddingHorizontal: 24,
    paddingVertical: 12,
  },
  backButtonText: {
    color: theme.primaryLight,
    fontSize: 14,
    fontWeight: '600',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: withAlpha(theme.primary, 0.3),
    borderBottomWidth: 1,
    borderBottomColor: theme.border,
  },
  backIcon: {
    padding: 8,
    marginRight: 8,
  },
  headerTitle: {
    color: theme.text,
    fontSize: 18,
    fontWeight: '600',
    flex: 1,
  },
  scrollView: {
    flex: 1,
  },
  content: {
    padding: 16,
  },
  summaryCard: {
    backgroundColor: theme.surface,
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    borderColor: theme.border,
    marginBottom: 16,
  },
  summaryTitle: {
    color: theme.primaryLight,
    fontSize: 12,
    fontWeight: '600',
    textTransform: 'uppercase',
    marginBottom: 8,
  },
  bountyTitle: {
    color: theme.text,
    fontSize: 18,
    fontWeight: '600',
    marginBottom: 12,
  },
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  summaryLabel: {
    color: theme.primaryLight,
    fontSize: 14,
  },
  summaryValue: {
    color: theme.text,
    fontSize: 14,
    fontWeight: '600',
  },
  payoutCard: {
    backgroundColor: theme.surface,
    borderRadius: 16,
    padding: 20,
    borderWidth: 1,
    borderColor: theme.border,
    marginBottom: 16,
    alignItems: 'center',
  },
  payoutHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginBottom: 16,
  },
  payoutTitle: {
    color: theme.text,
    fontSize: 16,
    fontWeight: '600',
  },
  payoutAmount: {
    color: theme.primaryLight,
    fontSize: 48,
    fontWeight: '700',
    marginBottom: 12,
  },
  balanceInfo: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  balanceLabel: {
    color: theme.primaryLight,
    fontSize: 14,
  },
  balanceAmount: {
    color: theme.text,
    fontSize: 14,
    fontWeight: '600',
  },
  honorContainer: {
    alignItems: 'center',
    paddingVertical: 16,
  },
  honorLabel: {
    color: theme.primaryLight,
    fontSize: 24,
    fontWeight: '700',
    marginTop: 12,
    marginBottom: 8,
  },
  honorSubtext: {
    color: theme.primaryLight,
    fontSize: 12,
    textAlign: 'center',
  },
  confirmationCard: {
    backgroundColor: theme.surface,
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    borderColor: theme.border,
    marginBottom: 16,
  },
  confirmationTitle: {
    color: theme.text,
    fontSize: 16,
    fontWeight: '600',
    marginBottom: 8,
  },
  confirmationSubtext: {
    color: theme.primaryLight,
    fontSize: 13,
    lineHeight: 18,
    marginBottom: 16,
  },
  switchContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
  },
  switchLabel: {
    color: theme.text,
    fontSize: 14,
    fontWeight: '600',
  },
  completedCard: {
    backgroundColor: theme.surfaceSecondary,
    borderRadius: 16,
    padding: 24,
    borderWidth: 1,
    borderColor: theme.primary,
    marginBottom: 16,
    alignItems: 'center',
  },
  completedTitle: {
    color: theme.primaryLight,
    fontSize: 20,
    fontWeight: '700',
    marginTop: 12,
    marginBottom: 8,
  },
  completedSubtext: {
    color: theme.primaryLight,
    fontSize: 14,
    textAlign: 'center',
  },
  actionButtons: {
    gap: 12,
    marginBottom: 16,
  },
  releaseButton: {
    backgroundColor: theme.primary,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 16,
    borderRadius: 12,
    gap: 8,
  },
  releaseButtonText: {
    color: theme.onPrimary,
    fontSize: 16,
    fontWeight: '600',
  },
  completeButton: {
    backgroundColor: theme.primary,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 16,
    borderRadius: 12,
    gap: 8,
  },
  completeButtonText: {
    color: theme.onPrimary,
    fontSize: 16,
    fontWeight: '600',
  },
  deleteButton: {
    backgroundColor: theme.error,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 16,
    borderRadius: 12,
    gap: 8,
  },
  deleteButtonText: {
    color: theme.onPrimary,
    fontSize: 16,
    fontWeight: '600',
  },
  buttonDisabled: {
    opacity: 0.5,
  },
  infoCard: {
    flexDirection: 'row',
    backgroundColor: theme.surface,
    borderRadius: 12,
    padding: 16,
    borderWidth: 1,
    borderColor: theme.border,
    gap: 12,
  },
  infoText: {
    flex: 1,
    color: theme.primaryLight,
    fontSize: 13,
    lineHeight: 18,
  },
});
}
