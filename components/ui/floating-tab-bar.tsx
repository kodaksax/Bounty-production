import { MaterialIcons } from "@expo/vector-icons";
import { BlurView } from "expo-blur";
import { GlassView, isGlassEffectAPIAvailable, isLiquidGlassAvailable } from "expo-glass-effect";
import { useHapticFeedback } from "lib/haptic-feedback";
import { settleSpring } from "lib/motion";
import { useAccessibleAnimation } from "../../hooks/use-accessible-animation";
import { useLargeText } from "../../hooks/useLargeText";
import { AppModal } from "./app-modal";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo,
  Animated,
  LayoutChangeEvent,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAppThemeContext } from "../../lib/themes/AppThemeContext";
import type { AppTheme } from "../../lib/themes/types";
import { myJobsTabLabel, type ScreenKey } from "./bottom-nav";
import { withAlpha } from '../../lib/utils';

/**
 * Floating pill tab bar ("adaptive glass", Dec 2026 nav redesign).
 * Same tabs and behaviour as the classic BottomNav (components/ui/bottom-nav.tsx,
 * kept for later).
 *
 * One shape and one active state everywhere: only the current tab is green
 * (icon, label, and a green capsule that slides under it). What sits behind
 * the tabs is chosen per platform, see `useBarMaterial`:
 *   - iOS 26+: Apple's Liquid Glass (expo-glass-effect's GlassView). The module
 *     already ships in the iOS binary as an expo-router dependency.
 *   - older iOS: a system chrome blur with a light cream wash.
 *   - Android: a solid raised surface. Real blur there needs BlurTargetView
 *     around the whole tab pager, blurring every frame of a swipe.
 *   - web: CSS backdrop blur on a 78% fill.
 * Reduce Transparency (iOS) always gets the solid surface.
 *
 * Labels are 13px at normal text and never cut off. At large text
 * (hooks/useLargeText: 130%+ system text, or a screen under 330pt) five labels
 * can't fit, so the bar shows four one-word tabs, Jobs · Home · Post · More,
 * at 14px, and More opens a sheet with Wallet and Profile (or Admin).
 *
 * Its top edge sits below the classic bar's visible height, so screens that
 * clear BottomNav via getBottomNavContentPadding() clear this too.
 */

interface FloatingTabBarProps {
  activeScreen: string;
  onNavigate: (screen: ScreenKey) => void;
  showAdmin?: boolean;
  onBountyTabRepress?: () => void;
  unreadMessageCount?: number;
  /** Applicants the poster hasn't looked at yet; shares the My jobs badge with unread messages. */
  newApplicantCount?: number;
  /** Jobs that can't move until this person answers (lib/my-jobs/jobs-waiting.ts); same badge. */
  jobsWaitingCount?: number;
  /** A saved, unfinished post exists — dots the Post tab while it isn't the
   * active tab, so a poster who wandered off mid-post has a way back. */
  postDraftPending?: boolean;
}

const BAR_HEIGHT = 64;
const BAR_SIDE_MARGIN = 16;
// Phones never reach it; on tablets and desktop web the pill stays a pill
// instead of stretching across the window.
const BAR_MAX_WIDTH = 440;
const BAR_PADDING = 5;
// Gap from the screen edge on devices with no bottom inset. Where there is one
// (home indicator, gesture bar), the bar floats right on top of it: the tab
// screens run edge-to-edge underneath, so content scrolls behind the glass all
// the way to the bottom of the display.
const MIN_BOTTOM_GAP = 6;
const ICON_SIZE = 24;
// Caps Dynamic Type so labels can't push the bar taller than BAR_HEIGHT:
// 13px grows to 15.6px with five tabs, and 14px to 21px with the four large-text tabs.
const LABEL_FONT_SIZE = 13;
const LARGE_LABEL_FONT_SIZE = 14;
const LABEL_MAX_FONT_SCALE = 1.2;
const LARGE_LABEL_MAX_FONT_SCALE = 1.5;
/** The tabs that move under More at large text. */
const MORE_KEYS: readonly string[] = ["wallet", "profile", "admin"];

