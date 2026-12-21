/**
 * "Using Venmo or Cash App?" help sheet, and the row that opens it.
 *
 * Read-only on purpose. Payout accounts are added on Stripe's hosted pages and
 * the platform cannot write to them (see supabase/functions/connect/index.ts),
 * so this only explains what to look for there. Don't add a form.
 *
 * `theme` is a prop, not read from context, because PayoutSetupScreen is handed
 * its theme the same way. Copy lives in lib/strings/payoutDestinationHelp.ts.
 */

import { MaterialIcons } from '@expo/vector-icons';
import { useEffect, useMemo, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { analyticsService } from '../lib/services/analytics-service';
import {
  DEFAULT_PAYOUT_DESTINATION,
  PAYOUT_DESTINATIONS,
  PAYOUT_DESTINATION_GUIDES,
  PAYOUT_DESTINATION_HELP_COPY,
  type PayoutDestination,
} from '../lib/strings/payoutDestinationHelp';
import type { AppTheme } from '../lib/themes/types';

export type PayoutHelpSurface = 'onboarding' | 'payout_methods';

/** Best effort: neither a throw nor a rejection may reach the sheet. */
function track(
  event: 'payout_help_opened' | 'payout_help_option_selected',
  properties: { surface: PayoutHelpSurface; destination?: PayoutDestination }
) {
  try {
    Promise.resolve(analyticsService.trackEvent(event, properties)).catch(() => {});
  } catch {
    // The help still works without the event.
  }
}

type PayoutDestinationHelpProps = {
  theme: AppTheme;
  surface: PayoutHelpSurface;
  visible: boolean;
  onClose: () => void;
};

export function PayoutDestinationHelp({ theme, surface, visible, onClose }: PayoutDestinationHelpProps) {
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const insets = useSafeAreaInsets();
  const [destination, setDestination] = useState<PayoutDestination>(DEFAULT_PAYOUT_DESTINATION);

  // Once per presentation; every opening starts from the default again.
  useEffect(() => {
    if (!visible) return;
    setDestination(DEFAULT_PAYOUT_DESTINATION);
    track('payout_help_opened', { surface });
  }, [visible, surface]);

  const selectDestination = (next: PayoutDestination) => {
    if (next === destination) return;
    setDestination(next);
    track('payout_help_option_selected', { surface, destination: next });
  };

  const guide = PAYOUT_DESTINATION_GUIDES[destination];

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
      statusBarTranslucent
      navigationBarTranslucent
    >
      <View style={styles.root}>
        <Pressable
          style={styles.scrim}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Dismiss"
        />
        <View
          style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, 16) + 8 }]}
          accessibilityViewIsModal
        >
          <View style={styles.grabber} />
          <ScrollView style={styles.scroll} bounces={false}>
            <Text style={styles.title} accessibilityRole="header">
              {PAYOUT_DESTINATION_HELP_COPY.title}
            </Text>
            <Text style={styles.body}>{PAYOUT_DESTINATION_HELP_COPY.body}</Text>

            <View style={styles.chips} accessibilityRole="radiogroup">
              {PAYOUT_DESTINATIONS.map(option => {
                const isSelected = option === destination;
                const { label } = PAYOUT_DESTINATION_GUIDES[option];
                return (
                  <TouchableOpacity
                    key={option}
                    style={[styles.chip, isSelected && styles.chipSelected]}
                    onPress={() => selectDestination(option)}
                    activeOpacity={0.8}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: isSelected }}
                    accessibilityLabel={label}
                  >
                    <Text style={[styles.chipText, isSelected && styles.chipTextSelected]}>{label}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            {guide.steps.map((step, index) => (
              <View
                key={step}
                style={styles.step}
                accessible
                accessibilityLabel={`Step ${index + 1} of ${guide.steps.length}. ${step}`}
              >
                <View style={styles.stepNumber}>
                  <Text style={styles.stepNumberText}>{index + 1}</Text>
                </View>
                <Text style={styles.stepText}>{step}</Text>
              </View>
            ))}

            {guide.note ? <Text style={styles.note}>{guide.note}</Text> : null}
            <Text style={styles.footer}>{PAYOUT_DESTINATION_HELP_COPY.footer}</Text>
          </ScrollView>

          <TouchableOpacity
            style={styles.doneButton}
            onPress={onClose}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel={PAYOUT_DESTINATION_HELP_COPY.done}
          >
            <Text style={styles.doneButtonText}>{PAYOUT_DESTINATION_HELP_COPY.done}</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

type PayoutDestinationHelpLinkProps = {
  theme: AppTheme;
  onPress: () => void;
  /** Outer spacing, which differs between the two screens. */
  style?: StyleProp<ViewStyle>;
};

export function PayoutDestinationHelpLink({ theme, onPress, style }: PayoutDestinationHelpLinkProps) {
  const styles = useMemo(() => makeStyles(theme), [theme]);
  return (
    <TouchableOpacity
      style={[styles.link, style]}
      onPress={onPress}
      activeOpacity={0.8}
      accessibilityRole="button"
      accessibilityLabel={PAYOUT_DESTINATION_HELP_COPY.link}
      accessibilityHint={PAYOUT_DESTINATION_HELP_COPY.linkHint}
    >
      <MaterialIcons name="help-outline" size={20} color={theme.textSecondary} />
      <Text style={styles.linkText}>{PAYOUT_DESTINATION_HELP_COPY.link}</Text>
      <MaterialIcons name="chevron-right" size={22} color={theme.textSecondary} />
    </TouchableOpacity>
  );
}

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    root: { flex: 1, justifyContent: 'flex-end' },
    // Black in both themes, like every other scrim (components/ui/app-modal.tsx).
    scrim: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.5)' },
    sheet: {
      maxHeight: '88%',
      backgroundColor: t.surface,
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: t.border,
      paddingHorizontal: 20,
      paddingTop: 12,
    },
    grabber: {
      alignSelf: 'center',
      width: 40,
      height: 4,
      borderRadius: 2,
      backgroundColor: t.border,
    },
    // Only as tall as its content, and scrolls once large text outgrows the sheet.
    scroll: { flexGrow: 0, marginTop: 16 },
    title: { ...t.textStyles.title, color: t.text },
    body: { ...t.textStyles.body, marginTop: 8, color: t.textSecondary },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 16, marginBottom: 4 },
    chip: {
      minHeight: 44,
      justifyContent: 'center',
      paddingHorizontal: 16,
      borderRadius: t.radius.full,
      borderWidth: 1,
      borderColor: t.border,
      backgroundColor: t.surfaceSecondary,
    },
    chipSelected: { borderColor: t.primary, backgroundColor: t.primaryTint },
    chipText: { ...t.textStyles.label, color: t.text },
    chipTextSelected: { color: t.primaryLight },
    step: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, marginTop: 14 },
    stepNumber: {
      minWidth: 24,
      minHeight: 24,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: t.surfaceSecondary,
    },
    stepNumberText: { ...t.textStyles.label, color: t.text },
    stepText: { ...t.textStyles.body, flex: 1, color: t.text },
    note: { ...t.textStyles.label, marginTop: 16, color: t.text },
    footer: { ...t.textStyles.caption, marginTop: 12, color: t.textSecondary },
    doneButton: {
      marginTop: 16,
      minHeight: 52,
      borderRadius: t.radius.full,
      backgroundColor: t.primary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    doneButtonText: { ...t.textStyles.headline, color: t.onPrimary },
    link: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 48,
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: t.radius.lg,
      backgroundColor: t.surfaceSecondary,
    },
    linkText: { ...t.textStyles.label, flex: 1, color: t.text },
  });
}
