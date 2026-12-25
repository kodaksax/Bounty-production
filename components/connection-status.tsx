/**
 * Connection Status Banner
 * Shows online/offline status with queued items count
 * Auto-dismisses when back online, persists when offline
 */

import { MaterialIcons } from '@expo/vector-icons';
import React, { useEffect, useState } from 'react';
import { Animated, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useOfflineMode } from '../hooks/useOfflineMode';
import { SIZING, SPACING, TYPOGRAPHY } from '../lib/constants/accessibility';
import { theme as legacyTheme } from '../lib/theme';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';


interface ConnectionStatusProps {
  /**
   * Whether to show count of queued items
   */
  showQueueCount?: boolean;

  /**
   * Auto-dismiss duration when back online (ms)
   */
  dismissDelay?: number;

  /**
   * How long the device must stay offline before the banner shows (ms).
   */
  offlineGraceMs?: number;
}

/**
 * Coming back from the background, iOS reports the internet unreachable for a
 * moment while the radio wakes up. Shown at once, that blip put "You're
 * offline" and then "Back online" on every resume (Replay Vision, 12-14).
 * Only the banner waits; the network state itself (queues, websocket) still
 * sees offline immediately.
 */
export const OFFLINE_BANNER_GRACE_MS = 2500;

/**
 * Connection status banner component
 * Appears at the top when offline, auto-dismisses when back online
 */
export function ConnectionStatus({
  showQueueCount = true,
  dismissDelay = 3000,
  offlineGraceMs = OFFLINE_BANNER_GRACE_MS,
}: ConnectionStatusProps = {}) {
  const { theme } = useAppThemeContext();
  const styles = React.useMemo(() => makeStyles(theme), [theme]);
  // Screens are edge-to-edge: the banner meets the top of the display, so its
  // colour runs under the status bar and its text sits below it.
  const insets = useSafeAreaInsets();
  const { isOnline: deviceOnline, queuedItemsCount, checkConnection, isChecking } = useOfflineMode();
  // Offline only once it has lasted the grace period; back online at once.
  const [offlineConfirmed, setOfflineConfirmed] = useState(false);
  useEffect(() => {
    if (deviceOnline) {
      setOfflineConfirmed(false);
      return;
    }
    const timer = setTimeout(() => setOfflineConfirmed(true), offlineGraceMs);
    return () => clearTimeout(timer);
  }, [deviceOnline, offlineGraceMs]);
  const isOnline = !offlineConfirmed;
  const [showStatus, setShowStatus] = useState(false);
  const [wasOffline, setWasOffline] = useState(false);
  const slideAnim = React.useRef(new Animated.Value(-(100 + insets.top))).current;

  // Track online/offline transitions
  useEffect(() => {
    if (!isOnline) {
      // Going offline - show banner
      setShowStatus(true);
      setWasOffline(true);

      // Slide down
      Animated.timing(slideAnim, {
        toValue: 0,
        duration: 300,
        useNativeDriver: true,
      }).start();
    } else if (wasOffline) {
      // Coming back online - show briefly then hide
      setShowStatus(true);

      // Slide down
      Animated.timing(slideAnim, {
        toValue: 0,
        duration: 300,
        useNativeDriver: true,
      }).start();

      // Auto-dismiss after delay
      const timer = setTimeout(() => {
        // Slide up
        Animated.timing(slideAnim, {
          toValue: -(100 + insets.top),
          duration: 300,
          useNativeDriver: true,
        }).start(() => {
          setShowStatus(false);
          setWasOffline(false);
        });
      }, dismissDelay);

      return () => clearTimeout(timer);
    }
  }, [isOnline, wasOffline, dismissDelay, slideAnim, insets.top]);

  if (!showStatus) return null;

  const backgroundColor = isOnline ? theme.successTint : theme.errorTint;
  const contentColor = isOnline ? theme.successText : theme.errorText;
  const icon = isOnline ? 'wifi' : 'wifi-off';
  const message = isOnline
    ? 'Back online'
    : queuedItemsCount > 0
      ? `You're offline. ${queuedItemsCount} ${queuedItemsCount === 1 ? 'item' : 'items'} queued.`
      : "You're offline. Some features unavailable.";

  return (
    <Animated.View
      style={[
        styles.container,
        {
          paddingTop: insets.top + SPACING.COMPACT_GAP,
          backgroundColor,
          transform: [{ translateY: slideAnim }],
        },
      ]}
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
    >
      <View style={styles.content}>
        <MaterialIcons
          name={icon}
          size={18}
          color={contentColor}
          accessibilityElementsHidden
        />
        <Text
          style={[styles.message, { color: contentColor }]}
          accessibilityRole="text"
        >
          {message}
        </Text>

        {!isOnline && (
          <TouchableOpacity
            onPress={checkConnection}
            style={styles.retryButton}
            activeOpacity={0.7}
            disabled={isChecking}
            accessibilityRole="button"
            accessibilityLabel="Retry connection"
            accessibilityHint="Check if connection is available"
          >
            <MaterialIcons
              name="refresh"
              size={18}
              color={contentColor}
            />
          </TouchableOpacity>
        )}
      </View>
    </Animated.View>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
  container: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 1000,
    paddingVertical: SPACING.COMPACT_GAP,
    paddingHorizontal: SPACING.ELEMENT_GAP,
    ...legacyTheme.shadows.lg,
  },

  content: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: SPACING.COMPACT_GAP,
  },
  message: {
    fontSize: TYPOGRAPHY.SIZE_SMALL,
    fontWeight: '600',
  },
  retryButton: {
    padding: SPACING.COMPACT_GAP,
    minWidth: SIZING.MIN_TOUCH_TARGET,
    minHeight: SIZING.MIN_TOUCH_TARGET,
    justifyContent: 'center',
    alignItems: 'center',
    marginLeft: SPACING.COMPACT_GAP,
  },
});
}