function getBarBottom(bottomInset: number) {
  return bottomInset > 0 ? bottomInset : MIN_BOTTOM_GAP;
}

/** Distance from the bottom of the display (the tab screens' bottom edge) to the top edge of the floating bar. */
export function getFloatingTabBarTop(bottomInset = 0) {
  return getBarBottom(bottomInset) + BAR_HEIGHT;
}

// ── Material ──────────────────────────────────────────────────────────────
export type TabBarMaterial = "glass" | "blur" | "solid" | "web";

// Both checks: some iOS 26 betas report Liquid Glass but lack the API and
// crash (expo/expo#40911). Evaluated once; the answer can't change at runtime.
let liquidGlass: boolean | null = null;
function hasLiquidGlass(): boolean {
  if (liquidGlass === null) {
    try {
      liquidGlass = Platform.OS === "ios" && isLiquidGlassAvailable() && isGlassEffectAPIAvailable();
    } catch {
      liquidGlass = false;
    }
  }
  return liquidGlass;
}

function useReduceTransparency(): boolean {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    let alive = true;
    AccessibilityInfo.isReduceTransparencyEnabled?.()
      .then(v => { if (alive) setReduce(v); })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener?.("reduceTransparencyChanged", setReduce);
    return () => {
      alive = false;
      sub?.remove?.();
    };
  }, []);
  return reduce;
}

/** Which surface the bar sits on, for this platform and the user's settings. */
export function pickTabBarMaterial(
  os: typeof Platform.OS,
  reduceTransparency: boolean,
  liquidGlassAvailable: boolean
): TabBarMaterial {
  if (os === "web") return "web";
  if (os === "ios" && !reduceTransparency) return liquidGlassAvailable ? "glass" : "blur";
  return "solid";
}

function useBarMaterial(): TabBarMaterial {
  const reduce = useReduceTransparency();
  return pickTabBarMaterial(Platform.OS, reduce, Platform.OS === "ios" && hasLiquidGlass());
}

type Tab = { key: ScreenKey | "more"; icon: keyof typeof MaterialIcons.glyphMap; title: string; label: string };

