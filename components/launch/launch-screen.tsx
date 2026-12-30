/**
 * The in-app half of the launch experience.
 *
 * Cold start runs: native splash → this screen → the first real screen.
 *
 * 1. The native splash (app.json `expo-splash-screen`) is held by
 *    lib/launch/native-splash.ts from index.js on.
 * 2. This screen mounts above the whole app as an exact copy of the native
 *    splash: same colour (lib/launch/launch-palette.ts), same mark file, same
 *    size, centred on the same window. Once its mark has painted it hides
 *    the native splash, so that hand-off cannot be seen.
 * 3. The app mounts underneath: auth restore, routing, fonts. If that takes
 *    longer than LAUNCH_PREPARING_DELAY_MS, a single faint ring pings out of
 *    the crosshair — the only sign of waiting, never a spinner.
 * 4. When the first real screen reports in (lib/launch/launch-state.ts) and
 *    the fonts are loaded, this screen fades away over it and unmounts. A
 *    fast launch goes straight from 2 to 4 without the ring.
 *
 * Never longer than LAUNCH_MAX_HOLD_MS: a missing signal makes it leave late,
 * never strands it. The one exception is a new install fetching the latest
 * update (lib/launch/first-launch-update.ts, which has its own limit): the cap
 * starts after that, and a line of text says what the wait is for. Reduce Motion drops the ring and the zoom; the exit is a
 * plain cross-fade. Native only, and once per JS runtime: a warm start (or an
 * Android activity recreated in a live runtime) never shows it again.
 */
import { StatusBar } from 'expo-status-bar';
import React, { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Image, StyleSheet } from 'react-native';
import { useFirstLaunchUpdatePending } from '../../lib/launch/first-launch-update';
import {
  currentLaunchScheme,
  LAUNCH_MARK_IMAGES,
  LAUNCH_MARK_SIZE,
  LAUNCH_MARK_SPAN,
  LAUNCH_PALETTE,
  type LaunchScheme,
} from '../../lib/launch/launch-palette';
import {
  hasLaunchScreenFinished,
  isLaunchScreenEnabled,
  markLaunchScreenFinished,
  useLaunchReadyReason,
} from '../../lib/launch/launch-state';
import { hideNativeSplash } from '../../lib/launch/native-splash';
import { duration, easeOut } from '../../lib/motion';
import { LaunchUpdateStatus } from './launch-update-status';

/** Hard cap on how long the launch screen may cover the app. */
export const LAUNCH_MAX_HOLD_MS = 6000;
/** A launch shorter than this never shows the waiting ring. */
export const LAUNCH_PREPARING_DELAY_MS = 700;
/** Hide the native splash even if the mark never reports loaded. */
export const NATIVE_SPLASH_FALLBACK_MS = 1200;

const EXIT_MS = duration.screen;
const EXIT_MS_REDUCED = duration.exit;
const EXIT_MARK_SCALE = 1.06;

// The ping starts on the crosshair's own ring (72% of the mark's span,
// measured off the logo — see components/onboarding/FounderNoteCrosshair.tsx)
// and travels outward once.
const RING_DIAMETER = Math.round(LAUNCH_MARK_SPAN * 0.72);
const RING_STROKE = 1.5;
const RING_SCALE_TO = 2.4;
const RING_OPACITY_FROM = 0.4;
const RING_PING_MS = 1600;
const RING_PAUSE_MS = 500;

export interface LaunchScreenProps {
  /** The app's fonts are loaded (or failed to load), so no text will re-flow under the fade. */
  fontsReady: boolean;
}

export function LaunchScreen({ fontsReady }: LaunchScreenProps) {
  // Decided once at mount; a later remount in the same runtime renders nothing.
  const [show] = useState(() => isLaunchScreenEnabled() && !hasLaunchScreenFinished());
  if (!show) return null;
  return <LaunchScreenOverlay fontsReady={fontsReady} />;
}

function nextFrames(count: number, callback: () => void): () => void {
  let handle: number | null = null;
  let remaining = count;
  const step = () => {
    remaining -= 1;
    if (remaining <= 0) {
      handle = null;
      callback();
      return;
    }
    handle = requestAnimationFrame(step);
  };
  handle = requestAnimationFrame(step);
  return () => {
    if (handle !== null) cancelAnimationFrame(handle);
  };
}

