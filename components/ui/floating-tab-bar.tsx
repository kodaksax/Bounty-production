import { MaterialIcons } from "@expo/vector-icons";
import { BlurView } from "expo-blur";
import { useHapticFeedback } from "lib/haptic-feedback";
import { settleSpring } from "lib/motion";
import { useAccessibleAnimation } from "../../hooks/use-accessible-animation";
import { useLargeText } from "../../hooks/useLargeText";
import { AppModal } from "./app-modal";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Animated, LayoutChangeEvent, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAppThemeContext } from "../../lib/themes/AppThemeContext";
import type { AppTheme } from "../../lib/themes/types";
import type { ScreenKey } from "./bottom-nav";
import { withAlpha } from '../../lib/utils';

/**
 * Floating pill tab bar — the compact, detached bar most iOS apps now use.
 * Same tabs and behaviour as the classic BottomNav (components/ui/bottom-nav.tsx,
 * kept for later); icon + label per tab, with a highlight capsule that
 * slides to the active tab.
 *
 * Its top edge sits below the classic bar's visible height, so screens that
 * clear BottomNav via getBottomNavContentPadding() clear this too.
 *
 * Labels are 14px and never cut off. At large text (hooks/useLargeText: 130%+
 * system text, or a screen under 330pt) five labels can't fit, so the bar
 * shows four one-word tabs, Jobs · Home · Post · More, and More opens a sheet
 * with Wallet and Profile (or Admin) as full-width rows.
 */

interface FloatingTabBarProps {
  activeScreen: string;
  onNavigate: (screen: ScreenKey) => void;
  showAdmin?: boolean;
  onBountyTabRepress?: () => void;
  unreadMessageCount?: number;
  /** A saved, unfinished post exists — dots the Post tab while it isn't the
   * active tab, so a poster who wandered off mid-post has a way back. */
  postDraftPending?: boolean;
}

const BAR_HEIGHT = 64;
const BAR_SIDE_MARGIN = 16;
const BAR_PADDING = 5;
// Gap from the screen edge on devices with no bottom inset. Where there is one, the
// root layout already reserves it below every screen, so the bar sits right on it
// (any lower and it would leave its parent and stop taking taps).
const MIN_BOTTOM_GAP = 6;
const ICON_SIZE = 23;
const CENTER_ICON_SIZE = 25;
// Caps Dynamic Type so labels can't push the bar taller than BAR_HEIGHT:
// 14px grows to 16.8px with five tabs, and to 21px with the four large-text tabs.
const LABEL_FONT_SIZE = 14;
const LABEL_MAX_FONT_SCALE = 1.2;
const LARGE_LABEL_MAX_FONT_SCALE = 1.5;
/** The tabs that move under More at large text. */
const MORE_KEYS: readonly string[] = ["wallet", "profile", "admin"];

function getBarBottom(bottomInset: number) {
  return bottomInset > 0 ? 0 : MIN_BOTTOM_GAP;
}

/** Distance from the bottom of the tab screens to the top edge of the floating bar. */
export function getFloatingTabBarTop(bottomInset = 0) {
  return getBarBottom(bottomInset) + BAR_HEIGHT;
}

type Tab = { key: ScreenKey | "more"; icon: keyof typeof MaterialIcons.glyphMap; title: string; label: string };

