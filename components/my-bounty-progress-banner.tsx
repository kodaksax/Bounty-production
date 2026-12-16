import { MaterialIcons } from '@expo/vector-icons';
import { BlurView } from 'expo-blur';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Easing,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Reanimated, {
  Easing as REasing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import type { Bounty } from '../lib/services/database.types';
import { SIZING, SPACING } from '../lib/constants/accessibility';
import { storage } from '../lib/storage';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';
import { useAccessibleAnimation } from '../hooks/use-accessible-animation';
import { useApplicationAlerts } from '../lib/applications/application-alerts-context';
import { ChangeFade, LiveCard, liveCue, type LiveCue } from './ui/live-motion';
import { useTabPager } from './ui/tab-pager';

// Where the viewer's own bounty sits in its lifecycle, as the poster sees it.
// 'review' is not a bounty status: it's an in_progress bounty whose latest
// completion submission is still pending (same rule My Postings uses for its
// "Review needed" badge).
export type BountyProgressStage = 'open' | 'in_progress' | 'review';

export type MyBountyProgressItem = { bounty: Bounty; stage: BountyProgressStage };

const STAGES: {
  key: BountyProgressStage;
  label: string;
  headline: string;
  icon: keyof typeof MaterialIcons.glyphMap;
}[] = [
  { key: 'open', label: 'Open', headline: 'Waiting for a hunter', icon: 'person-search' },
  {
    key: 'in_progress',
    label: 'In progress',
    headline: 'A hunter is on it',
    icon: 'directions-run',
  },
  { key: 'review', label: 'Needs review', headline: 'Ready for your review', icon: 'fact-check' },
];

// The reward pill keeps its own bright green in both modes.
const ACCENT = '#4ADE80';
const ACCENT_TEXT = '#052E16';

// Card colors. Frosted glass in both modes: the blur softens whatever feed
// content is behind, and `bg` is a fairly opaque tint on top of it so text
// stays easy to read however busy that content is. (On Android, where
// expo-blur doesn't blur by default, the tint alone is the background.)
type CardPalette = {
  bg: string;
  blurTint: 'dark' | 'light';
  border: string;
  text: string;
  muted: string;
  track: string;
  /** Faint marks: grab handle, upcoming stage dots, inactive page dots. */
  subtle: string;
  /** Active page dot, tab icon. */
  strong: string;
};

function makePalette(theme: AppTheme): CardPalette {
  if (theme.isDark) {
    return {
      bg: 'rgba(16,20,19,0.72)',
      blurTint: 'dark',
      border: 'rgba(255,255,255,0.12)',
      text: '#ffffff',
      muted: 'rgba(255,255,255,0.6)',
      track: 'rgba(255,255,255,0.14)',
      subtle: 'rgba(255,255,255,0.3)',
      strong: '#ffffff',
    };
  }
  return {
    bg: 'rgba(255,255,255,0.72)',
    blurTint: 'light',
    border: 'rgba(0,0,0,0.08)',
    text: theme.text,
    muted: theme.textSecondary,
    track: 'rgba(0,0,0,0.08)',
    subtle: 'rgba(0,0,0,0.2)',
    strong: theme.text,
  };
}

function useCardStyles() {
  const { theme } = useAppThemeContext();
  const palette = useMemo(() => makePalette(theme), [theme]);
  const styles = useMemo(() => makeStyles(palette), [palette]);
  return { theme, palette, styles };
}

const STAGE_RANK: Record<BountyProgressStage, number> = { open: 0, in_progress: 1, review: 2 };

/**
 * Card order: furthest-along stage first (Needs review, then In progress, then
 * Open), so what needs the poster's attention is the card they land on. Within
 * a stage, oldest posted first — it has been waiting the longest.
 */
export function sortByProgress(items: MyBountyProgressItem[]): MyBountyProgressItem[] {
  return [...items].sort((a, b) => {
    const byStage = STAGE_RANK[b.stage] - STAGE_RANK[a.stage];
    if (byStage !== 0) return byStage;
    return (
      new Date(a.bounty.created_at ?? 0).getTime() - new Date(b.bounty.created_at ?? 0).getTime()
    );
  });
}

type CarouselProps = {
  items: MyBountyProgressItem[];
  onPressItem: (bounty: Bounty) => void;
  /**
   * Draws the stashed tab with no background, so it blends into whatever
   * sits under the top edge (the grid feed's green banner). The expanded
   * cards are unaffected.
   */
  transparentTab?: boolean;
  /** Arrow/count color for a transparent tab; defaults to the card text. */
  tabContentColor?: string;
  /**
   * A bigger stashed tab with a "Your bounty/bounties" label, for layouts where the
   * small tab gets lost (the grid feed's busy green banner).
   */
  largeTab?: boolean;
  /**
   * Called whenever the tab appears or goes away (cards swiped off / brought
   * back), so the screen can make room for it under the top edge.
   */
  onTabVisibleChange?: (visible: boolean) => void;
  /**
   * Where the top edge is: the container's top plus this. Screens are
   * edge-to-edge, so a container that starts at the top of the display passes
   * the status-bar inset to keep the cards and the tab below it.
   */
  topInset?: number;
};

const STASHED_KEY = 'BE:bountyProgressStashed';

/** Height of the `largeTab` variant, for screens that make room for it. */
export const LARGE_TAB_HEIGHT = 32;
// How far up (as a share of the card's height) a drag has to travel, or how
// fast it has to be flicked, before letting go sends the card away.
const STASH_DISTANCE = 0.3;
// pt/s (gesture-handler reports velocity in points per second).
const STASH_VELOCITY = 600;
// Vertical travel before the drag claims the touch, and sideways travel that
// gives it up to the horizontal scrollers (the card pager, the tab pager).
const DRAG_ACTIVATE_Y = 10;
const DRAG_FAIL_X = 14;
// Every settle (back home, or back out) is a short ease-out with no
// overshoot: a spring here read as the card bouncing up and down.
const SETTLE = { duration: 180, easing: REasing.out(REasing.cubic) };
// Extra travel past the card's own height so its shadow clears the top too.
const OFFSCREEN_EXTRA = 24;

/**
 * Floating progress cards that hover over the top of the feed, like the Maps
 * walking banner over a phone's home screen. The feed underneath never moves.
 *
 * - Swipe sideways to page between bounties (one card per live bounty).
 * - Swipe up to send the cards off the top; a small tab stays hanging from
 *   the top edge so it's clear they're still there. Tap the tab, or pull it
 *   down, to bring them back. Remembered across launches.
 *
 * Render it as the last child of a `position: relative` container: it
 * positions itself absolutely over that container's top.
 */
export function MyBountyProgressCarousel({
  items,
  onPressItem,
  transparentTab = false,
  tabContentColor,
  largeTab = false,
  onTabVisibleChange,
  topInset = 0,
}: CarouselProps) {
  const { palette, styles } = useCardStyles();
  const { applicantsByBounty, newByBounty } = useApplicationAlerts();
  // Off the top of the display, not just the container: the cards start
  // `topInset` below it.
  const offscreenExtra = OFFSCREEN_EXTRA + topInset;
  const [width, setWidth] = useState(0);
  // Natural height of the card block; 0 until first measured.
  const [contentHeight, setContentHeight] = useState(0);
  const [stashed, setStashed] = useState(false);
  // Don't draw anything until the remembered stashed state is read, so a
  // stashed stack doesn't flash in on launch.
  const [hydrated, setHydrated] = useState(false);

  // Vertical offset of the cards: 0 = showing, hidden() = off the top. A
  // Reanimated shared value so the drag tracks the finger on the UI thread —
  // a busy JS thread (feed loading on a real device) can't make it lag.
  const drag = useSharedValue(0);
  const heightSV = useSharedValue(0);
  // A stack restored as stashed has no height to hide behind until the cards
  // are measured, so it stays invisible until then instead of flashing in.
  const concealed = stashed && contentHeight === 0;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const saved = await storage.getItem(STASHED_KEY);
        if (!cancelled && saved === 'true') setStashed(true);
      } catch {}
      if (!cancelled) setHydrated(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const tabVisible = hydrated && stashed;
  useEffect(() => {
    onTabVisibleChange?.(tabVisible);
  }, [tabVisible, onTabVisibleChange]);
  // The carousel unmounts when the last live bounty goes; the tab goes with it.
  useEffect(() => () => onTabVisibleChange?.(false), [onTabVisibleChange]);

  // Keep a stashed stack fully off screen if its height changes.
  useEffect(() => {
    if (stashed) drag.value = -(contentHeight + offscreenExtra);
  }, [stashed, contentHeight, drag, offscreenExtra]);

  // JS side of a stash/expand: state + the remembered preference. Stable, so
  // the gestures below are built once, never mid-drag.
  const onStashed = useCallback(() => {
    setStashed(true);
    storage.setItem(STASHED_KEY, 'true').catch?.(() => {});
  }, []);
  const onExpanded = useCallback(() => {
    setStashed(false);
    storage.setItem(STASHED_KEY, 'false').catch?.(() => {});
  }, []);

  // Screen-reader "Hide" action (the drag's stand-in).
  const stash = useCallback(() => {
    drag.value = withTiming(
      -(heightSV.value + offscreenExtra),
      { duration: 220, easing: REasing.out(REasing.cubic) },
      finished => {
        'worklet';
        if (finished) runOnJS(onStashed)();
      }
    );
  }, [drag, heightSV, onStashed, offscreenExtra]);

  const expand = useCallback(() => {
    onExpanded();
    drag.value = withTiming(0, SETTLE);
  }, [drag, onExpanded]);

  // ── Gestures ─────────────────────────────────────────────────────────
  // The tab shell's pager (app/tabs/bounty-app.tsx) is a native
  // UIScrollView/ViewPager. A JS PanResponder can't hold it off: the native
  // recognizer decides on the UI thread from the first few points, while the
  // responder only hears about the move a frame or more later over the
  // bridge. On a real device — a thumb's swipe up always drifts sideways and
  // the JS thread is busy — the pager won that race and slid to Wallet or
  // Post. (A simulator's mouse drag is perfectly straight, so it never did.)
  //
  // So these pans run in gesture-handler and *block* the pager (and the cards'
  // own horizontal pager): those wait until the pan fails, which it does as
  // soon as the finger travels DRAG_FAIL_X sideways first. Horizontal swipes
  // still page; vertical ones never leak into a tab change.
  const tabPagerGesture = useTabPager()?.gesture ?? null;
  const cardsScrollGesture = useMemo(() => Gesture.Native(), []);

  const cardsPan = useMemo(() => {
    const pan = Gesture.Pan()
      .activeOffsetY([-DRAG_ACTIVATE_Y, DRAG_ACTIVATE_Y])
      .failOffsetX([-DRAG_FAIL_X, DRAG_FAIL_X])
      .onUpdate(e => {
        'worklet';
        // Follows the finger up; never moves down past its resting place.
        drag.value = Math.min(0, e.translationY);
      })
      .onEnd(e => {
        'worklet';
        const height = heightSV.value;
        if (e.translationY < -height * STASH_DISTANCE || e.velocityY < -STASH_VELOCITY) {
          drag.value = withTiming(
            -(height + offscreenExtra),
            { duration: 220, easing: REasing.out(REasing.cubic) },
            finished => {
              'worklet';
              if (finished) runOnJS(onStashed)();
            }
          );
        } else {
          drag.value = withTiming(0, SETTLE);
        }
      })
      .onFinalize((_e, success) => {
        'worklet';
        if (!success) drag.value = withTiming(0, SETTLE);
      });
    return tabPagerGesture
      ? pan.blocksExternalGesture(tabPagerGesture, cardsScrollGesture)
      : pan.blocksExternalGesture(cardsScrollGesture);
  }, [drag, heightSV, onStashed, tabPagerGesture, cardsScrollGesture, offscreenExtra]);

  // Pulling the tab down draws the cards back in under the finger.
  const tabPan = useMemo(() => {
    const pan = Gesture.Pan()
      .activeOffsetY([-100000, 6])
      .failOffsetX([-DRAG_FAIL_X, DRAG_FAIL_X])
      .onUpdate(e => {
        'worklet';
        const hidden = -(heightSV.value + offscreenExtra);
        drag.value = Math.min(0, hidden + Math.max(0, e.translationY));
      })
      .onEnd(e => {
        'worklet';
        if (e.translationY > heightSV.value * STASH_DISTANCE || e.velocityY > STASH_VELOCITY) {
          runOnJS(onExpanded)();
          drag.value = withTiming(0, SETTLE);
        } else {
          drag.value = withTiming(-(heightSV.value + offscreenExtra), SETTLE);
        }
      })
      .onFinalize((_e, success) => {
        'worklet';
        if (!success) {
          drag.value = withTiming(-(heightSV.value + offscreenExtra), SETTLE);
        }
      });
    return tabPagerGesture ? pan.blocksExternalGesture(tabPagerGesture) : pan;
  }, [drag, heightSV, onExpanded, tabPagerGesture, offscreenExtra]);

  const cardsStyle = useAnimatedStyle(() => ({ transform: [{ translateY: drag.value }] }));

  const tabTextColor = transparentTab && tabContentColor ? { color: tabContentColor } : null;

  if (!hydrated) return null;

  return (
    <View
      style={[styles.overlay, topInset ? { top: topInset } : null]}
      pointerEvents="box-none"
      onLayout={e => setWidth(e.nativeEvent.layout.width)}
    >
      {stashed && (
        <GestureDetector gesture={tabPan}>
          <View style={styles.tabRow} pointerEvents="box-none">
            <TouchableOpacity
              style={[
                styles.tab,
                largeTab && styles.tabLarge,
                transparentTab && styles.tabTransparent,
              ]}
              activeOpacity={0.85}
              onPress={expand}
              hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
              accessibilityRole="button"
              accessibilityLabel={`Your bounty progress is hidden${
                items.length > 1 ? `, ${items.length} bounties` : ''
              }`}
              accessibilityHint="Shows it again"
              testID="feed-my-bounty-progress-tab"
            >
              {!transparentTab && (
                <BlurView pointerEvents="none" intensity={40} tint={palette.blurTint} style={StyleSheet.absoluteFill} />
              )}
              <View style={[styles.tabDot, largeTab && styles.tabDotLarge]} />
              {largeTab && (
                <Text style={[styles.tabLabel, tabTextColor]} numberOfLines={1}>
                  {items.length === 1 ? 'Your bounty' : 'Your bounties'}
                </Text>
              )}
              {items.length > 1 && (
                <Text style={[styles.tabCount, largeTab && styles.tabCountLarge, tabTextColor]}>
                  {largeTab ? `(${items.length})` : items.length}
                </Text>
              )}
              <MaterialIcons
                name="expand-more"
                size={largeTab ? 22 : 16}
                color={(transparentTab && tabContentColor) || palette.strong}
              />
            </TouchableOpacity>
          </View>
        </GestureDetector>
      )}

      <GestureDetector gesture={cardsPan}>
        <Reanimated.View
          style={[styles.cards, { opacity: concealed ? 0 : 1 }, cardsStyle]}
          pointerEvents={stashed ? 'none' : 'box-none'}
          importantForAccessibility={stashed ? 'no-hide-descendants' : 'auto'}
          onLayout={e => {
            // Before the pager mounts (width 0) this is only the padding, not
            // the cards, so it isn't a height worth hiding behind yet.
            if (width === 0) return;
            const height = e.nativeEvent.layout.height;
            // Move a stashed stack off screen before the re-render reveals it.
            heightSV.value = height;
            if (stashed) drag.value = -(height + offscreenExtra);
            setContentHeight(height);
          }}
        >
          {width > 0 && (
            <GestureDetector gesture={cardsScrollGesture}>
              <ScrollView
                horizontal
                pagingEnabled
                showsHorizontalScrollIndicator={false}
                scrollEnabled={items.length > 1}
              >
                {items.map((item, i) => (
                  <View key={String(item.bounty.id)} style={{ width }}>
                    <MyBountyProgressBanner
                      bounty={item.bounty}
                      stage={item.stage}
                      applicants={applicantsByBounty.get(String(item.bounty.id)) ?? 0}
                      newApplicants={newByBounty.get(String(item.bounty.id)) ?? 0}
                      position={items.length > 1 ? { index: i, total: items.length } : undefined}
                      onPress={() => onPressItem(item.bounty)}
                      onHide={stash}
                    />
                  </View>
                ))}
              </ScrollView>
            </GestureDetector>
          )}
        </Reanimated.View>
      </GestureDetector>
    </View>
  );
}

type Props = {
  bounty: Pick<Bounty, 'id' | 'title' | 'amount' | 'is_for_honor'>;
  stage: BountyProgressStage;
  /** People waiting for an answer, while the bounty is open. */
  applicants?: number;
  /** Of those, the ones the poster hasn't looked at yet. */
  newApplicants?: number;
  /** Set when shown in a carousel of several, for the screen-reader label. */
  position?: { index: number; total: number };
  onPress: () => void;
  /** Tucks the cards away — the screen-reader stand-in for dragging them up. */
  onHide?: () => void;
};

/** The card's main line. Applicants are the news on an open bounty. */
export function progressHeadline(stage: BountyProgressStage, applicants: number): string {
  if (stage === 'open' && applicants > 0) {
    return applicants === 1 ? '1 person wants to help' : `${applicants} people want to help`;
  }
  return STAGES.find(st => st.key === stage)?.headline ?? STAGES[0].headline;
}

export function MyBountyProgressBanner({
  bounty,
  stage,
  applicants = 0,
  newApplicants = 0,
  position,
  onPress,
  onHide,
}: Props) {
  // The progress line follows the app theme's brand color.
  const { theme, palette, styles } = useCardStyles();
  const index = Math.max(
    0,
    STAGES.findIndex(st => st.key === stage)
  );
  const current = STAGES[index];
  const fillPct = (index / (STAGES.length - 1)) * 100;
  const reward = bounty.is_for_honor ? 'For honor' : `$${Number(bounty.amount || 0)}`;
  const headline = progressHeadline(stage, applicants);
  const fresh = stage === 'open' ? newApplicants : 0;
  const { prefersReducedMotion } = useAccessibleAnimation();

  // Someone applied while the card was up: the board's live accent, once.
  const [cue, setCue] = useState<LiveCue | undefined>(undefined);
  const countRef = useRef(newApplicants);
  useEffect(() => {
    const grew = newApplicants > countRef.current;
    countRef.current = newApplicants;
    if (grew) setCue(liveCue('updated'));
  }, [newApplicants]);

  return (
    <LiveCard cue={cue} reduceMotion={prefersReducedMotion} accentStyle={styles.accent}>
    <TouchableOpacity
      style={styles.card}
      activeOpacity={0.85}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${
        position ? `Bounty ${position.index + 1} of ${position.total}. ` : ''
      }Your bounty ${bounty.title}: ${current.label}, step ${index + 1} of ${STAGES.length}. ${
        headline
      }${fresh > 0 ? `, ${fresh} new` : ''}.`}
      accessibilityHint={
        position
          ? 'Opens the bounty. Swipe left or right for your other bounties.'
          : 'Opens the bounty'
      }
      accessibilityActions={
        onHide ? [{ name: 'activate' }, { name: 'hide', label: 'Hide' }] : undefined
      }
      onAccessibilityAction={e => {
        if (e.nativeEvent.actionName === 'hide') onHide?.();
        else onPress();
      }}
      testID="feed-my-bounty-progress"
    >
      <BlurView pointerEvents="none" intensity={40} tint={palette.blurTint} style={StyleSheet.absoluteFill} />
      <View style={styles.headerRow}>
        <View style={styles.headerText}>
          <ChangeFade value={`${headline}|${fresh}`} style={styles.headlineRow}>
            <Text style={[styles.headline, styles.headlineShrink]} numberOfLines={1}>
              {headline}
            </Text>
            {fresh > 0 ? (
              <View style={[styles.newPill, { backgroundColor: theme.primary }]}>
                <Text style={styles.newPillText} testID="progress-new-applicants">
                  {`${fresh} new`}
                </Text>
              </View>
            ) : null}
          </ChangeFade>
          <Text style={styles.subtitle} numberOfLines={1}>
            {bounty.title}
          </Text>
        </View>
        <View style={styles.pill}>
          <Text style={styles.pillText} numberOfLines={1}>
            {reward}
          </Text>
        </View>
      </View>

      {/* Track: a grey rail, a green fill up to the current stage, and one node
          per stage. The current node is the larger marker with its icon. */}
      <View style={styles.trackWrap}>
        <View style={styles.trackRail} />
        <View
          style={[styles.trackFill, { width: `${fillPct}%`, backgroundColor: theme.primary }]}
        />
        <View style={styles.nodesRow}>
          {STAGES.map((st, i) =>
            i === index ? (
              <LiveMarker key={st.key} icon={st.icon} color={theme.primary} styles={styles} />
            ) : (
              <View
                key={st.key}
                style={[styles.dot, i < index ? styles.dotDone : styles.dotTodo]}
              />
            )
          )}
        </View>
      </View>

      <View style={styles.labelsRow}>
        {STAGES.map((st, i) => (
          <Text
            key={st.key}
            style={[
              styles.label,
              i === 0 ? styles.labelStart : i === STAGES.length - 1 ? styles.labelEnd : null,
              i === index && styles.labelCurrent,
            ]}
            numberOfLines={1}
          >
            {st.label}
          </Text>
        ))}
      </View>

      {/* Which of several cards this is. Inside the card rather than under
          it, so it stays readable over whatever feed content is beneath. */}
      {position && (
        <View style={styles.dotsRow} importantForAccessibility="no-hide-descendants">
          {Array.from({ length: position.total }, (_, i) => (
            <View key={i} style={[styles.pageDot, i === position.index && styles.pageDotActive]} />
          ))}
        </View>
      )}

      {/* Grab handle: says "this can be swiped away" the way a sheet's does. */}
      {onHide && <View style={styles.grabber} />}
    </TouchableOpacity>
    </LiveCard>
  );
}

// The "live" pulse: one soft disc of the marker's color breathes out from
// behind it and fades, then a rest before the next. Slow and low-contrast on
// purpose — it should register as "this is happening now", not ask for a tap.
const PULSE_MS = 1600;
const PULSE_REST_MS = 1000;
const PULSE_MAX_SCALE = 1.9;
const PULSE_START_OPACITY = 0.35;

function LiveMarker({
  icon,
  color,
  styles,
}: {
  icon: keyof typeof MaterialIcons.glyphMap;
  color: string;
  styles: ReturnType<typeof makeStyles>;
}) {
  const pulse = useRef(new Animated.Value(0)).current;
  // null until the setting is read: the pulse only starts once it's known to
  // be off, so a Reduce Motion user never sees its first beat.
  const [reduceMotion, setReduceMotion] = useState<boolean | null>(null);
  const animate = reduceMotion === false;

  useEffect(() => {
    let cancelled = false;
    AccessibilityInfo.isReduceMotionEnabled?.()
      .then(v => !cancelled && setReduceMotion(v))
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener?.('reduceMotionChanged', setReduceMotion);
    return () => {
      cancelled = true;
      sub?.remove?.();
    };
  }, []);

  useEffect(() => {
    if (!animate) return;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, {
          toValue: 1,
          duration: PULSE_MS,
          easing: Easing.out(Easing.quad),
          useNativeDriver: true,
        }),
        // Invisible at 1 (fully faded), so snapping back during the rest
        // never shows.
        Animated.timing(pulse, {
          toValue: 0,
          duration: 0,
          delay: PULSE_REST_MS,
          useNativeDriver: true,
        }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [animate, pulse]);

  return (
    <View style={styles.markerWrap}>
      {animate && (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.markerPulse,
            {
              backgroundColor: color,
              opacity: pulse.interpolate({
                inputRange: [0, 1],
                outputRange: [PULSE_START_OPACITY, 0],
              }),
              transform: [
                {
                  scale: pulse.interpolate({
                    inputRange: [0, 1],
                    outputRange: [1, PULSE_MAX_SCALE],
                  }),
                },
              ],
            },
          ]}
        />
      )}
      <View style={[styles.marker, { backgroundColor: color }]}>
        <MaterialIcons name={icon} size={16} color="#ffffff" />
      </View>
    </View>
  );
}

const MARKER = 28;
const DOT = 8;

function makeStyles(p: CardPalette) {
  return StyleSheet.create({
    // Covers the top of whatever it's placed in; above the feed's bottom fade.
    overlay: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      zIndex: 60,
      elevation: 60,
    },
    cards: {
      paddingTop: SPACING.COMPACT_GAP,
    },

    // Hangs from the top edge when the cards are swiped away. Small on purpose:
    // it sits over the search row, so it only has to say "still here".
    tabRow: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      alignItems: 'center',
    },
    tab: {
      flexDirection: 'row',
      alignItems: 'center',
      height: 22,
      paddingLeft: 10,
      paddingRight: 6,
      borderBottomLeftRadius: 11,
      borderBottomRightRadius: 11,
      overflow: 'hidden',
      backgroundColor: p.bg,
    },
    tabTransparent: {
      backgroundColor: 'transparent',
    },
    tabLarge: {
      height: LARGE_TAB_HEIGHT,
      paddingLeft: 14,
      paddingRight: 10,
      borderBottomLeftRadius: 16,
      borderBottomRightRadius: 16,
    },
    tabDotLarge: {
      width: 10,
      height: 10,
      borderRadius: 5,
      marginRight: 6,
    },
    tabLabel: {
      color: p.text,
      fontSize: 15,
      fontWeight: '700',
    },
    tabCountLarge: {
      fontSize: 15,
      marginLeft: 4,
    },
    tabDot: {
      width: 7,
      height: 7,
      borderRadius: 3.5,
      backgroundColor: ACCENT,
      marginRight: 4,
    },
    tabCount: {
      color: p.text,
      fontSize: 12,
      fontWeight: '700',
      marginLeft: 2,
    },
    grabber: {
      alignSelf: 'center',
      width: 32,
      height: 4,
      borderRadius: 2,
      backgroundColor: p.subtle,
      marginTop: 10,
      marginBottom: -4,
    },
    dotsRow: {
      flexDirection: 'row',
      justifyContent: 'center',
      alignItems: 'center',
      marginTop: 12,
    },
    pageDot: {
      width: 5,
      height: 5,
      borderRadius: 2.5,
      marginHorizontal: 2.5,
      backgroundColor: p.subtle,
    },
    pageDotActive: {
      width: 14,
      backgroundColor: p.strong,
    },

    headlineRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    headlineShrink: { flexShrink: 1 },
    newPill: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 },
    newPillText: { color: '#ffffff', fontSize: 12, fontWeight: '800' },
    // Laid over the card, so it takes the card's own inset and corners.
    accent: {
      left: SPACING.SCREEN_HORIZONTAL,
      right: SPACING.SCREEN_HORIZONTAL,
      borderRadius: 24,
    },

    card: {
      marginHorizontal: SPACING.SCREEN_HORIZONTAL,
      paddingHorizontal: 18,
      paddingTop: 16,
      paddingBottom: 14,
      minHeight: SIZING.MIN_TOUCH_TARGET,
      borderRadius: 24,
      // Clips the blur to the rounded corners.
      overflow: 'hidden',
      backgroundColor: p.bg,
      borderWidth: 1,
      borderColor: p.border,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
    },
    headerText: {
      flex: 1,
      marginRight: 12,
    },
    headline: {
      color: p.text,
      fontSize: 17,
      fontWeight: '700',
    },
    subtitle: {
      color: p.muted,
      fontSize: 13,
      fontWeight: '500',
      marginTop: 2,
    },
    pill: {
      backgroundColor: ACCENT,
      borderRadius: 999,
      paddingHorizontal: 14,
      paddingVertical: 6,
    },
    pillText: {
      color: ACCENT_TEXT,
      fontSize: 15,
      fontWeight: '800',
    },

    trackWrap: {
      height: MARKER,
      marginTop: 16,
      justifyContent: 'center',
    },
    trackRail: {
      position: 'absolute',
      left: 0,
      right: 0,
      height: 10,
      borderRadius: 5,
      backgroundColor: p.track,
    },
    trackFill: {
      position: 'absolute',
      left: 0,
      height: 10,
      borderRadius: 5,
    },
    nodesRow: {
      ...StyleSheet.absoluteFillObject,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    dot: {
      width: DOT,
      height: DOT,
      borderRadius: DOT / 2,
      marginHorizontal: 1,
    },
    // Sits on the brand-colored fill.
    dotDone: {
      backgroundColor: 'rgba(255,255,255,0.85)',
    },
    dotTodo: {
      backgroundColor: p.subtle,
    },
    markerWrap: {
      width: MARKER,
      height: MARKER,
      alignItems: 'center',
      justifyContent: 'center',
    },
    markerPulse: {
      position: 'absolute',
      width: MARKER,
      height: MARKER,
      borderRadius: MARKER / 2,
    },
    marker: {
      width: MARKER,
      height: MARKER,
      borderRadius: MARKER / 2,
      alignItems: 'center',
      justifyContent: 'center',
    },

    labelsRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      marginTop: 8,
    },
    label: {
      flex: 1,
      color: p.muted,
      fontSize: 12,
      fontWeight: '600',
      textAlign: 'center',
    },
    labelStart: {
      textAlign: 'left',
    },
    labelEnd: {
      textAlign: 'right',
    },
    labelCurrent: {
      color: p.text,
    },
  });
}
