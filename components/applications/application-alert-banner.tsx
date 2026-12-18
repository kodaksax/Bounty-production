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
import { BlurView } from 'expo-blur';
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
import { SPACING } from '../../lib/constants/accessibility';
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
import { getValidAvatarUrl } from '../../lib/utils/avatar-utils';
import { useApplicationAlerts } from '../../lib/applications/application-alerts-context';
import {
  CARD_ACCENT,
  CARD_ACCENT_TEXT,
  makeCardPalette,
  type CardPalette,
} from '../my-bounty-card-palette';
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
  // Dressed like the "my bounties" card it often sits over on Home.
  const palette = useMemo(() => makeCardPalette(theme), [theme]);
  const s = useMemo(() => makeStyles(palette, theme.primary), [palette, theme.primary]);
  const { prefersReducedMotion } = useAccessibleAnimation();

  // What is drawn. Lags `alert` so the banner keeps its words while leaving.
  const [shown, setShown] = useState<ApplicationAlert | null>(null);
  // Tracked here rather than through Pressable's style function: NativeWind's
  // css-interop wraps Pressable and drops a function `style`, which threw away
  // the whole row layout and left everything stacked against the left edge.
  const [pressed, setPressed] = useState(false);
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
        <View style={s.glass}>
          <BlurView
            pointerEvents="none"
            intensity={40}
            tint={palette.blurTint}
            style={StyleSheet.absoluteFill}
          />
          {/* Pressable carries no layout of its own (see `pressed` above): these
              Views do the row, the padding and the spacing. */}
          <View style={s.mainWrap}>
            <Pressable
              onPress={open}
              // Never leaves from under a finger that is already down.
              onPressIn={() => {
                setPressed(true);
                stopTimer();
              }}
              onPressOut={() => {
                setPressed(false);
                if (ready) startTimer();
              }}
              accessibilityRole="button"
              accessibilityLabel={`${spoken(content)} ${content.action}`}
              testID="application-alert-open"
            >
              <View style={pressed ? [s.main, s.pressed] : s.main}>
                <View style={s.avatar}>
                  {avatar ? (
                    <ExpoImage
                      source={{ uri: avatar }}
                      style={StyleSheet.absoluteFill}
                      contentFit="cover"
                    />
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
                  <Text style={s.title} numberOfLines={1} maxFontSizeMultiplier={1.3}>
                    {content.title}
                  </Text>
                  <Text style={s.body} numberOfLines={2} maxFontSizeMultiplier={1.3}>
                    {content.body}
                  </Text>
                  {content.detail ? (
                    <Text style={s.detail} numberOfLines={1} maxFontSizeMultiplier={1.3}>
                      {content.detail}
                    </Text>
                  ) : null}
                </ChangeFade>
                <View style={s.action}>
                  <Text style={s.actionText} numberOfLines={1} maxFontSizeMultiplier={1.2}>
                    {content.action}
                  </Text>
                </View>
              </View>
            </Pressable>
          </View>
          <View style={s.closeWrap}>
            <Pressable
              onPress={() => {
                if (ready) dismissAlert();
              }}
              hitSlop={{ right: 12 }}
              accessibilityRole="button"
              accessibilityLabel="Dismiss"
              testID="application-alert-dismiss"
            >
              <View style={s.close}>
                <MaterialIcons name="close" size={18} color={palette.muted} />
              </View>
            </Pressable>
          </View>
        </View>
      </Animated.View>
    </View>
  );
}

function makeStyles(p: CardPalette, brand: string) {
  // Type and color follow the "my bounties" card (components/my-bounty-progress-banner.tsx):
  // 17/700 headline, 13/500 muted subtitle, the bright green pill, frosted glass.
  return StyleSheet.create({
    host: {
      position: 'absolute',
      // Same inset as the "my bounties" card, so the two line up.
      left: SPACING.SCREEN_HORIZONTAL,
      right: SPACING.SCREEN_HORIZONTAL,
      alignItems: 'center',
      // Under the toast host (1000): a failure the poster just caused comes first.
      zIndex: 990,
      elevation: 990,
    },
    // Carries the shadow; the glass inside clips the blur to the corners.
    card: {
      width: '100%',
      maxWidth: 520,
      borderRadius: 24,
      shadowColor: '#000',
      shadowOpacity: 0.18,
      shadowRadius: 16,
      shadowOffset: { width: 0, height: 6 },
    },
    glass: {
      flexDirection: 'row',
      alignItems: 'center',
      borderRadius: 24,
      overflow: 'hidden',
      backgroundColor: p.bg,
      borderWidth: 1,
      borderColor: p.border,
    },
    mainWrap: { flex: 1 },
    closeWrap: { alignSelf: 'stretch' },
    main: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingVertical: 14,
      paddingLeft: 16,
    },
    pressed: { opacity: 0.85 },
    avatar: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: brand,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
    },
    initial: { color: '#ffffff', fontSize: 17, fontWeight: '700' },
    words: { flex: 1, minWidth: 0 },
    title: { color: p.text, fontSize: 17, fontWeight: '700' },
    body: { color: p.muted, fontSize: 13, lineHeight: 18, fontWeight: '500', marginTop: 2 },
    detail: { color: p.text, fontSize: 13, lineHeight: 18, fontWeight: '600', marginTop: 1 },
    action: {
      justifyContent: 'center',
      paddingHorizontal: 14,
      paddingVertical: 6,
      borderRadius: 999,
      backgroundColor: CARD_ACCENT,
    },
    actionText: { color: CARD_ACCENT_TEXT, fontSize: 15, fontWeight: '800' },
    close: {
      width: 40,
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
    },
  });
}