export function FloatingTabBar({
  activeScreen,
  onNavigate,
  showAdmin = false,
  onBountyTabRepress,
  unreadMessageCount = 0,
  postDraftPending = false,
}: FloatingTabBarProps) {
  const { theme } = useAppThemeContext();
  const { triggerHaptic } = useHapticFeedback();
  const { createSpring } = useAccessibleAnimation();
  const insets = useSafeAreaInsets();
  const s = useMemo(() => makeStyles(theme), [theme]);

  const allTabs: Tab[] = useMemo(
    () => [
      {
        key: "messages",
        icon: "inbox",
        title: "My jobs",
        label:
          unreadMessageCount > 0
            ? `My jobs, ${unreadMessageCount} unread message${unreadMessageCount === 1 ? "" : "s"}`
            : "My jobs",
      },
      { key: "wallet", icon: "account-balance-wallet", title: "Wallet", label: "View wallet and transactions" },
      { key: "bounty", icon: "gps-fixed", title: "Home", label: "View bounty dashboard - Main screen" },
      {
        key: "postings",
        icon: "post-add",
        title: "Post",
        label: postDraftPending ? "Post a bounty, unfinished post saved" : "Post a new bounty",
      },
      showAdmin
        ? { key: "admin", icon: "admin-panel-settings", title: "Admin", label: "Admin panel" }
        : { key: "profile", icon: "person", title: "Profile", label: "View and edit profile" },
    ],
    [showAdmin, unreadMessageCount, postDraftPending]
  );

  const large = useLargeText();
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

  // Sliding highlight behind the active tab.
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

  const isKnownTab = tabs.some(t => t.key === activeKey);

  return (
    <View
      pointerEvents="box-none"
      style={[s.container, { bottom: getBarBottom(insets.bottom) }]}
    >
      <View style={s.bar}>
        <BlurView pointerEvents="none" intensity={50} tint={theme.isDark ? "dark" : "light"} style={StyleSheet.absoluteFill} />
        <View style={s.row} onLayout={onRowLayout}>
          {tabWidth > 0 && isKnownTab && (
            <Animated.View
              pointerEvents="none"
              style={[s.highlight, { width: tabWidth, transform: [{ translateX: highlightX }] }]}
            />
          )}
          {tabs.map(tab => {
            const active = tab.key === activeKey;
            const isCenter = tab.key === "bounty";
            return (
              <TouchableOpacity
                key={tab.key}
                onPress={() => handlePress(tab.key)}
                style={s.tab}
                activeOpacity={0.7}
                accessibilityRole="button"
                accessibilityLabel={tab.label}
                accessibilityState={{ selected: active }}
                testID={`tab-${tab.key}`}
              >
                <View>
                  <MaterialIcons
                    name={tab.icon}
                    size={isCenter ? CENTER_ICON_SIZE : ICON_SIZE}
                    // The bullseye is always brand green; others brighten when active.
                    color={isCenter ? theme.primary : active ? theme.text : theme.textSecondary}
                  />
                  {tab.key === "messages" && unreadMessageCount > 0 && (
                    <View style={s.badge}>
                      <Text style={s.badgeText} maxFontSizeMultiplier={1}>
                        {unreadMessageCount > 99 ? "99+" : unreadMessageCount}
                      </Text>
                    </View>
                  )}
                  {tab.key === "postings" && postDraftPending && !active && (
                    <View style={s.draftDot} testID="post-draft-dot" />
                  )}
                </View>
                <Text
                  style={[s.label, active && s.labelActive, isCenter && { color: theme.primaryLight }]}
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
          <View style={s.moreSheet} testID="tab-more-sheet">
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

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    container: {
      position: "absolute",
      left: BAR_SIDE_MARGIN,
      right: BAR_SIDE_MARGIN,
      zIndex: 100,
    },
    bar: {
      height: BAR_HEIGHT,
      borderRadius: BAR_HEIGHT / 2,
      overflow: "hidden",
      padding: BAR_PADDING,
      backgroundColor: t.isDark ? withAlpha(t.background, 0.82) : withAlpha(t.surfaceRaised, 0.92),
      borderWidth: StyleSheet.hairlineWidth * 2,
      borderColor: t.isDark ? withAlpha(t.text, 0.14) : t.borderSubtle,
      shadowColor: "#000",
      shadowOpacity: t.isDark ? 0.45 : 0.1,
      shadowRadius: 18,
      shadowOffset: { width: 0, height: 8 },
      elevation: 10,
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
      backgroundColor: t.isDark ? withAlpha(t.text, 0.14) : "rgba(49,54,63,0.08)",
    },
    tab: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      gap: 2,
    },
    label: {
      fontSize: LABEL_FONT_SIZE,
      textAlign: "center",
      fontWeight: "600",
      color: t.textSecondary,
    },
    labelActive: {
      color: t.text,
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
      borderColor: t.isDark ? "#1B1E24" : "#FFFFFF",
    },
    badgeText: {
      color: "#FFFFFF",
      fontSize: 14,
      fontWeight: "700",
    },
    moreSheet: { paddingVertical: 8, gap: 4 },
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
      borderColor: t.isDark ? "#1B1E24" : "#FFFFFF",
    },
  });
}
