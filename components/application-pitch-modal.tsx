import { MaterialIcons } from '@expo/vector-icons';
import * as React from 'react';
import { ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, useWindowDimensions, View } from 'react-native';
import { getPitchPrompt, getPitchRequirement, PITCH_REQUIRED_MIN_LENGTH } from '../lib/utils/pitch-requirement';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';
import { AppModal, useModalContentHeight } from './ui/app-modal';
import { TrustSafetyNotice } from './ui/trust-safety-notice';
import { trustSafetyStrings } from '../lib/strings/trust-safety';
import { detectOffPlatformRisk } from '../lib/utils/off-platform-risk';
import {
  APPLICATION_MESSAGE_MAX_LENGTH,
  checkApplicationMessage,
  formatMessageCounter,
  messageLength,
} from '../lib/utils/application-message-rules';
import { describeOfferSheet } from '../lib/utils/hunter-stage-copy';
import { ConsequenceList } from './poster/blocks';
import { PosterButton } from './poster/poster-button';
import { TakeHomeBox, ToldEitherWay } from './hunter/take-home-box';
import { OFFER_COPY } from '../lib/strings/offer-copy';

/** Space above the "‹ Job" back button, as a fraction of the screen height. */
const BACK_TOP_OFFSET = 0.06;

export interface ApplicationPitchModalProps {
  visible: boolean;
  bounty: {
    amount?: number | null;
    is_for_honor?: boolean | null;
    category?: string | null;
  };
  /** Net take-home for a paid bounty; ignored for honor bounties. */
  netEarnings: number;
  /** Gross amount held in escrow for a paid bounty; ignored for honor bounties. */
  grossAmount: number;
  isSubmitting: boolean;
  /**
   * Why the last send didn't work, shown above the send button. The caller
   * keeps the sheet open (and so the pitch) when sending again could work.
   */
  errorMessage?: string | null;
  onCancel: () => void;
  /** Called with the trimmed pitch text (or null if left blank). */
  onSubmit: (pitch: string | null) => void;
  /** Fired once per open, the first time the hunter types into the pitch field. */
  onPitchStarted?: () => void;
  /** Fired when the primary action is pressed with a non-empty pitch. */
  onPitchSubmitted?: (pitch: string) => void;
  /** Fired when the primary action is pressed but the pitch is still too short. */
  onPitchBlocked?: (pitchLength: number) => void;
  /**
   * After the sheet's close animation has finished. Navigate here, not while
   * it is still closing: a push over a closing sheet could leave a blank
   * screen on Android (#1168, same as the feed's sheet).
   */
  onClosed?: () => void;
  /** For "Offer to do …" and "If Jordan chooses you" (Focus-first H.2). */
  jobTitle?: string;
  posterName?: string | null;
  /** releasesToBountyWallet(job): whether to say the money goes to the Bounty wallet. */
  releasesToWallet?: boolean;
}

/**
 * Replaces the old bare Alert.alert confirmation for applying to a bounty.
 * Adds a structured "why me?" pitch field whose prominence scales with the
 * bounty amount (see lib/utils/pitch-requirement.ts) instead of blanket
 * friction on every application — a low-amount bounty behaves exactly like
 * the old one-tap Alert (pitch optional, primary button never blocked).
 */
