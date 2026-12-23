import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import React, { useEffect, useMemo, useState } from 'react';
import { Animated, Pressable, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { duration, easeIn, easeOut } from '../../lib/motion';
import { OFFER_COPY } from '../../lib/strings/offer-copy';
import { trustSafetyStrings } from '../../lib/strings/trust-safety';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import {
  APPLICATION_MESSAGE_MAX_LENGTH,
  formatMessageCounter,
  messageLength,
} from '../../lib/utils/application-message-rules';
import { detectOffPlatformRisk } from '../../lib/utils/off-platform-risk';
import { BusyLabel } from '../ui/loading';
import { makeDetailStyles, SHEET_PADDING } from './styles';

const SLIDE = 32;

/**
 * The second step of the job detail: an optional note, then "Send offer".
 *
 * A panel inside the detail sheet, not another <Modal>: two stacked native
 * modals would each have their own backdrop and keyboard handling. The sheet
 * shrinks for the keyboard and this panel is pinned to the sheet's bottom, so
 * the note stays visible. It holds no offer state: the text lives in the
 * sheet, so it survives closing the step and a live edit to the job.
 */
export function OfferStep({
  visible,
  summary,
  posterName,
  message,
  onChangeMessage,
  error,
  toldEitherWay,
  sending,
  bottomInset,
  onClose,
  onSend,
}: {
  visible: boolean;
  /** "You get $27.60 · Mow the lawn". */
  summary: string;
  posterName: string | null;
  message: string;
  onChangeMessage: (text: string) => void;
  /** The client's or the server's reason this note can't be sent. */
  error: string | null;
  toldEitherWay: string | null;
  sending: boolean;
  bottomInset: number;
  onClose: () => void;
  onSend: () => void;
}) {
  const { theme } = useAppThemeContext();
  const d = useMemo(() => makeDetailStyles(theme), [theme]);
  const [progress] = useState(() => new Animated.Value(0));
  // Stays mounted while it leaves, so closing animates too.
  const [mounted, setMounted] = useState(visible);

  useEffect(() => {
    if (visible) setMounted(true);
    const running = Animated.timing(progress, {
      toValue: visible ? 1 : 0,
      duration: visible ? duration.base : duration.exit,
      easing: visible ? easeOut : easeIn,
      useNativeDriver: true,
    });
    running.start((result) => {
      if (!visible && result?.finished !== false) setMounted(false);
    });
    return () => running.stop?.();
  }, [visible, progress]);

  if (!visible && !mounted) return null;

  const length = messageLength(message.trim());
  const risky = !error && detectOffPlatformRisk(message);
  const noteColor = error ? theme.errorText : risky ? theme.warningText : theme.textSecondary;

  return (
    <Animated.View
      style={[StyleSheet.absoluteFill, styles.root, { opacity: progress }]}
      pointerEvents={visible ? 'auto' : 'none'}
      accessibilityViewIsModal={visible}
      testID="offer-step"
    >
      <Pressable
        style={[StyleSheet.absoluteFill, styles.scrim]}
        onPress={onClose}
        accessibilityRole="button"
        accessibilityLabel={OFFER_COPY.closeStep}
      />
      <Animated.View
        style={[
          styles.panel,
          { backgroundColor: theme.surface },
          { transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [SLIDE, 0] }) }] },
        ]}
      >
        <View style={[d.row, styles.top]}>
          <Text style={[d.title, d.flex]} accessibilityRole="header">
            {OFFER_COPY.stepTitle}
          </Text>
          <TouchableOpacity
            onPress={onClose}
            style={styles.close}
            accessibilityRole="button"
            accessibilityLabel={OFFER_COPY.closeStep}
          >
            <MaterialIcons name="close" size={22} color={theme.textSecondary} />
          </TouchableOpacity>
        </View>
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={{ paddingHorizontal: SHEET_PADDING, paddingBottom: bottomInset }}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <Text style={d.meta} numberOfLines={2}>
            {summary}
          </Text>
          <Text style={[d.strong, styles.label]}>
            {OFFER_COPY.noteLabel(posterName)}{' '}
            <Text style={[d.body, { color: theme.textSecondary }]}>{OFFER_COPY.noteOptional}</Text>
          </Text>
          <TextInput
            style={[
              styles.input,
              {
                backgroundColor: theme.surface,
                borderColor: error ? theme.error : risky ? theme.warning : theme.border,
                color: theme.text,
              },
            ]}
            placeholder={OFFER_COPY.notePlaceholder}
            placeholderTextColor={theme.textDisabled}
            value={message}
            onChangeText={onChangeMessage}
            multiline
            numberOfLines={4}
            scrollEnabled
            textAlignVertical="top"
            editable={!sending}
            accessibilityLabel={`${OFFER_COPY.noteLabel(posterName)} ${OFFER_COPY.noteOptional}`}
            accessibilityHint={OFFER_COPY.messageRules(APPLICATION_MESSAGE_MAX_LENGTH)}
            testID="offer-message-input"
          />
          <View style={styles.meta}>
            <Text
              style={[d.meta, styles.rules, { color: noteColor }]}
              accessibilityLiveRegion="polite"
              testID="offer-message-error"
            >
              {error ?? (risky ? trustSafetyStrings.profile : OFFER_COPY.messageRules(APPLICATION_MESSAGE_MAX_LENGTH))}
            </Text>
            <Text
              style={[d.meta, styles.counter, length > APPLICATION_MESSAGE_MAX_LENGTH && { color: theme.errorText }]}
              accessibilityLabel={`${length} of ${APPLICATION_MESSAGE_MAX_LENGTH} characters`}
              testID="offer-message-counter"
            >
              {formatMessageCounter(length)}
            </Text>
          </View>
          <TouchableOpacity
            // Dimmed while the note can't be sent, but the press still lands:
            // the caller records the blocked tap, and the reason is above.
            style={[styles.send, { backgroundColor: theme.primary }, (sending || !!error) && styles.off]}
            onPress={onSend}
            disabled={sending}
            accessibilityRole="button"
            accessibilityState={{ disabled: sending, busy: sending }}
            testID="offer-step-send"
          >
            {sending ? (
              <BusyLabel label={OFFER_COPY.sending} color={theme.onPrimary} textStyle={styles.sendText} />
            ) : (
              <Text style={[styles.sendText, { color: theme.onPrimary }]}>{OFFER_COPY.confirmSend}</Text>
            )}
          </TouchableOpacity>
          <Text style={[d.meta, styles.told, { color: theme.text }]} testID="offer-step-safety">
            {OFFER_COPY.dontStartYet}
          </Text>
          {!!toldEitherWay && (
            <Text style={[d.meta, styles.told]} testID="offer-told-either-way">
              {toldEitherWay}
            </Text>
          )}
        </ScrollView>
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  root: { zIndex: 3, justifyContent: 'flex-end' },
  scrim: { backgroundColor: 'rgba(0,0,0,0.45)' },
  panel: { maxHeight: '96%', borderTopLeftRadius: 20, borderTopRightRadius: 20, overflow: 'hidden' },
  top: { paddingTop: 8, paddingLeft: SHEET_PADDING, paddingRight: 8 },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  scroll: { flexGrow: 0, flexShrink: 1 },
  label: { marginTop: 14, marginBottom: 6 },
  input: {
    minHeight: 100,
    maxHeight: 180,
    padding: 12,
    borderWidth: 1,
    borderRadius: 12,
    fontSize: 16,
    lineHeight: 22,
  },
  meta: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 12, marginTop: 6 },
  rules: { flexGrow: 1, flexShrink: 1, flexBasis: 180 },
  counter: { fontVariant: ['tabular-nums'] },
  send: {
    minHeight: 50,
    marginTop: 14,
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendText: { fontSize: 17, fontWeight: '700', textAlign: 'center' },
  off: { opacity: 0.5 },
  told: { marginTop: 8, textAlign: 'center' },
});