function LaunchScreenOverlay({ fontsReady }: LaunchScreenProps) {
  // The native splash follows the phone's scheme, so this copy must too —
  // not the in-app Light/Dark preference, which is applied underneath.
  const [scheme] = useState<LaunchScheme>(currentLaunchScheme);
  const colors = LAUNCH_PALETTE[scheme];

  const readyReason = useLaunchReadyReason();
  const updating = useFirstLaunchUpdatePending();
  const [nativeHidden, setNativeHidden] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [exiting, setExiting] = useState(false);
  const [gone, setGone] = useState(false);
  const reduceMotionRef = useRef(false);
  const [reduceMotion, setReduceMotion] = useState(false);

  const opacity = useRef(new Animated.Value(1)).current;
  const markScale = useRef(new Animated.Value(1)).current;
  const ringScale = useRef(new Animated.Value(1)).current;
  const ringOpacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled?.()
      .then(enabled => {
        if (!alive) return;
        reduceMotionRef.current = enabled;
        setReduceMotion(enabled);
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener?.('reduceMotionChanged', enabled => {
      reduceMotionRef.current = enabled;
      setReduceMotion(enabled);
    });
    return () => {
      alive = false;
      sub?.remove?.();
    };
  }, []);

  // Step 2: once this copy has painted, let the native splash go.
  const handedOffRef = useRef(false);
  const cancelHandoffFramesRef = useRef<(() => void) | null>(null);
  const handOff = React.useCallback(() => {
    if (handedOffRef.current) return;
    handedOffRef.current = true;
    // Two frames: the decoded mark is drawn before the native view lifts.
    cancelHandoffFramesRef.current = nextFrames(2, () => {
      hideNativeSplash();
      setNativeHidden(true);
    });
  }, []);

  useEffect(() => {
    const fallback = setTimeout(handOff, NATIVE_SPLASH_FALLBACK_MS);
    const preparingTimer = setTimeout(() => setPreparing(true), LAUNCH_PREPARING_DELAY_MS);
    return () => {
      clearTimeout(fallback);
      clearTimeout(preparingTimer);
      cancelHandoffFramesRef.current?.();
    };
  }, [handOff]);

  useEffect(() => {
    if (updating) return undefined;
    const cap = setTimeout(() => setTimedOut(true), LAUNCH_MAX_HOLD_MS);
    return () => clearTimeout(cap);
  }, [updating]);

  // Step 3: the waiting ring, only on a slow launch and never under Reduce Motion.
  const showRing = preparing && !exiting && !reduceMotion;
  useEffect(() => {
    if (!showRing) return undefined;
    let alive = true;
    let pause: ReturnType<typeof setTimeout> | null = null;
    let running: Animated.CompositeAnimation | null = null;
    const ping = () => {
      if (!alive) return;
      ringScale.setValue(1);
      ringOpacity.setValue(RING_OPACITY_FROM);
      running = Animated.parallel([
        Animated.timing(ringScale, {
          toValue: RING_SCALE_TO,
          duration: RING_PING_MS,
          easing: easeOut,
          useNativeDriver: true,
        }),
        Animated.timing(ringOpacity, {
          toValue: 0,
          duration: RING_PING_MS,
          easing: easeOut,
          useNativeDriver: true,
        }),
      ]);
      running.start(({ finished }) => {
        if (finished && alive) pause = setTimeout(ping, RING_PAUSE_MS);
      });
    };
    ping();
    return () => {
      alive = false;
      if (pause) clearTimeout(pause);
      running?.stop();
      ringOpacity.setValue(0);
    };
  }, [showRing, ringScale, ringOpacity]);

  // Step 4: leave once the first real screen is up and fonts are in (or the cap hits).
  const canExit = nativeHidden && ((readyReason !== null && fontsReady) || timedOut);
  useEffect(() => {
    if (!canExit || exiting) return undefined;
    // Let the destination's first frame commit before revealing it.
    return nextFrames(2, () => setExiting(true));
  }, [canExit, exiting]);

  useEffect(() => {
    if (!exiting) return undefined;
    const reduced = reduceMotionRef.current;
    const animations = [
      Animated.timing(opacity, {
        toValue: 0,
        duration: reduced ? EXIT_MS_REDUCED : EXIT_MS,
        easing: easeOut,
        useNativeDriver: true,
      }),
    ];
    if (!reduced) {
      animations.push(
        Animated.timing(markScale, {
          toValue: EXIT_MARK_SCALE,
          duration: EXIT_MS,
          easing: easeOut,
          useNativeDriver: true,
        })
      );
    }
    const exit = Animated.parallel(animations);
    exit.start(() => {
      markLaunchScreenFinished();
      setGone(true);
    });
    return () => exit.stop();
  }, [exiting, opacity, markScale]);

  if (gone) return null;

  return (
    <Animated.View
      testID="launch-screen"
      pointerEvents={exiting ? 'none' : 'auto'}
      style={[styles.cover, { backgroundColor: colors.background, opacity }]}
      accessible={!exiting}
      accessibilityLabel={updating ? 'Getting the latest version of Bounty' : 'Opening Bounty'}
      accessibilityViewIsModal={!exiting}
      accessibilityElementsHidden={exiting}
      importantForAccessibility={exiting ? 'no-hide-descendants' : 'yes'}
    >
      <StatusBar style="light" />
      <Animated.View
        testID="launch-screen-ring"
        pointerEvents="none"
        style={[
          styles.ring,
          {
            borderColor: colors.mark,
            opacity: ringOpacity,
            transform: [{ scale: ringScale }],
          },
        ]}
      />
      <Animated.View style={{ transform: [{ scale: markScale }] }}>
        <Image
          testID="launch-screen-mark"
          source={LAUNCH_MARK_IMAGES[scheme]}
          style={styles.mark}
          resizeMode="contain"
          // Android fades images in by default; this must be on screen at once.
          fadeDuration={0}
          onLoad={handOff}
          onError={handOff}
        />
      </Animated.View>
      {updating && preparing && fontsReady ? (
        <LaunchUpdateStatus color={colors.mark} />
      ) : null}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  cover: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 1000,
    alignItems: 'center',
    justifyContent: 'center',
  },
  mark: {
    width: LAUNCH_MARK_SIZE,
    height: LAUNCH_MARK_SIZE,
  },
  ring: {
    position: 'absolute',
    width: RING_DIAMETER,
    height: RING_DIAMETER,
    borderRadius: RING_DIAMETER / 2,
    borderWidth: RING_STROKE,
  },
});

export default LaunchScreen;