export function ApplicationPitchModal({
  visible,
  bounty,
  netEarnings,
  grossAmount,
  isSubmitting,
  errorMessage,
  onCancel,
  onSubmit,
  onPitchStarted,
  onPitchSubmitted,
  onPitchBlocked,
  onClosed,
  jobTitle,
  posterName,
  releasesToWallet = false,
}: ApplicationPitchModalProps) {
  const { theme } = useAppThemeContext();
  const styles = React.useMemo(() => makeStyles(theme), [theme]);
  const { height: windowHeight } = useWindowDimensions();

  const [pitch, setPitch] = React.useState('');
  // Set the first time a required pitch is submitted too short, so the button
  // reads as blocked-with-a-reason instead of silently disabled.
  const [showError, setShowError] = React.useState(false);
  const startedRef = React.useRef(false);

  React.useEffect(() => {
    if (visible) {
      setPitch('');
      setShowError(false);
      startedRef.current = false;
    }
  }, [visible]);

  const requirement = getPitchRequirement(bounty);
  const prompt = getPitchPrompt(bounty.category);
  const trimmed = pitch.trim();
  const isForHonor = !!bounty.is_for_honor;

  const longEnough = requirement !== 'required' || trimmed.length >= PITCH_REQUIRED_MIN_LENGTH;
  // Too long, or a phone number / email / link before hiring (#1078). Shown
  // as they type; the text is never trimmed or rewritten for them.
  const messageCheck = checkApplicationMessage(pitch);
  const canSubmit = longEnough && messageCheck.ok;
  // A required pitch the hunter already tried to submit too short.
  const showRequiredError = showError && !longEnough;
  // Counted as the server counts (code points): an emoji is one character.
  const charCount = messageLength(trimmed);
  const overLimit = charCount > APPLICATION_MESSAGE_MAX_LENGTH;
  // Under a required pitch's minimum the counter counts toward it; otherwise toward the maximum.
  const counterText =
    requirement === 'required' && !longEnough
      ? `${trimmed.length}/${PITCH_REQUIRED_MIN_LENGTH}`
      : formatMessageCounter(charCount);

  const handleChangeText = (text: string) => {
    setPitch(text);
    if (!startedRef.current && text.length > 0) {
      startedRef.current = true;
      onPitchStarted?.();
    }
  };

  const handleSubmit = () => {
    if (isSubmitting) return;
    // Let the press land even when the pitch is short: show an inline reason
    // and record the blocked tap, instead of a dead disabled button that gives
    // no feedback and no signal.
    if (!canSubmit) {
      setShowError(true);
      if (!longEnough) onPitchBlocked?.(trimmed.length);
      return;
    }
    if (trimmed.length > 0) {
      onPitchSubmitted?.(trimmed);
    }
    onSubmit(trimmed.length > 0 ? trimmed : null);
  };

  // Focus-first H.2. The amounts are calculateHunterEarnings' (via the
  // caller's grossAmount, and describeOfferSheet for the take-home and fee).
  const sheet = describeOfferSheet({
    title: jobTitle,
    posterName: posterName ?? null,
    amount: isForHonor ? null : grossAmount,
    isForHonor,
    releasesToWallet,
  });
  const primaryLabel = sheet.send;

  return (
    <AppModal visible={visible} onRequestClose={onCancel} onClosed={onClosed} variant="sheet" dismissable={!isSubmitting}>
      <SheetCard style={styles.card}>
        <ScrollView
          style={styles.scroll}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.cardContent}
        >
          {/* Back, as on a My Jobs job page: the only way out besides sending. */}
          <TouchableOpacity
            onPress={onCancel}
            disabled={isSubmitting}
            // Offset as a share of the screen height (6%), so it sits at the
            // same relative spot on every phone.
            style={[styles.back, { marginTop: Math.round(windowHeight * BACK_TOP_OFFSET) }]}
            accessibilityRole="button"
            accessibilityLabel="Back to the job"
            accessibilityState={{ disabled: isSubmitting }}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            testID="offer-back"
          >
            <MaterialIcons name="chevron-left" size={30} color={theme.poster.gt} />
            <Text style={[styles.backText, { color: theme.poster.gt }]}>Job</Text>
          </TouchableOpacity>
          <Text
            style={styles.title}
            accessibilityRole="header"
            numberOfLines={2}
            adjustsFontSizeToFit
            minimumFontScale={0.8}
          >
            {sheet.title}
          </Text>
          <TakeHomeBox takeHome={sheet.takeHome} testID="offer-take-home" />
          <ConsequenceList
            label={sheet.label}
            items={sheet.items.map((item) => ({ ...item, icon: item.icon as never }))}
            testID="offer-consequences"
          />
          <TrustSafetyNotice message={sheet.notice} />

          <View style={styles.pitchSection}>
          <View style={styles.pitchLabelRow}>
            <Text style={styles.pitchLabel}>{requirement === 'required' ? 'Why you?' : sheet.field}</Text>
            {requirement === 'required' && <Text style={styles.requiredTag}>Required</Text>}
          </View>
          <Text style={styles.pitchPrompt}>{prompt}</Text>
          <Text style={styles.rulesHint} testID="offer-message-rules">
            {OFFER_COPY.messageRules(APPLICATION_MESSAGE_MAX_LENGTH)}
          </Text>
          <TextInput
            value={pitch}
            onChangeText={handleChangeText}
            placeholder={OFFER_COPY.pitchPlaceholder}
            placeholderTextColor={theme.textDisabled}
            multiline
            numberOfLines={2}
            scrollEnabled
            style={[styles.input, !messageCheck.ok && styles.inputError]}
            editable={!isSubmitting}
            accessibilityLabel={OFFER_COPY.pitchLabel}
            accessibilityHint={`${prompt} ${OFFER_COPY.messageRules(APPLICATION_MESSAGE_MAX_LENGTH)}`}
            testID="offer-message-input"
          />
          <View style={styles.requiredFooter}>
            {showRequiredError && (
              <Text style={styles.errorHint} accessibilityRole="alert" accessibilityLiveRegion="assertive">
                {OFFER_COPY.pitchTooShort(PITCH_REQUIRED_MIN_LENGTH)}
              </Text>
            )}
            <Text
              style={[styles.counter, (showRequiredError || overLimit) && styles.counterError]}
              accessibilityLabel={`${charCount} of ${APPLICATION_MESSAGE_MAX_LENGTH} characters`}
              testID="offer-message-counter"
            >
              {counterText}
            </Text>
          </View>
          {!messageCheck.ok ? (
            <Text
              style={styles.errorHint}
              accessibilityRole="alert"
              accessibilityLiveRegion="assertive"
              testID="offer-message-error"
            >
              {messageCheck.message}
            </Text>
          ) : detectOffPlatformRisk(pitch) ? (
            <TrustSafetyNotice message={trustSafetyStrings.profile} urgent />
          ) : null}
          {requirement === 'encouraged' && trimmed.length === 0 && (
            <Text style={styles.encouragedHint}>{OFFER_COPY.pitchEncouraged}</Text>
          )}
          </View>
          <ToldEitherWay text={sheet.toldEitherWay} />
        </ScrollView>

        {/* Pinned under the scroll area so "Send offer" is always on screen. */}
        <View style={styles.focusActions}>
          {!!errorMessage && !isSubmitting && (
            <Text
              style={styles.sendError}
              accessibilityRole="alert"
              accessibilityLiveRegion="assertive"
              testID="offer-send-error"
            >
              {errorMessage}
            </Text>
          )}
          <PosterButton
            label={primaryLabel}
            onPress={handleSubmit}
            loading={isSubmitting}
            loadingLabel="Sending your offer"
            testID="offer-send"
          />
        </View>
      </SheetCard>
    </AppModal>
  );
}