export function FloatingTabBar({
  activeScreen,
  onNavigate,
  showAdmin = false,
  onBountyTabRepress,
  unreadMessageCount = 0,
  newApplicantCount = 0,
  jobsWaitingCount = 0,
  postDraftPending = false,
}: FloatingTabBarProps) {
  const { theme } = useAppThemeContext();
  const { triggerHaptic } = useHapticFeedback();
  const { createSpring } = useAccessibleAnimation();
  const insets = useSafeAreaInsets();
  const material = useBarMaterial();
  const large = useLargeText();
  const s = useMemo(() => makeStyles(theme, material, large), [theme, material, large]);

  const allTabs: Tab[] = useMemo(
    () => [
      {
        key: "messages",
        icon: "work",
        title: "My jobs",
        label: myJobsTabLabel(unreadMessageCount, newApplicantCount, jobsWaitingCount),
      },
      { key: "wallet", icon: "account-balance-wallet", title: "Wallet", label: "View wallet and transactions" },
      // Bounty's crosshair. Green only while Home is the current tab.
      { key: "bounty", icon: "gps-fixed", title: "Home", label: "View bounty dashboard - Main screen" },
      {
        key: "postings",
        icon: "add-circle",
        title: "Post",
        label: postDraftPending ? "Post a bounty, unfinished post saved" : "Post a new bounty",
      },
      showAdmin
        ? { key: "admin", icon: "admin-panel-settings", title: "Admin", label: "Admin panel" }
        : { key: "profile", icon: "person", title: "Profile", label: "View and edit profile" },
    ],
    [showAdmin, unreadMessageCount, newApplicantCount, jobsWaitingCount, postDraftPending]
  );

  const [moreOpen, setMoreOpen] = useState(false);
  const moreItems = useMemo(() => allTabs.filter(t => MORE_KEYS.includes(t.key)), [allTabs]);
  const tabs: Tab[] = useMemo(() => {
    if (!large) return allTabs;
    const byKey = new Map(allTabs.map(t => [t.key, t]));
    return [
      { ...byKey.get("messages")!, title: "Jobs" },
      byKey.get("bounty")!,
      byKey.get("postings")!,
      {
        key: "more",
        icon: "menu",
        title: "More",
        label: `More: ${moreItems.map(t => t.title).join(" and ")}`,
      },
    ];
  }, [large, allTabs, moreItems]);

  // Sliding capsule behind the active tab.
  const [tabWidth, setTabWidth] = useState(0);
  const activeKey = large && MORE_KEYS.includes(activeScreen) ? "more" : activeScreen;
  const activeIndex = Math.max(0, tabs.findIndex(t => t.key === activeKey));
  const highlightX = useRef(new Animated.Value(0)).current;
  const onRowLayout = useCallback(
    (e: LayoutChangeEvent) => setTabWidth(e.nativeEvent.layout.width / tabs.length),
    [tabs.length]
  );
  // Slides between tabs and settles without overshoot. When the row is first
  // measured (or resized) it jumps straight to the active tab — animating
  // that from 0 swept the capsule across the bar at launch.
  const measuredWidth = useRef(0);
  useEffect(() => {
    const target = activeIndex * tabWidth;
    if (measuredWidth.current !== tabWidth) {
      measuredWidth.current = tabWidth;
      highlightX.setValue(target);
      return;
    }
    createSpring(highlightX, target, settleSpring).start();
  }, [activeIndex, tabWidth, highlightX, createSpring]);

  const handlePress = useCallback(
    (screen: ScreenKey | "more") => {
      if (screen === "more") {
        triggerHaptic("selection");
        setMoreOpen(true);
        return;
      }
      if (screen === "bounty" && activeScreen === "bounty") {
        triggerHaptic("light");
        onBountyTabRepress?.();
        return;
      }
      if (screen === activeScreen) return;
      triggerHaptic(screen === "bounty" ? "medium" : "selection");
      onNavigate(screen);
    },
    [activeScreen, onNavigate, onBountyTabRepress, triggerHaptic]
  );

  const myJobsBadge = unreadMessageCount + newApplicantCount + jobsWaitingCount;
  const isKnownTab = tabs.some(t => t.key === activeKey);

  return (
    <View
      pointerEvents="box-none"
      style={[s.container, { bottom: getBarBottom(insets.bottom) }]}
    >
      <View style={s.bar} testID={`tab-bar-${material}`}>
        {material === "glass" ? (
          <GlassView
            pointerEvents="none"
            glassEffectStyle="regular"
            // The app has its own theme switch, so don't follow the system.
            colorScheme={theme.isDark ? "dark" : "light"}
            style={StyleSheet.absoluteFill}
          />
        ) : material === "blur" ? (
          <>
            <BlurView
              pointerEvents="none"
              intensity={100}
              tint={theme.isDark ? "systemChromeMaterialDark" : "systemChromeMaterialLight"}
              style={StyleSheet.absoluteFill}
            />
            <View pointerEvents="none" style={[StyleSheet.absoluteFill, s.blurWash]} />
          </>
        ) : null}
        <View
          style={s.row}
          onLayout={onRowLayout}
          // A real tab list, so screen readers say "Wallet, tab, 2 of 5".
          {...(Platform.OS === "web" ? { role: "tablist" as const } : { accessibilityRole: "tabbar" as const })}
        >
          {tabWidth > 0 && isKnownTab && (
            <Animated.View
              pointerEvents="none"
              style={[s.highlight, { width: tabWidth, transform: [{ translateX: highlightX }] }]}
            />
          )}
          {tabs.map(tab => {
            const active = tab.key === activeKey;
            return (
              <TouchableOpacity
                key={tab.key}
                onPress={() => handlePress(tab.key)}
                style={s.tab}
                activeOpacity={0.6}
                role="tab"
                aria-selected={active}
                accessibilityLabel={tab.label}
                accessibilityState={{ selected: active }}
                testID={`tab-${tab.key}`}
              >
                <View>
                  <MaterialIcons
                    name={tab.icon}
                    size={ICON_SIZE}
                    color={active ? s.activeIcon.color : s.label.color}
                  />
                  {tab.key === "messages" && myJobsBadge > 0 && (
                    <View style={s.badge} testID="my-jobs-badge">
                      <Text style={s.badgeText} maxFontSizeMultiplier={1}>
                        {myJobsBadge > 99 ? "99+" : myJobsBadge}
                      </Text>
                    </View>
                  )}
                  {tab.key === "postings" && postDraftPending && !active && (
                    <View style={s.draftDot} testID="post-draft-dot" />
                  )}
                </View>
                <Text
                  style={[s.label, active && s.labelActive]}
                  maxFontSizeMultiplier={large ? LARGE_LABEL_MAX_FONT_SCALE : LABEL_MAX_FONT_SCALE}
                  testID={`tab-label-${tab.key}`}
                >
                  {tab.title}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      </View>
      {large ? (
        <AppModal visible={moreOpen} onRequestClose={() => setMoreOpen(false)} variant="sheet">
          <View
            style={[s.moreSheet, { paddingBottom: Math.max(insets.bottom, 12) + 12 }]}
            testID="tab-more-sheet"
          >
            {moreItems.map(item => (
              <TouchableOpacity
                key={item.key}
                style={s.moreRow}
                onPress={() => {
                  setMoreOpen(false);
                  if (item.key !== "more") handlePress(item.key);
                }}
                accessibilityRole="button"
                accessibilityLabel={item.label}
                testID={`tab-more-${item.key}`}
              >
                <MaterialIcons name={item.icon} size={26} color={theme.text} />
                <Text style={s.moreText}>{item.title}</Text>
                <MaterialIcons name="chevron-right" size={26} color={theme.textSecondary} />
              </TouchableOpacity>
            ))}
          </View>
        </AppModal>
      ) : null}
    </View>
  );
}

/** The bar's own surface for each material (the glass and blur layers sit inside it). */
function barSurface(t: AppTheme, material: TabBarMaterial): ViewStyle {
  switch (material) {
    case "glass":
      // The system draws the glass, its edge and its depth.
      return { backgroundColor: "transparent" };
    case "blur":
      // Light gets a hairline so the pill holds its edge over cream. No shadow:
      // iOS clips shadows on a view that clips its children.
      return {
        backgroundColor: "transparent",
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: t.isDark ? withAlpha(t.text, 0.1) : withAlpha(t.text, 0.08),
      };
    case "web":
      return {
        // 86%: content still reads as shapes behind the bar, but a line of
        // text right under the labels no longer competes with them (at 78%
        // the Wallet empty state showed through "Wallet").
        backgroundColor: withAlpha(t.isDark ? t.surface : t.surfaceRaised, 0.86),
        borderWidth: 1,
        borderColor: t.isDark ? withAlpha(t.text, 0.08) : withAlpha(t.text, 0.06),
        // react-native-web passes these through; browsers without support
        // keep the 86% fill, which stays readable on its own.
        backdropFilter: "blur(20px) saturate(180%)",
        WebkitBackdropFilter: "blur(20px) saturate(180%)",
        shadowColor: "#000",
        shadowOpacity: t.isDark ? 0.38 : 0.09,
        shadowRadius: 24,
        shadowOffset: { width: 0, height: 8 },
      } as ViewStyle;
    case "solid":
    default:
      return {
        backgroundColor: t.surfaceRaised,
        borderWidth: t.isDark ? StyleSheet.hairlineWidth : 0,
        borderColor: withAlpha(t.text, 0.08),
        shadowColor: "#000",
        shadowOpacity: t.isDark ? 0.38 : 0.09,
        shadowRadius: 20,
        shadowOffset: { width: 0, height: 6 },
        elevation: 6,
      };
  }
}

function makeStyles(t: AppTheme, material: TabBarMaterial, large: boolean) {
  // Green on the green capsule must stay AA: light uses the deep green
  // (4.7:1), dark the bright successText green (≥5.2:1 on every dark surface;
  // primaryLight there is only ~4:1).
  const activeText = t.isDark ? t.successText : t.primaryLight;
  const activeIcon = t.isDark ? t.successText : t.primary;
  return StyleSheet.create({
    container: {
      position: "absolute",
      left: BAR_SIDE_MARGIN,
      right: BAR_SIDE_MARGIN,
      alignItems: "center",
      zIndex: 100,
    },
    bar: {
      width: "100%",
      maxWidth: BAR_MAX_WIDTH,
      height: BAR_HEIGHT,
      borderRadius: BAR_HEIGHT / 2,
      overflow: "hidden",
      padding: BAR_PADDING,
      ...barSurface(t, material),
    },
    blurWash: {
      // Warms the system blur toward Bounty's cream / graphite.
      backgroundColor: withAlpha(t.isDark ? t.surface : t.surfaceRaised, t.isDark ? 0.45 : 0.55),
    },
    row: {
      flex: 1,
      flexDirection: "row",
    },
    highlight: {
      position: "absolute",
      top: 0,
      bottom: 0,
      left: 0,
      borderRadius: (BAR_HEIGHT - BAR_PADDING * 2) / 2,
      backgroundColor: withAlpha(t.isDark ? t.primaryLight : t.primary, t.isDark ? 0.14 : 0.1),
    },
    tab: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      gap: 2,
    },
    label: {
      fontSize: large ? LARGE_LABEL_FONT_SIZE : LABEL_FONT_SIZE,
      textAlign: "center",
      fontWeight: "600",
      letterSpacing: 0.1,
      color: t.textSecondary,
    },
    labelActive: {
      color: activeText,
    },
    activeIcon: {
      color: activeIcon,
    },
    badge: {
      position: "absolute",
      top: -6,
      right: -10,
      minWidth: 20,
      height: 20,
      paddingHorizontal: 4,
      borderRadius: 10,
      backgroundColor: t.error,
      alignItems: "center",
      justifyContent: "center",
      borderWidth: 1.5,
      borderColor: t.isDark ? t.surface : t.surfaceRaised,
    },
    badgeText: {
      color: "#FFFFFF",
      fontSize: 14,
      fontWeight: "700",
    },
    // AppModal's sheet paints no surface of its own; without one the rows
    // floated over the dimmed screen and the bar behind it.
    moreSheet: {
      backgroundColor: t.surface,
      borderTopLeftRadius: 24,
      borderTopRightRadius: 24,
      paddingTop: 12,
      paddingHorizontal: 16,
      gap: 4,
    },
    moreRow: {
      minHeight: 56,
      flexDirection: "row",
      alignItems: "center",
      gap: 14,
      paddingHorizontal: 8,
    },
    moreText: { flex: 1, color: t.text, fontSize: 19, fontWeight: "700" },
    // Brand green, not the unread badge's red: it marks saved work to come
    // back to, not something that needs attention.
    draftDot: {
      position: "absolute",
      top: -2,
      right: -3,
      width: 10,
      height: 10,
      borderRadius: 5,
      backgroundColor: t.primary,
      borderWidth: 1.5,
      borderColor: t.isDark ? t.surface : t.surfaceRaised,
    },
  });
}
