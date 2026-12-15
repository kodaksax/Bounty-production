/**
 * Motion for data that changes while someone is looking at it. Presentation
 * only: nothing here decides what is on the board. See docs/MOTION_SYSTEM.md,
 * "Live data".
 *
 * RN Animated on the native driver (opacity and translate only), like the cards
 * these wrap. Nothing loops, and a card at rest runs no animation.
 */
import * as React from 'react';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Animated,
  StyleSheet,
  View,
  type StyleProp,
  type TextProps,
  type ViewStyle,
} from 'react-native';
import { distance, duration, easeIn, easeOut } from '../../lib/motion';

/** The accent for live changes: #18a772. */
const LIVE_GREEN = '24, 167, 114';

/**
 * Why a card should move. One object per occurrence, marked `played` the first
 * time a card runs it, so a list recycling or re-rendering the card, or the
 * same event arriving twice, never replays it.
 *
 * - settle:  part of the board's first load. Fades in, no accent.
 * - new:     just posted. Fades in, then the accent fades away.
 * - updated: something on the card changed. Accent only; the card stays put.
 * - fields:  the words changed but nobody edited the bounty (its poster took a
 *            new name). No accent.
 */
export interface LiveCue {
  kind: 'settle' | 'new' | 'updated' | 'fields';
  at: number;
  played: boolean;
}

/** A row first drawn later than this (scrolled to) wasn't part of the board's opening. */
const SETTLE_WINDOW_MS = 600;

/** Words that change this long after their card's cue weren't part of that edit. */
const FIELD_WINDOW_MS = 3000;

/** The cue of the card around a field; undefined outside a LiveCard. */
const CardCue = createContext<LiveCue | null | undefined>(undefined);

const isDue = (cue: LiveCue | undefined): cue is LiveCue =>
  !!cue && !cue.played && (cue.kind !== 'settle' || Date.now() - cue.at < SETTLE_WINDOW_MS);

const enters = (cue: LiveCue) => cue.kind === 'settle' || cue.kind === 'new';

export const liveCue = (kind: LiveCue['kind']): LiveCue => ({
  kind,
  at: Date.now(),
  played: false,
});

export function LiveCard({
  cue,
  reduceMotion,
  accentStyle,
  style,
  children,
}: {
  cue?: LiveCue;
  /** Keeps the fades and drops the movement. */
  reduceMotion: boolean;
  /** Shapes the accent to the card it covers (radius, inset). */
  accentStyle?: StyleProp<ViewStyle>;
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}) {
  // Starts hidden on the very first frame, so an arriving card can't flash.
  const [enter] = useState(
    () => new Animated.Value(isDue(cue) && enters(cue) ? 0 : 1)
  );
  const [accent] = useState(() => new Animated.Value(0));
  const [accentOn, setAccentOn] = useState(false);

  useLayoutEffect(() => {
    if (!isDue(cue)) return;
    cue.played = true;
    const steps: Animated.CompositeAnimation[] = [];
    if (enters(cue)) {
      enter.setValue(0);
      steps.push(
        Animated.timing(enter, {
          toValue: 1,
          duration: duration.arrive,
          easing: easeOut,
          useNativeDriver: true,
        })
      );
    }
    if (cue.kind === 'new' || cue.kind === 'updated') {
      accent.setValue(cue.kind === 'new' ? 1 : 0.6);
      setAccentOn(true);
      steps.push(
        Animated.timing(accent, {
          toValue: 0,
          duration: duration.accent,
          easing: easeIn,
          useNativeDriver: true,
        })
      );
    }
    const running = Animated.parallel(steps);
    running.start(result => {
      if (result?.finished !== false) setAccentOn(false);
    });
    return () => {
      running.stop?.();
      // Interrupted (a newer cue, an unmount): never leave a card half faded.
      enter.setValue(1);
      accent.setValue(0);
    };
  }, [cue, enter, accent]);

  const translateY = enter.interpolate({
    inputRange: [0, 1],
    outputRange: [distance.content, 0],
  });

  // Always the same wrapper, cue or not: adding one later would remount the
  // card inside it.
  return (
    <Animated.View
      style={[style, { opacity: enter }, reduceMotion ? null : { transform: [{ translateY }] }]}
    >
      <CardCue.Provider value={cue ?? null}>{children}</CardCue.Provider>
      {accentOn ? (
        <Animated.View
          testID="live-accent"
          pointerEvents="none"
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[styles.accent, accentStyle, { opacity: accent }]}
        />
      ) : null}
    </Animated.View>
  );
}

/** Dips and returns when `value` changes, unless `still` says to leave it alone. */
function useChangeFade(value: unknown, still?: () => boolean) {
  const [opacity] = useState(() => new Animated.Value(1));
  const shown = useRef(value);
  // Before paint, so the new words never show at full strength and then dip.
  useLayoutEffect(() => {
    if (shown.current === value) return;
    shown.current = value;
    if (still?.()) return;
    opacity.setValue(0.3);
    const running = Animated.timing(opacity, {
      toValue: 1,
      duration: duration.base,
      easing: easeOut,
      useNativeDriver: true,
    });
    running.start();
    return () => {
      running.stop?.();
      opacity.setValue(1);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `still` is asked once per change
  }, [value, opacity]);
  return opacity;
}

/**
 * Dips and returns when `value` changes, so new words don't blink into place.
 * Same element, same size.
 */
export function ChangeFade({
  value,
  style,
  children,
}: {
  value: string | number | null | undefined;
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}) {
  const opacity = useChangeFade(value);
  return <Animated.View style={[style, { opacity }]}>{children}</Animated.View>;
}

/**
 * A Text whose words fade to their new value when a live edit changes them. It
 * takes the place of the Text it animates, so nothing around it can shift.
 *
 * On a board card it answers only to that card's cue: a distance that changes
 * because the viewer is walking, or a name that finished loading, just updates.
 */
export function LiveText({ style, children, ...props }: TextProps) {
  const cue = useContext(CardCue);
  const words = Array.isArray(children) ? children.join('') : children;
  const opacity = useChangeFade(
    words,
    () =>
      cue !== undefined &&
      !(
        (cue?.kind === 'updated' || cue?.kind === 'fields') &&
        Date.now() - cue.at < FIELD_WINDOW_MS
      )
  );
  return (
    <Animated.Text {...props} style={[style, { opacity }]}>
      {children}
    </Animated.Text>
  );
}

/** For a sheet opened from a card: its words follow their own changes, not the card's cue. */
export function LiveScope({ children }: { children: React.ReactNode }) {
  return <CardCue.Provider value={undefined}>{children}</CardCue.Provider>;
}

/** Floats over the list without taking space from it, and fades in. */
export function FloatingFade({
  style,
  children,
}: {
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}) {
  const [opacity] = useState(() => new Animated.Value(0));
  useEffect(() => {
    const running = Animated.timing(opacity, {
      toValue: 1,
      duration: duration.base,
      easing: easeOut,
      useNativeDriver: true,
    });
    running.start();
    return () => running.stop?.();
  }, [opacity]);
  return (
    <View style={[styles.floating, style]} pointerEvents="box-none">
      <Animated.View style={{ opacity }}>{children}</Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  accent: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderWidth: 1.5,
    borderColor: `rgba(${LIVE_GREEN}, 0.55)`,
    backgroundColor: `rgba(${LIVE_GREEN}, 0.10)`,
  },
  floating: { position: 'absolute', left: 0, right: 0, alignItems: 'center', zIndex: 10 },
});
