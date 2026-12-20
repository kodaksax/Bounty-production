import { useLocalSearchParams, useRouter } from 'expo-router';
import { useAuthContext } from 'hooks/use-auth-context';
import { createSupportTel } from 'lib/constants/support';
import { supportContactHref } from 'lib/navigation/support';
import { getBottomNavContentGap, getBottomNavOccludedHeight } from 'lib/constants/navigation';
import { bountyService } from 'lib/services/bounty-service';
import type { CancellationReasonCategory } from 'lib/services/cancellation-service';
import { cancellationService } from 'lib/services/cancellation-service';
import type { Bounty } from 'lib/services/database.types';
import { useAppThemeContext } from 'lib/themes/AppThemeContext';
import type { AppTheme } from 'lib/themes/types';
import { AlertCircle, ArrowLeft, HelpCircle, Mail, MessageCircle, Phone } from 'lucide-react-native';
import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Linking,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { ScreenLoader } from '../../../components/ui/screen-loader';
import { ErrorState } from '../../../components/ui/error-state';
import type { AppError } from '../../../lib/utils/app-error';
import { normalizeReadError } from '../../../lib/utils/read-error';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { KeyboardAwareScrollView } from '../../../components/ui/keyboard-avoiding';
import { withReplayMask } from '../../../components/replay-mask';
import { useSingleFlightCallback } from 'hooks/useSingleFlight';
import { BusyLabel } from '../../../components/ui/loading';

const CANCELLATION_REASON_OPTIONS: { label: string; value: CancellationReasonCategory }[] = [
  { label: 'Changed my mind', value: 'changed_mind' },
  { label: 'Posted by mistake', value: 'posted_by_mistake' },
  { label: 'No longer needed', value: 'no_longer_needed' },
  { label: 'Timeline issue', value: 'timeline_issue' },
  { label: 'Communication issue', value: 'communication_issue' },
  { label: 'Other', value: 'other' },
];

/** Text on the brand-green CTA / on the blue support buttons, in both themes. */
const ON_ACCENT_TEXT = '#ffffff';

function CancellationRequestScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const { session } = useAuthContext();
  const userId = session?.user?.id;
  const { theme } = useAppThemeContext();
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const s = useMemo(() => makeStyles(theme), [theme]);

  // The floating BottomNav overlays this route, so the scroll tail has to clear
  // the bar plus the crosshair that overhangs it — derived from the live
  // viewport, same as the wallet/funding screens.
  const bottomClearance =
    getBottomNavOccludedHeight(insets.bottom, windowWidth) + getBottomNavContentGap(windowHeight);

  const [bounty, setBounty] = useState<Bounty | null>(null);
  const [loading, setLoading] = useState(true);
  // A read that failed: shown as "couldn't load" with Try again, never as
  // "Bounty not found".
  const [loadError, setLoadError] = useState<AppError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [reason, setReason] = useState('');
  const [reasonCategory, setReasonCategory] = useState<CancellationReasonCategory>('other');

  /**
   * A cancellation request is the HUNTER's exit from work they've taken on and
   * can't finish — it asks the poster (or support) for release, and approving
   * it returns the poster's escrow in full.
   *
   * It is deliberately not available to posters. A poster whose bounty nobody
   * has accepted deletes it outright and is refunded on the spot; once a hunter
   * is on the clock, the poster's route is a dispute, which is the flow that
   * can settle escrow in either direction. Letting a poster file a request
   * here made them both requester and beneficiary of a flow whose whole point
   * is the other party's consent.
   */
  const isAcceptedHunter = !!bounty && !!userId && bounty.accepted_by === userId;

  useEffect(() => {
    loadBounty();
  }, [id]);

  const loadBounty = async () => {
    try {
      setLoading(true);
      setLoadError(null);
      const bountyData = await bountyService.getById(id, { throwOnError: true });
      if (bountyData) {
        setBounty(bountyData);
      }
    } catch (error) {
      console.error('Error loading bounty:', error);
      setLoadError(normalizeReadError(error, { operation: 'bounty.load', workflow: 'bounty' }));
    } finally {
      setLoading(false);
    }
  };

  // Single-flight: a double tap files one cancellation request, not two.
  const handleSubmitCancellation = useSingleFlightCallback(async () => {
    if (!reason.trim()) {
      Alert.alert("Something went wrong", 'Please provide a reason for cancellation');
      return;
    }

    if (!userId || !bounty) {
      Alert.alert("Couldn't submit cancellation request", "Please try again.");
      return;
    }

    try {
      setSubmitting(true);

      // The server decides the rest: it re-checks that this user really is the
      // accepted hunter, flips the bounty status (which the hunter cannot do
      // through RLS), and files the request at a full refund.
      const result = await cancellationService.createCancellationRequest(
        id,
        userId,
        reason,
        reasonCategory
      );

      if (result) {
        // request_bounty_cancellation already settles a for-honor bounty
        // server-side (status -> cancelled, request auto-accepted; no money is
        // held). This screen used to follow up with bountyService.delete() —
        // the HUNTER deleting the POSTER's listing — which RLS always refused
        // (delete is poster-only), then told the hunter it was "removed from
        // your postings". The poster keeps their listing and can repost it.
        const isForHonorAutoCancel = result.status === 'accepted' || !!bounty.is_for_honor;

        Alert.alert(
          isForHonorAutoCancel ? 'Bounty cancelled' : 'Request sent',
          isForHonorAutoCancel
            ? "You've been released from this bounty and it's now cancelled. No money was held, so there's nothing to refund."
            : `Your request is waiting for the poster to approve it. If they do, the full $${Number(bounty.amount).toFixed(2)} goes back to them. Message them to let them know.`,
          [
            {
              text: 'OK',
              onPress: () => router.back(),
            },
          ]
        );
      } else {
        Alert.alert("Couldn't submit cancellation request", "Please try again.");
      }
    } catch (error) {
      console.error('Error submitting cancellation:', error);
      Alert.alert("Something went wrong", 'An unexpected error occurred');
    } finally {
      setSubmitting(false);
    }
  });

  // The support chat with this job attached, instead of handing off to a mail
  // app; Back returns here. The chat falls back to the email form itself.
  const handleContactSupport = () => {
    router.push(supportContactHref({ entry: 'cancel', bountyId: bounty?.id != null ? String(bounty.id) : id ?? null, bountyTitle: bounty?.title ?? null }) as never);
  };

  const handleCallSupport = () => {
    Linking.openURL(createSupportTel());
  };

  if (loading) {
    return <ScreenLoader />;
  }

  if (!bounty && loadError) {
    return (
      <View style={[s.screen, s.centered, s.centeredPad]}>
        <ErrorState
          error={loadError}
          title="We couldn't load this bounty"
          onRetry={() => void loadBounty()}
          secondaryActionLabel="Go back"
          onSecondaryAction={() => router.back()}
        />
      </View>
    );
  }

  if (!bounty) {
    return (
      <View style={[s.screen, s.centered, s.centeredPad]}>
        <AlertCircle size={48} color={theme.error} />
        <Text style={s.stateTitle}>Bounty not found</Text>
        <TouchableOpacity accessibilityRole="button" onPress={() => router.back()} style={[s.primaryButton, s.stateButton]}>
          <Text style={s.primaryButtonText}>Go back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // Edge case: Bounty already completed - cannot cancel
  if (bounty.status === 'completed') {
    return (
      <View style={[s.screen, s.centered, s.centeredPad]}>
        <AlertCircle size={48} color={theme.warning} />
        <Text style={s.stateTitle}>Can’t cancel this bounty</Text>
        <Text style={s.stateBody}>
          This bounty has already been completed. If you have an issue, please contact support for
          dispute resolution.
        </Text>
        <View style={s.stateActions}>
          <TouchableOpacity accessibilityRole="button" onPress={handleContactSupport} style={[s.primaryButton, s.rowButton]}>
            <Mail size={18} color={ON_ACCENT_TEXT} />
            <Text style={[s.primaryButtonText, s.rowButtonText]}>Email support</Text>
          </TouchableOpacity>
          <TouchableOpacity accessibilityRole="button" onPress={handleCallSupport} style={[s.primaryButton, s.rowButton]}>
            <Phone size={18} color={ON_ACCENT_TEXT} />
            <Text style={[s.primaryButtonText, s.rowButtonText]}>Call support</Text>
          </TouchableOpacity>
          <TouchableOpacity accessibilityRole="button" onPress={() => router.back()} style={s.linkButton}>
            <Text style={s.linkButtonText}>Go back</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  // Edge case: Bounty already cancelled
  if (bounty.status === 'cancelled') {
    return (
      <View style={[s.screen, s.centered, s.centeredPad]}>
        <AlertCircle size={48} color={theme.textSecondary} />
        <Text style={s.stateTitle}>Already cancelled</Text>
        <Text style={s.stateBody}>This bounty has already been cancelled.</Text>
        <TouchableOpacity accessibilityRole="button" onPress={() => router.back()} style={[s.primaryButton, s.stateButton]}>
          <Text style={s.primaryButtonText}>Go back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // Edge case: Bounty already has pending cancellation request
  if (bounty.status === 'cancellation_requested') {
    return (
      <View style={[s.screen, s.centered, s.centeredPad]}>
        <AlertCircle size={48} color={theme.warning} />
        <Text style={s.stateTitle}>Cancellation pending</Text>
        <Text style={s.stateBody}>
          A cancellation request is already pending for this bounty. Please wait for the other party
          to respond.
        </Text>
        <View style={s.stateActions}>
          <TouchableOpacity accessibilityRole="button" onPress={handleContactSupport} style={[s.primaryButton, s.rowButton]}>
            <HelpCircle size={18} color={ON_ACCENT_TEXT} />
            <Text style={[s.primaryButtonText, s.rowButtonText]}>Contact support</Text>
          </TouchableOpacity>
          <TouchableOpacity accessibilityRole="button" onPress={() => router.back()} style={s.linkButton}>
            <Text style={s.linkButtonText}>Go back</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  // Only the hunter working the bounty can ask to cancel it. Posters land here
  // from a stale link or an older build; send them to the flow that actually
  // fits rather than filing a request the settlement path doesn't expect.
  if (!isAcceptedHunter) {
    return (
      <View style={[s.screen, s.centered, s.centeredPad]}>
        <AlertCircle size={48} color={theme.warning} />
        <Text style={s.stateTitle}>Report a problem instead</Text>
        <Text style={s.stateBody}>
          Once a hunter is working on your bounty, you can&apos;t cancel it yourself. If the hunter has
          gone quiet or the work isn&apos;t right, report it. Bounty support follows up with both of you
          and decides what happens to the escrow.
        </Text>
        <View style={s.stateActions}>
          <TouchableOpacity accessibilityRole="button"
            onPress={() =>
              router.replace({ pathname: '/bounty/[id]/dispute', params: { id: String(id) } } as never)
            }
            style={[s.primaryButton, s.rowButton]}
          >
            <AlertCircle size={18} color={ON_ACCENT_TEXT} />
            <Text style={[s.primaryButtonText, s.rowButtonText]}>Report a problem</Text>
          </TouchableOpacity>
          <TouchableOpacity accessibilityRole="button" onPress={handleContactSupport} style={s.linkButton}>
            <Text style={s.linkButtonText}>Contact support</Text>
          </TouchableOpacity>
          <TouchableOpacity accessibilityRole="button" onPress={() => router.back()} style={s.linkButton}>
            <Text style={s.linkButtonText}>Go back</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  const submitDisabled = submitting || !reason.trim();

  return (
    <View style={s.screen}>
      <KeyboardAwareScrollView
        style={s.scroll}
        contentContainerStyle={{ paddingBottom: bottomClearance }}
        showsVerticalScrollIndicator={false}
      >
        {/* Header */}
        <View style={[s.header, { paddingTop: insets.top + 16 }]}>
          <TouchableOpacity accessibilityRole="button" onPress={() => router.back()} style={s.backButton}>
            <ArrowLeft size={24} color={theme.text} />
          </TouchableOpacity>
          <Text style={s.headerTitle}>Request cancellation</Text>
          <Text style={s.headerSubtitle}>{bounty.title}</Text>
        </View>

        {/* Content */}
        <View style={s.content}>
          {/* Info Box */}
          <View style={[s.calloutBox, s.warningBox]}>
            <AlertCircle size={20} color={theme.warning} />
            <View style={s.calloutBody}>
              <Text style={[s.calloutTitle, s.warningText]}>Cancellation policy</Text>
              <Text style={[s.calloutText, s.warningText]}>
                {bounty.is_for_honor
                  ? 'For honor bounties are automatically cancelled after submission. We still collect your reason to improve matching and quality metrics.'
                  : `You're asking to step off this bounty. If the poster or support approves, the full $${Number(
                      bounty.amount
                    ).toFixed(2)} returns to their wallet and you won't be paid for it. They can also decline, or raise a dispute.`}
              </Text>
            </View>
          </View>

          {/* Bounty Details */}
          <View style={s.detailsCard}>
            <Text style={s.detailLabel}>Bounty amount</Text>
            <Text style={s.detailAmount}>${bounty.amount.toFixed(2)}</Text>
            <Text style={s.detailLabel}>Status</Text>
            <Text style={s.detailValue}>{bounty.status.replace('_', ' ')}</Text>
          </View>

          {/* Reason Input */}
          <View style={s.section}>
            <Text style={s.sectionTitle}>Why are you cancelling? *</Text>
            <View style={s.chipRow}>
              {CANCELLATION_REASON_OPTIONS.map(option => {
                const selected = reasonCategory === option.value;
                return (
                  <TouchableOpacity
                    key={option.value}
                    onPress={() => setReasonCategory(option.value)}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    style={[s.chip, selected ? s.chipSelected : s.chipUnselected]}
                  >
                    <Text style={[s.chipText, selected ? s.chipTextSelected : s.chipTextUnselected]}>
                      {option.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
            <Text style={s.helperText}>
              Please explain why you want to cancel this bounty. This will be shared with the other
              party.
            </Text>
            <TextInput
              value={reason}
              onChangeText={setReason}
              placeholder="Enter your reason..."
              placeholderTextColor={theme.textDisabled}
              multiline
              numberOfLines={6}
              textAlignVertical="top"
              style={s.textInput}
            />
          </View>

          {/* Submit Button */}
          <TouchableOpacity
            onPress={handleSubmitCancellation}
            disabled={submitDisabled}
            accessibilityRole="button"
            accessibilityState={{ disabled: submitDisabled, busy: submitting }}
            style={[s.submitButton, submitDisabled && s.submitButtonDisabled]}
          >
            {submitting ? (
              <BusyLabel
                label={bounty.is_for_honor ? 'Cancelling…' : 'Sending request…'}
                color={ON_ACCENT_TEXT}
                textStyle={s.submitButtonText}
              />
            ) : (
              <Text style={[s.submitButtonText, submitDisabled && s.submitButtonTextDisabled]}>
                {bounty.is_for_honor ? 'Cancel For Honor Bounty' : 'Submit Cancellation Request'}
              </Text>
            )}
          </TouchableOpacity>

          {/* Support Contact Section */}
          <View style={[s.calloutBox, s.infoBox]}>
            <HelpCircle size={20} color={theme.info} />
            <View style={s.calloutBody}>
              <Text style={[s.calloutTitle, s.infoText]}>Need help?</Text>
              <Text style={[s.calloutText, s.infoText, s.calloutTextSpaced]}>
                If you have questions about the cancellation process or need assistance with a
                dispute, our support team is here to help.
              </Text>
              <View style={s.supportRow}>
                <TouchableOpacity accessibilityRole="button" onPress={handleContactSupport} style={s.supportButton}>
                  <MessageCircle size={14} color={ON_ACCENT_TEXT} />
                  <Text style={s.supportButtonText}>Message</Text>
                </TouchableOpacity>
                <TouchableOpacity accessibilityRole="button" onPress={handleCallSupport} style={s.supportButton}>
                  <Phone size={14} color={ON_ACCENT_TEXT} />
                  <Text style={s.supportButtonText}>Call</Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>

          <TouchableOpacity accessibilityRole="button" onPress={() => router.back()} disabled={submitting} style={s.linkButton}>
            <Text style={s.linkButtonText}>Cancel</Text>
          </TouchableOpacity>
        </View>
      </KeyboardAwareScrollView>
    </View>
  );
}

/**
 * Every color comes from the active AppTheme — the screen was previously
 * hardcoded to the dark palette (#1B1E24 page, white text) with two stray
 * light-mode callouts (amber-50 / blue-50), so it read as a dark screen in
 * light mode and had unreadable amber-900-on-cream / gray-700-on-#2A2E35 text
 * in dark mode. Callout tints are the semantic color at low alpha, which works
 * on both a white and a near-black page.
 */
function makeStyles(theme: AppTheme) {
  const warningTint = theme.isDark ? 'rgba(251,191,36,0.14)' : 'rgba(251,191,36,0.16)';
  const warningBorder = theme.isDark ? 'rgba(251,191,36,0.34)' : 'rgba(180,83,9,0.28)';
  const infoTint = theme.isDark ? 'rgba(96,165,250,0.14)' : 'rgba(59,130,246,0.10)';
  const infoBorder = theme.isDark ? 'rgba(96,165,250,0.34)' : 'rgba(59,130,246,0.28)';

  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: theme.background,
    },
    scroll: {
      flex: 1,
    },
    centered: {
      alignItems: 'center',
      justifyContent: 'center',
    },
    centeredPad: {
      padding: 24,
    },
    stateTitle: {
      fontSize: 18,
      fontWeight: '600',
      color: theme.text,
      marginTop: 16,
      textAlign: 'center',
    },
    stateBody: {
      color: theme.textSecondary,
      textAlign: 'center',
      marginTop: 8,
      lineHeight: 20,
    },
    stateActions: {
      marginTop: 24,
      width: '100%',
      maxWidth: 320,
      gap: 12,
    },
    stateButton: {
      marginTop: 24,
      paddingHorizontal: 24,
    },
    header: {
      backgroundColor: theme.surface,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.border,
      paddingHorizontal: 16,
      paddingBottom: 24,
    },
    backButton: {
      marginBottom: 16,
      alignSelf: 'flex-start',
      padding: 4,
    },
    headerTitle: {
      fontSize: 24,
      fontWeight: 'bold',
      color: theme.text,
    },
    headerSubtitle: {
      color: theme.textSecondary,
      marginTop: 4,
    },
    content: {
      padding: 24,
    },
    calloutBox: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      borderWidth: 1,
      borderRadius: 8,
      padding: 16,
    },
    warningBox: {
      backgroundColor: warningTint,
      borderColor: warningBorder,
      marginBottom: 24,
    },
    infoBox: {
      backgroundColor: infoTint,
      borderColor: infoBorder,
      marginTop: 24,
    },
    calloutBody: {
      flex: 1,
      marginLeft: 12,
    },
    calloutTitle: {
      fontWeight: '600',
      marginBottom: 4,
    },
    calloutText: {
      fontSize: 13,
      lineHeight: 19,
    },
    calloutTextSpaced: {
      marginBottom: 12,
    },
    // Amber/blue body copy that stays legible on the tint in both themes: the
    // bright semantic color on dark, a deep shade of the same hue on light.
    warningText: {
      color: theme.warningText,
    },
    infoText: {
      color: theme.isDark ? theme.infoText : '#1E3A8A',
    },
    detailsCard: {
      backgroundColor: theme.surface,
      borderWidth: 1,
      ...theme.insetBorder, // pressed-in edge: dark top → light bottom
      borderRadius: 8,
      padding: 16,
      marginBottom: 24,
    },
    detailLabel: {
      fontSize: 13,
      color: theme.textSecondary,
      marginBottom: 4,
    },
    detailAmount: {
      fontSize: 24,
      fontWeight: 'bold',
      color: theme.text,
      marginBottom: 12,
    },
    detailValue: {
      fontSize: 16,
      fontWeight: '500',
      color: theme.text,
      textTransform: 'capitalize',
    },
    section: {
      marginBottom: 24,
    },
    sectionTitle: {
      fontSize: 16,
      fontWeight: '600',
      color: theme.text,
      marginBottom: 8,
    },
    chipRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      marginBottom: 12,
    },
    chip: {
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 999,
      borderWidth: 1,
    },
    chipSelected: {
      backgroundColor: theme.primary,
      borderColor: theme.primary,
    },
    chipUnselected: {
      backgroundColor: theme.surfaceSecondary,
      borderColor: theme.border,
    },
    chipText: {
      fontSize: 13,
    },
    chipTextSelected: {
      color: ON_ACCENT_TEXT,
      fontWeight: '600',
    },
    chipTextUnselected: {
      color: theme.text,
    },
    helperText: {
      fontSize: 13,
      color: theme.textSecondary,
      marginBottom: 12,
    },
    textInput: {
      borderWidth: 1,
      borderColor: theme.border,
      backgroundColor: theme.surfaceSecondary,
      borderRadius: 8,
      padding: 12,
      fontSize: 16,
      color: theme.text,
      minHeight: 120,
    },
    submitButton: {
      backgroundColor: theme.primary,
      borderRadius: 8,
      paddingVertical: 16,
      alignItems: 'center',
      justifyContent: 'center',
    },
    submitButtonDisabled: {
      backgroundColor: theme.surfaceSecondary,
    },
    submitButtonText: {
      color: ON_ACCENT_TEXT,
      fontSize: 16,
      fontWeight: '600',
      textAlign: 'center',
    },
    submitButtonTextDisabled: {
      color: theme.textDisabled,
    },
    supportRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    supportButton: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: '#1D4ED8',
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 8,
    },
    supportButtonText: {
      color: ON_ACCENT_TEXT,
      fontSize: 13,
      fontWeight: '500',
      marginLeft: 4,
    },
    primaryButton: {
      backgroundColor: theme.primary,
      paddingHorizontal: 24,
      paddingVertical: 12,
      borderRadius: 8,
      alignItems: 'center',
      justifyContent: 'center',
    },
    primaryButtonText: {
      color: ON_ACCENT_TEXT,
      fontWeight: '600',
    },
    rowButton: {
      flexDirection: 'row',
    },
    rowButtonText: {
      marginLeft: 8,
    },
    linkButton: {
      marginTop: 16,
      paddingVertical: 16,
      paddingHorizontal: 24,
    },
    linkButtonText: {
      color: theme.textSecondary,
      fontWeight: '500',
      textAlign: 'center',
    },
  });
}

export default withReplayMask(CancellationRequestScreen);
