/**
 * The shared timing behind every loading state (docs/MOTION_SYSTEM.md,
 * "Loading"). One place decides when a loader may appear and when it starts
 * explaining itself, so a spinner and a skeleton behave alike.
 *
 * There is deliberately no minimum display time. The delay already stops a
 * fast load from flashing a loader, and holding one on screen after the
 * content is ready would be a fake wait.
 */
import { useEffect, useRef, useState } from 'react';
import { Animated, Platform } from 'react-native';
import { duration, easeOut, loadingThreshold } from '../lib/motion';

/**
 * Opacity for a loader that is mounted only while loading. It keeps its space
 * from the first frame, stays invisible for `duration.loaderDelay`, then fades
 * up, so a load shorter than that never flashes one.
 *
 * On web it is visible at once: the static export prerenders loaders as HTML
 * that is on screen while the bundle downloads, and an animation can't start
 * before that bundle runs.
 */
export function useLoaderReveal(): Animated.Value {
  const revealAtOnce = Platform.OS === 'web';
  const reveal = useRef(new Animated.Value(revealAtOnce ? 1 : 0)).current;

  useEffect(() => {
    if (revealAtOnce) return;
    const anim = Animated.timing(reveal, {
      toValue: 1,
      delay: duration.loaderDelay,
      duration: duration.base,
      easing: easeOut,
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
  }, [reveal, revealAtOnce]);

  return reveal;
}

/** True once `active` has been on for `afterMs` without a break. */
export function useSlowLoading(active = true, afterMs: number = loadingThreshold.slow): boolean {
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    if (!active) {
      setSlow(false);
      return;
    }
    const timer = setTimeout(() => setSlow(true), afterMs);
    return () => clearTimeout(timer);
  }, [active, afterMs]);

  return active && slow;
}
