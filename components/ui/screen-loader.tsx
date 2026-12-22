/**
 * Full-screen wait for a moment with no layout to preview: the launch path
 * (root gate → tabs guard → tab shell), permission checks, hand-offs between
 * routes. A screen whose content has a known shape uses a skeleton instead.
 *
 * Every caller shares one page colour and one mark in one place, so a hand-off
 * between two of them is invisible. Timing is in hooks/useLoadingFeedback.ts:
 * a short wait shows only the calm page colour.
 *
 * The mark is Bounty's crosshair with a ring pinging out of it, the same sign
 * of waiting the launch screen uses (components/launch/launch-screen.tsx). It
 * is small and still; only the ring moves. Reduce Motion swaps the ping for a
 * gentle fade in place.
 */
import React, { useEffect, useRef } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';
import { useAccessibleAnimation } from '../../hooks/use-accessible-animation';
import { useLoaderReveal, useSlowLoading } from '../../hooks/useLoadingFeedback';
import { duration, easeOut } from '../../lib/motion';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import { SLOW_LOADING_TEXT } from './loading';

const MARK = 44;
// The crosshair's proportions, measured off the logo
// (components/onboarding/FounderNoteCrosshair.tsx).
const RING = MARK * 0.72;
const RING_STROKE = MARK * 0.092;
const ARM_THICK = MARK * 0.088;
const ARM_LEN = MARK / 2 - MARK * 0.132;
const PING_SCALE = 2;

function CrosshairPulse({ color }: { color: string }) {
  const clock = useRef(new Animated.Value(0)).current;
  const { prefersReducedMotion: reduceMotion } = useAccessibleAnimation();

  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(clock, {
        toValue: 1,
        duration: duration.shimmer,
        easing: easeOut,
        useNativeDriver: true,
      })
    );
    loop.start();
    return () => loop.stop();
  }, [clock]);

  return (
    <View style={styles.mark}>
      {reduceMotion ? null : (
        <Animated.View
          style={[
            styles.ring,
            styles.ping,
            {
              borderColor: color,
              opacity: clock.interpolate({ inputRange: [0, 1], outputRange: [0.4, 0] }),
              transform: [
                { scale: clock.interpolate({ inputRange: [0, 1], outputRange: [1, PING_SCALE] }) },
              ],
            },
          ]}
        />
      )}
      <Animated.View
        style={[
          styles.mark,
          reduceMotion && {
            opacity: clock.interpolate({ inputRange: [0, 0.5, 1], outputRange: [1, 0.5, 1] }),
          },
        ]}
      >
        <View style={[styles.ring, { borderColor: color }]} />
        <View style={[styles.arm, styles.armTop, { backgroundColor: color }]} />
        <View style={[styles.arm, styles.armBottom, { backgroundColor: color }]} />
        <View style={[styles.arm, styles.armLeft, { backgroundColor: color }]} />
        <View style={[styles.arm, styles.armRight, { backgroundColor: color }]} />
      </Animated.View>
    </View>
  );
}

interface ScreenLoaderProps {
  /** Shown under the mark. Optional; existing screens pass their own copy. */
  label?: string;
}

export function ScreenLoader({ label }: ScreenLoaderProps) {
  const { theme } = useAppThemeContext();
  const reveal = useLoaderReveal();
  const slow = useSlowLoading();
  const spoken = label ?? 'Loading';

  return (
    <View
      style={[styles.container, { backgroundColor: theme.background }]}
      accessibilityRole="progressbar"
      accessibilityLabel={slow ? `${spoken}. ${SLOW_LOADING_TEXT}` : spoken}
    >
      <Animated.View style={[styles.content, { opacity: reveal }]}>
        <CrosshairPulse color={theme.primary} />
        {label ? <Text style={[styles.label, { color: theme.textSecondary }]}>{label}</Text> : null}
      </Animated.View>
      {/* Out of the flow, so saying it doesn't nudge the mark. */}
      {slow ? (
        <Text style={[styles.slow, { color: theme.textSecondary }]}>{SLOW_LOADING_TEXT}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  content: { alignItems: 'center' },
  label: { marginTop: 24, fontSize: 15 },
  slow: { position: 'absolute', top: '62%', left: 32, right: 32, fontSize: 14, textAlign: 'center' },
  mark: { width: MARK, height: MARK, alignItems: 'center', justifyContent: 'center' },
  ring: { width: RING, height: RING, borderRadius: RING / 2, borderWidth: RING_STROKE },
  ping: { position: 'absolute', borderWidth: 1.5 },
  arm: { position: 'absolute' },
  armTop: { top: 0, width: ARM_THICK, height: ARM_LEN, left: (MARK - ARM_THICK) / 2 },
  armBottom: { bottom: 0, width: ARM_THICK, height: ARM_LEN, left: (MARK - ARM_THICK) / 2 },
  armLeft: { left: 0, height: ARM_THICK, width: ARM_LEN, top: (MARK - ARM_THICK) / 2 },
  armRight: { right: 0, height: ARM_THICK, width: ARM_LEN, top: (MARK - ARM_THICK) / 2 },
});