/**
 * The sheet's card, capped to the height AppModal leaves (window minus
 * keyboard) so its ScrollView scrolls. It must render inside AppModal: the
 * height comes from AppModal's context, and reading it from the component
 * that renders AppModal always returned null, so the card was never capped
 * and its top (title, take-home) went off-screen once it outgrew the window.
 */
function SheetCard({ style, children }: { style: object; children: React.ReactNode }) {
  const modalContentHeight = useModalContentHeight();
  return (
    <View style={[style, modalContentHeight != null && { maxHeight: modalContentHeight }]} testID="offer-sheet-card">
      {children}
    </View>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    focusActions: { paddingTop: 12 },
    sendError: { fontSize: 14, lineHeight: 20, color: theme.error, marginBottom: 8 },
    scroll: { flexShrink: 1 },
    card: {
      width: '100%',
      backgroundColor: theme.surface,
      borderTopLeftRadius: 20,
      borderTopRightRadius: 20,
      borderWidth: 1,
      ...theme.insetBorder, // pressed-in edge: dark top → light bottom
      paddingHorizontal: 20,
      paddingTop: 20,
      paddingBottom: 28,
    },
    cardContent: { gap: 10 },
    back: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', minHeight: 44, marginLeft: -8, paddingRight: 8 },
    backText: { fontSize: 17, fontWeight: '600' },
    title: {
      fontSize: 18,
      lineHeight: 24,
      fontWeight: '700',
      color: theme.text,
      marginBottom: 4,
    },
    description: {
      fontSize: 14,
      lineHeight: 20,
      color: theme.textSecondary,
      marginBottom: 20,
    },
    pitchSection: {
      marginBottom: 4,
    },
    pitchLabelRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      marginBottom: 4,
    },
    pitchLabel: {
      fontSize: 14,
      fontWeight: '600',
      color: theme.text,
    },
    requiredTag: {
      fontSize: 14,
      fontWeight: '700',
      color: theme.error,
      textTransform: 'uppercase',
    },
    optionalTag: {
      fontSize: 14,
      fontWeight: '600',
      color: theme.textSecondary,
      textTransform: 'uppercase',
    },
    pitchPrompt: {
      fontSize: 14,
      color: theme.textSecondary,
      marginBottom: 8,
    },
    input: {
      minHeight: 56,
      // Starts compact and grows with a long note (up to 1,000 characters),
      // then scrolls inside, so "Send offer" stays on screen.
      maxHeight: 220,
      borderWidth: 1,
      borderColor: theme.border,
      borderRadius: 12,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 17,
      color: theme.text,
      textAlignVertical: 'top',
      backgroundColor: theme.surfaceSecondary,
    },
    inputError: {
      borderColor: theme.error,
    },
    rulesHint: {
      fontSize: 14,
      lineHeight: 20,
      color: theme.textSecondary,
      marginBottom: 8,
    },
    encouragedHint: {
      fontSize: 14,
      color: theme.warning,
      marginTop: 6,
    },
    requiredFooter: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      marginTop: 6,
    },
    errorHint: {
      flex: 1,
      fontSize: 14,
      color: theme.error,
    },
    counter: {
      marginLeft: 'auto',
      fontSize: 14,
      color: theme.textSecondary,
    },
    counterError: {
      color: theme.error,
      fontWeight: '600',
    },
    actions: {
      flexDirection: 'row',
      gap: 10,
    },
    cancelButton: {
      flex: 1,
    },
    submitButton: {
      flex: 2,
    },
  });
}
