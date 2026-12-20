/**
 * The loading pieces that aren't a full screen (ScreenLoader) or a placeholder
 * shape (Skeleton). Which one to use is in docs/MOTION_SYSTEM.md, "Loading".
 *
 *   LoadingRegion  wraps a skeleton: timing, one spoken label, the slow note
 *   BusyLabel      what a button shows while its action runs: spinner + words
 *   InlineLoader   a small spinner with optional words, for one part of a screen
 */
import React from 'react';
import {
  ActivityIndicator,
  Animated,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { useLoaderReveal, useSlowLoading } from '../../hooks/useLoadingFeedback';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';

export const SLOW_LOADING_TEXT = 'Still loading. Your connection may be slow.';

/**
 * Everything a skeleton needs around it. Screen readers get one "Loading …"
 * instead of a screen of unlabelled boxes, the blocks fade in only if the wait
 * is noticeable, and a long wait says so instead of shimmering in silence.
 */
export function LoadingRegion({
  label = 'Loading',
  children,
  style,
  testID,
}: {
  /** Spoken, never drawn: "Loading bounties". */
  label?: string;
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const { theme } = useAppThemeContext();
  const reveal = useLoaderReveal();
  const slow = useSlowLoading();

  return (
    <View
      style={style}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={slow ? `${label}. ${SLOW_LOADING_TEXT}` : label}
      accessibilityState={{ busy: true }}
      accessibilityLiveRegion="polite"
      testID={testID}
    >
      <Animated.View
        style={[styles.fill, { opacity: reveal }]}
        // A placeholder must never take a tap meant for real content.
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        {children}
      </Animated.View>
      {slow ? (
        // Floats, so saying it moves nothing.
        <View style={styles.slowWrap} pointerEvents="none">
          <View style={[styles.slowPill, { backgroundColor: theme.surface, borderColor: theme.border }]}>
            <Text style={[styles.slowText, { color: theme.text }]}>{SLOW_LOADING_TEXT}</Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}

/**
 * A button's content while its action runs. Say what is happening ("Sending
 * offer…"), and keep the button disabled: this only draws the state.
 */
export function BusyLabel({
  label,
  color,
  textStyle,
}: {
  label: string;
  color: string;
  textStyle?: StyleProp<TextStyle>;
}) {
  return (
    <View style={styles.row}>
      <ActivityIndicator size="small" color={color} />
      <Text style={[textStyle, { color }]} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

/** One part of a screen is loading and has no shape worth previewing. */
export function InlineLoader({
  label,
  style,
}: {
  label?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const { theme } = useAppThemeContext();
  const reveal = useLoaderReveal();
  return (
    <Animated.View
      style={[styles.row, styles.inline, { opacity: reveal }, style]}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label ?? 'Loading'}
    >
      <ActivityIndicator size="small" color={theme.primary} />
      {label ? <Text style={[styles.inlineText, { color: theme.textSecondary }]}>{label}</Text> : null}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  fill: { flexGrow: 1 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  inline: { paddingVertical: 16 },
  inlineText: { fontSize: 14 },
  slowWrap: { position: 'absolute', top: 12, left: 16, right: 16, alignItems: 'center' },
  slowPill: { borderRadius: 999, borderWidth: 1, paddingHorizontal: 16, paddingVertical: 10 },
  slowText: { fontSize: 14, fontWeight: '600', textAlign: 'center' },
});
