/**
 * "Jordan is interested in your bounty." Drops in over whatever the poster is
 * doing, says who and which bounty, and opens that person in one tap. Also
 * tells a hunter they were chosen.
 *
 * Mounted once at the root. It takes no space from the screen below and lets
 * touches around it through, so it never interrupts typing or scrolling. It
 * leaves by itself; the My jobs badge, the bounty's card and the notification
 * center keep the news until it is dealt with. What to say comes from
 * providers/application-alerts-provider.tsx.
 */
import { MaterialIcons } from '@expo/vector-icons';
import { Image as ExpoImage } from 'expo-image';
import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAccessibleAnimation } from '../../hooks/use-accessible-animation';
import {
  alertContent,
  type AlertContent,
  type ApplicationAlert,
} from '../../lib/applications/application-alerts';
import { hapticFeedback } from '../../lib/haptic-feedback';
import { useLaunchScreenVisible } from '../../lib/launch/launch-state';
import { distance, duration, easeIn, easeOut } from '../../lib/motion';
import { runNavigationPress } from '../../lib/navigation/navigation-guard';
import { capture as posthogCapture } from '../../lib/posthog';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { getValidAvatarUrl } from '../../lib/utils/avatar-utils';
import { useApplicationAlerts } from '../../lib/applications/application-alerts-context';
import { ChangeFade } from '../ui/live-motion';

/** Long enough to read two lines and reach the button. */
export const ALERT_VISIBLE_MS = 8000;
/** With a screen reader on, the banner has to be found before it can be used. */
const ALERT_VISIBLE_SCREEN_READER_MS = 20000;
/**
 * How long after timing out a tap still counts as a tap on the banner. It sits
 * over other things that open on tap (on Home, the poster's own job card), so a
 * finger already on its way would otherwise open the wrong job.
 */
export const LATE_TAP_MS = 800;
/** How far up, or how fast, a swipe has to go to send it away. */
const SWIPE_DISMISS_PT = 24;
const SWIPE_DISMISS_VELOCITY = 0.4;

const native = Platform.OS !== 'web';

/** The whole banner as one sentence, for a screen reader. */
const spoken = (c: AlertContent) => `${c.title}. ${c.body}${c.detail ? ` ${c.detail}.` : ''}`;

