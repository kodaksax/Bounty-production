import { MaterialIcons } from "@expo/vector-icons";
import { useHapticFeedback } from "lib/haptic-feedback";
import React, { useEffect, useRef, useMemo } from 'react';
import { Animated, StyleSheet, Text, TouchableOpacity, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { A11Y, SIZING } from "../../lib/constants/accessibility";
import {
  BOTTOM_NAV_CENTER_ACTIVE_SCALE,
  BOTTOM_NAV_ITEM_LIFT,
  BOTTOM_NAV_OFFSET,
  getBottomNavBarHeight,
  getBottomNavCenterMetrics,
  getBottomNavSafeAreaPadding,
} from "../../lib/constants/navigation";
import { theme as legacyTheme } from "../../lib/theme";
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { withAlpha } from '../../lib/utils';


export type ScreenKey = "messages" | "wallet" | "bounty" | "postings" | "profile" | "admin";

interface BottomNavProps {
  activeScreen: string;
  onNavigate: (screen: ScreenKey) => void;
  showAdmin?: boolean;
  onBountyTabRepress?: () => void; // Called when bounty tab is pressed while already active
  unreadMessageCount?: number; // Total unread message count badge for the chat icon
  /** Applicants the poster hasn't looked at yet; shares the My jobs badge with unread messages. */
  newApplicantCount?: number;
  /** Jobs that can't move until this person answers (lib/my-jobs/jobs-waiting.ts); same badge. */
  jobsWaitingCount?: number;
  /** A saved, unfinished post exists — shows a dot on the Post tab while it isn't the active tab. */
  postDraftPending?: boolean;
}

// Navigation icon size constants for visual hierarchy
const NAV_ICON_SIZE = 26;        // Standard nav icons
const CENTER_ICON_SIZE = 32;     // Larger center GPS icon for emphasis

// Caps how far OS Dynamic Type can inflate the tab labels. Unbounded scaling at
// the largest accessibility sizes is the other way these buttons collide.
const NAV_LABEL_MAX_FONT_SCALE = 1.2;

/** What the My jobs tab's badge counts, in words. */
export function myJobsTabLabel(unreadMessages: number, newApplicants: number, jobsWaiting = 0): string {
  const parts = ["My jobs"];
  if (jobsWaiting > 0) parts.push(`${jobsWaiting} job${jobsWaiting === 1 ? " needs" : "s need"} you`);
  if (newApplicants > 0) parts.push(`${newApplicants} new applicant${newApplicants === 1 ? "" : "s"}`);
  if (unreadMessages > 0) parts.push(`${unreadMessages} unread message${unreadMessages === 1 ? "" : "s"}`);
  return parts.join(", ");
}

export function BottomNav({ activeScreen, onNavigate, showAdmin = false, onBountyTabRepress, unreadMessageCount = 0, newApplicantCount = 0, jobsWaitingCount = 0, postDraftPending = false }: BottomNavProps) {
  const myJobsBadge = unreadMessageCount + newApplicantCount + jobsWaitingCount;
  const centerButtonScale = useRef(new Animated.Value(1)).current;
  const centerButtonRotation = useRef(new Animated.Value(0)).current;
  const { triggerHaptic } = useHapticFeedback();
  const { theme } = useAppThemeContext();
  const { width: windowWidth } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { buttonSize: centerButtonSize, sectionWidth: centerSectionWidth } = useMemo(
    () => getBottomNavCenterMetrics(windowWidth),
    [windowWidth]
  );
  const styles = useMemo(
    () => makeStyles(theme, centerButtonSize, centerSectionWidth, insets.bottom),
    [theme, centerButtonSize, centerSectionWidth, insets.bottom]
  );

  const showPostDraftDot = postDraftPending && activeScreen !== "postings";

  const handleNavigate = React.useCallback((screen: ScreenKey) => {
    // If tapping the bounty button while already on bounty screen, trigger scroll-to-top + refresh
    if (screen === "bounty" && activeScreen === "bounty") {
      triggerHaptic('light'); // Light haptic for scroll-to-top action
      onBountyTabRepress?.();
      return;
    }

    if (screen === activeScreen) return;

    // Trigger haptic feedback - different types for different screens
    if (screen === "bounty") {
      triggerHaptic('medium'); // Main screen gets medium feedback
    } else {
      triggerHaptic('selection'); // Other screens get selection feedback
    }

    onNavigate(screen);
  }, [activeScreen, onNavigate, triggerHaptic, onBountyTabRepress]);

  // Animate center button when active screen changes (using standardized durations)
  useEffect(() => {
    if (activeScreen === "bounty") {
      Animated.parallel([
        Animated.timing(centerButtonScale, {
          toValue: BOTTOM_NAV_CENTER_ACTIVE_SCALE,
          duration: A11Y.ANIMATION_NORMAL,
          useNativeDriver: true,
        }),
        Animated.timing(centerButtonRotation, {
          toValue: 1,
          duration: A11Y.ANIMATION_NORMAL,
          useNativeDriver: true,
        }),
      ]).start();
    } else {
      Animated.parallel([
        Animated.timing(centerButtonScale, {
          toValue: 1,
          duration: A11Y.ANIMATION_NORMAL,
          useNativeDriver: true,
        }),
        Animated.timing(centerButtonRotation, {
          toValue: 0,
          duration: A11Y.ANIMATION_NORMAL,
          useNativeDriver: true,
        }),
      ]).start();
    }
  }, [activeScreen]);

  const rotationInterpolation = centerButtonRotation.interpolate({
    inputRange: [0, 1],
    outputRange: ['0deg', '90deg'],
  });

  return (
    <View style={styles.bottomNavContainer}>
      <View style={styles.bottomNav}>
        {/* Left side items - evenly distributed */}
        <View style={styles.sideSection}>
          <TouchableOpacity
            onPress={() => handleNavigate("messages")}
            style={styles.navButton}
            accessible={true}
            accessibilityRole="button"
            accessibilityLabel={myJobsTabLabel(unreadMessageCount, newApplicantCount, jobsWaitingCount)}
            accessibilityState={{ selected: activeScreen === "messages" }}
          >
            <View style={styles.iconWrapper}>
              <MaterialIcons
                name="inbox"
                color={activeScreen === "messages" ? theme.text : theme.textSecondary}
                size={NAV_ICON_SIZE}
              />
              {myJobsBadge > 0 && (
                <View style={styles.badge}>
                  <Text style={styles.badgeText}>
                    {myJobsBadge > 99 ? "99+" : myJobsBadge}
                  </Text>
                </View>
              )}
            </View>
            <Text
              numberOfLines={1}
              maxFontSizeMultiplier={NAV_LABEL_MAX_FONT_SCALE}
              style={[styles.navLabel, activeScreen === "messages" && styles.navLabelActive]}
            >
              My Bounties
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => handleNavigate("wallet")}
            style={styles.navButton}
            accessible={true}
            accessibilityRole="button"
            accessibilityLabel="View wallet and transactions"
            accessibilityState={{ selected: activeScreen === "wallet" }}
          >
            <MaterialIcons
              name="account-balance-wallet"
              color={activeScreen === "wallet" ? theme.text : theme.textSecondary}
              size={NAV_ICON_SIZE}
            />
            <Text
              numberOfLines={1}
              maxFontSizeMultiplier={NAV_LABEL_MAX_FONT_SCALE}
              style={[styles.navLabel, activeScreen === "wallet" && styles.navLabelActive]}
            >
              Wallet
            </Text>
          </TouchableOpacity>
        </View>

        {/* Center GPS button - prominently positioned in dead center */}
        <View style={styles.centerSection}>
          <Animated.View
            style={[
              styles.centerButton,
              {
                transform: [
                  { scale: centerButtonScale },
                  { rotate: rotationInterpolation }
                ]
              }
            ]}
          >
            <TouchableOpacity
              onPress={() => handleNavigate("bounty")}
              style={styles.centerButtonInner}
              accessible={true}
              accessibilityRole="button"
              accessibilityLabel="View bounty dashboard - Main screen"
              accessibilityState={{ selected: activeScreen === "bounty" }}
              accessibilityHint="This is the main screen with available bounties"
            >
              <MaterialIcons
                name="gps-fixed"
                color={theme.primary}
                size={CENTER_ICON_SIZE}
              />
            </TouchableOpacity>
          </Animated.View>
        </View>

        {/* Right side items - evenly distributed */}
        <View style={styles.sideSection}>
          <TouchableOpacity
            onPress={() => handleNavigate("postings")}
            style={styles.navButton}
            accessible={true}
            accessibilityRole="button"
            accessibilityLabel={showPostDraftDot ? "Post a bounty, unfinished post saved" : "Post a new bounty"}
            accessibilityState={{ selected: activeScreen === "postings" }}
          >
            <View style={styles.iconWrapper}>
              <MaterialIcons
                name="post-add"
                color={activeScreen === "postings" ? theme.text : theme.textSecondary}
                size={NAV_ICON_SIZE}
              />
              {showPostDraftDot && <View style={styles.draftDot} testID="post-draft-dot" />}
            </View>
            <Text
              numberOfLines={1}
              maxFontSizeMultiplier={NAV_LABEL_MAX_FONT_SCALE}
              style={[styles.navLabel, activeScreen === "postings" && styles.navLabelActive]}
            >
              Post
            </Text>
          </TouchableOpacity>
          {showAdmin ? (
            <TouchableOpacity
              onPress={() => handleNavigate("admin")}
              style={styles.navButton}
              accessible={true}
              accessibilityRole="button"
              accessibilityLabel="Admin panel"
              accessibilityState={{ selected: activeScreen === "admin" }}
            >
              <MaterialIcons
                name="admin-panel-settings"
                color={activeScreen === "admin" ? theme.primaryLight : theme.text}
                size={NAV_ICON_SIZE}
              />
              <Text
                numberOfLines={1}
                maxFontSizeMultiplier={NAV_LABEL_MAX_FONT_SCALE}
                style={[styles.navLabel, activeScreen === "admin" && styles.navLabelActive]}
              >
                Admin
              </Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              onPress={() => handleNavigate("profile")}
              style={styles.navButton}
              accessible={true}
              accessibilityRole="button"
              accessibilityLabel="View and edit profile"
              accessibilityState={{ selected: activeScreen === "profile" }}
            >
              <MaterialIcons
                name="person"
                color={activeScreen === "profile" ? theme.text : theme.textSecondary}
                size={NAV_ICON_SIZE}
              />
              <Text
                numberOfLines={1}
                maxFontSizeMultiplier={NAV_LABEL_MAX_FONT_SCALE}
                style={[styles.navLabel, activeScreen === "profile" && styles.navLabelActive]}
              >
                Profile
              </Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
    </View>
  );
}

function makeStyles(
  theme: AppTheme,
  centerButtonSize: number,
  centerSectionWidth: number,
  bottomInset: number
) {
  return StyleSheet.create({
    bottomNavContainer: {
      position: "absolute",
      left: 0,
      right: 0,
      bottom: -BOTTOM_NAV_OFFSET,
      zIndex: 100,
    },
    bottomNav: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      height: getBottomNavBarHeight(bottomInset),
      backgroundColor: theme.background,
      paddingHorizontal: 16,
      paddingBottom: getBottomNavSafeAreaPadding(bottomInset),
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      ...legacyTheme.shadows.lg,
      borderWidth: 1,
      borderColor: withAlpha(theme.primary, 0.25),
    },
    sideSection: {
      flex: 1,
      // Without minWidth:0 a flex row refuses to size below its content, which
      // is what let the side sections bleed into the center column.
      minWidth: 0,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-evenly",
    },
    centerSection: {
      width: centerSectionWidth,
      // Fixed column: never grow, never shrink, so the crosshair keeps its
      // exact center position no matter how wide the labels are.
      flexGrow: 0,
      flexShrink: 0,
      alignItems: "center",
      justifyContent: "center",
    },
    navButton: {
      // flex:1 + minWidth:0 makes each button take an equal share of its side
      // section and, critically, allows it to SHRINK. React Native defaults
      // flexShrink to 0, so the old fixed-padding buttons overflowed their
      // section and rendered over the center crosshair on narrow screens.
      flex: 1,
      minWidth: 0,
      paddingHorizontal: 4,
      paddingVertical: 6,
      borderRadius: 16,
      backgroundColor: "transparent",
      // Height (not width) now carries the 44pt touch-target guarantee; width
      // is whatever equal share the viewport allows, always >= 44 down to 320pt.
      minHeight: SIZING.MIN_TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: -BOTTOM_NAV_ITEM_LIFT,
    },
    navLabel: {
      fontSize: 12,
      fontWeight: '600',
      marginTop: 3,
      color: theme.textSecondary,
      textAlign: 'center',
      // Belt-and-braces: even if a label were wider than its share, it wraps to
      // ellipsis inside the button rather than pushing the layout sideways.
      width: '100%',
    },
    navLabelActive: {
      color: theme.text,
    },
    iconWrapper: {
      position: 'relative',
    },
    badge: {
      position: 'absolute',
      top: -6,
      right: -8,
      backgroundColor: theme.error,
      borderRadius: 10,
      minWidth: 18,
      height: 18,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 3,
      borderWidth: 1.5,
      borderColor: theme.background,
    },
    badgeText: {
      color: '#ffffff',
      fontSize: 11,
      fontWeight: '700',
      lineHeight: 13,
    },
    draftDot: {
      position: 'absolute',
      top: -2,
      right: -3,
      width: 10,
      height: 10,
      borderRadius: 5,
      backgroundColor: theme.primary,
      borderWidth: 1.5,
      borderColor: theme.background,
    },
    centerButton: {
      height: centerButtonSize,
      width: centerButtonSize,
      backgroundColor: withAlpha(theme.primary, 0.15),
      borderWidth: 2.5,
      borderColor: theme.primary,
      borderRadius: centerButtonSize / 2,
      alignItems: "center",
      justifyContent: "center",
      marginTop: -BOTTOM_NAV_ITEM_LIFT,
      ...legacyTheme.shadows.emerald,
      overflow: 'hidden',
    },
    centerButtonInner: {
      width: "100%",
      height: "100%",
      alignItems: "center",
      justifyContent: "center",
      borderRadius: centerButtonSize / 2,
    },
  });
}