export function ApplicationAlertBanner() {
  const { alert, dismissAlert } = useApplicationAlerts();
  const launching = useLaunchScreenVisible();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const { prefersReducedMotion } = useAccessibleAnimation();

  // What is drawn. Lags `alert` so the banner keeps its words while leaving.
  const [shown, setShown] = useState<ApplicationAlert | null>(null);
  const progress = useRef(new Animated.Value(0)).current;
  const dragY = useRef(new Animated.Value(0)).current;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const screenReader = useRef(false);
  // It left by itself, as opposed to being sent away or dealt with. A ref: it is
  // only read on the render and effect that `alert` going away causes.
  const timedOut = useRef(false);

  useEffect(() => {
    // react-native-web always answers yes.
    if (!native) return;
    AccessibilityInfo.isScreenReaderEnabled?.()
      .then(on => {
        screenReader.current = on;
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener?.('screenReaderChanged', on => {
      screenReader.current = on;
    });
    return () => sub?.remove?.();
  }, []);

  const stopTimer = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);

  const startTimer = useCallback(() => {
    stopTimer();
    timer.current = setTimeout(
      () => {
        timedOut.current = true;
        dismissAlert();
      },
      screenReader.current ? ALERT_VISIBLE_SCREEN_READER_MS : ALERT_VISIBLE_MS
    );
  }, [dismissAlert, stopTimer]);

  const ready = launching ? null : alert;
  useEffect(() => {
    if (ready) {
      setShown(ready);
      timedOut.current = false;
      dragY.setValue(0);
      hapticFeedback.success();
      AccessibilityInfo.announceForAccessibility?.(spoken(alertContent(ready)));
      Animated.timing(progress, {
        toValue: 1,
        duration: duration.arrive,
        easing: easeOut,
        useNativeDriver: native,
      }).start();
      startTimer();
      return stopTimer;
    }
    Animated.timing(progress, {
      toValue: 0,
      duration: duration.exit,
      easing: easeIn,
      useNativeDriver: native,
    }).start(({ finished }) => {
      if (finished && !timedOut.current) setShown(null);
    });
    if (!timedOut.current) return;
    const gone = setTimeout(() => setShown(null), LATE_TAP_MS);
    return () => clearTimeout(gone);
  }, [ready, progress, dragY, startTimer, stopTimer]);

  const pan = useMemo(
    () =>
      PanResponder.create({
        // Taps belong to the buttons; only an upward drag is ours.
        onMoveShouldSetPanResponder: (_e, g) => g.dy < -6 && Math.abs(g.dy) > Math.abs(g.dx),
        onPanResponderGrant: stopTimer,
        onPanResponderMove: (_e, g) => dragY.setValue(Math.min(0, g.dy)),
        onPanResponderRelease: (_e, g) => {
          if (g.dy < -SWIPE_DISMISS_PT || g.vy < -SWIPE_DISMISS_VELOCITY) {
            dismissAlert();
            return;
          }
          Animated.timing(dragY, {
            toValue: 0,
            duration: duration.fast,
            easing: easeOut,
            useNativeDriver: native,
          }).start();
          startTimer();
        },
        onPanResponderTerminate: () => {
          dragY.setValue(0);
          startTimer();
        },
      }),
    [dismissAlert, dragY, startTimer, stopTimer]
  );

  if (!shown) return null;

  const content = alertContent(shown);
  const avatar = getValidAvatarUrl(content.person?.avatar);
  const initial = content.person?.name?.replace(/^@/, '').trim()[0]?.toUpperCase();

  const open = () =>
    runNavigationPress(() => {
      posthogCapture('application_alert_opened', {
        kind: shown.kind,
        people: shown.items.length,
        bounty_id: shown.items[0].bountyId,
      });
      // Only its own alert: by a late tap the next one may be up already.
      if (ready) dismissAlert();
      setShown(null);
      router.push(content.path as never);
    });

  return (
    <View pointerEvents="box-none" style={[s.host, { top: insets.top + 8 }]}>
      <Animated.View
        {...pan.panHandlers}
        pointerEvents={ready || timedOut.current ? 'auto' : 'none'}
        accessibilityElementsHidden={!ready}
        importantForAccessibility={ready ? 'auto' : 'no-hide-descendants'}
        style={[
          s.card,
          {
            opacity: progress,
            transform: [
              { translateY: dragY },
              {
                translateY: prefersReducedMotion
                  ? 0
                  : progress.interpolate({
                      inputRange: [0, 1],
                      outputRange: [-distance.route, 0],
                    }),
              },
            ],
          },
        ]}
        testID="application-alert"
      >
        <Pressable
          onPress={open}
          // Never leaves from under a finger that is already down.
          onPressIn={stopTimer}
          onPressOut={() => {
            if (ready) startTimer();
          }}
          style={({ pressed }) => [s.main, pressed && s.pressed]}
          accessibilityRole="button"
          accessibilityLabel={`${spoken(content)} ${content.action}`}
          testID="application-alert-open"
        >
          <View style={s.avatar}>
            {avatar ? (
              <ExpoImage source={{ uri: avatar }} style={StyleSheet.absoluteFill} contentFit="cover" />
            ) : initial ? (
              <Text style={s.initial} maxFontSizeMultiplier={1.2}>
                {initial}
              </Text>
            ) : (
              <MaterialIcons name="people" size={22} color={theme.onPrimary} />
            )}
          </View>
          {/* More people joining the same banner fades the words over, not the card. */}
          <ChangeFade value={`${content.title}|${content.body}`} style={s.words}>
            <Text style={s.title} maxFontSizeMultiplier={1.4}>
              {content.title}
            </Text>
            <Text style={s.body} numberOfLines={3} maxFontSizeMultiplier={1.4}>
              {content.body}
            </Text>
            {content.detail ? (
              <Text style={s.detail} numberOfLines={1} maxFontSizeMultiplier={1.4}>
                {content.detail}
              </Text>
            ) : null}
          </ChangeFade>
          <View style={s.action}>
            <Text style={s.actionText} maxFontSizeMultiplier={1.2}>
              {content.action}
            </Text>
          </View>
        </Pressable>
        <Pressable
          onPress={() => {
            if (ready) dismissAlert();
          }}
          style={s.close}
          hitSlop={{ right: 12 }}
          accessibilityRole="button"
          accessibilityLabel="Dismiss"
          testID="application-alert-dismiss"
        >
          <MaterialIcons name="close" size={18} color={theme.textSecondary} />
        </Pressable>
      </Animated.View>
    </View>
  );
}

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    host: {
      position: 'absolute',
      left: 12,
      right: 12,
      alignItems: 'center',
      // Under the toast host (1000): a failure the poster just caused comes first.
      zIndex: 990,
      elevation: 990,
    },
    card: {
      width: '100%',
      maxWidth: 520,
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: t.surface,
      borderRadius: 20,
      borderWidth: 1,
      borderColor: t.borderSubtle,
      ...t.shadows.lg,
    },
    main: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 12,
      paddingLeft: 12,
    },
    pressed: { opacity: 0.7 },
    avatar: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: t.primary,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
    },
    initial: { color: t.onPrimary, fontSize: 17, fontWeight: '800' },
    words: { flex: 1, gap: 1 },
    title: { color: t.successText, fontSize: 13, fontWeight: '800' },
    body: { color: t.text, fontSize: 14, lineHeight: 19, fontWeight: '600' },
    detail: { color: t.textSecondary, fontSize: 13, lineHeight: 18 },
    action: {
      minHeight: 36,
      justifyContent: 'center',
      paddingHorizontal: 12,
      borderRadius: 18,
      backgroundColor: t.primary,
    },
    actionText: { color: t.onPrimary, fontSize: 14, fontWeight: '800' },
    close: {
      width: 34,
      minHeight: 44,
      alignSelf: 'stretch',
      alignItems: 'center',
      justifyContent: 'center',
    },
  });
}
