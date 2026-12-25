import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import React from 'react';
import { Platform, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import { HEADER_HEIGHT } from './styles';

/**
 * Close, share and report. Floats over the photo as round buttons, and turns
 * into a bar with the job's pay and title once they have scrolled away.
 */
export function DetailHeader({
  overPhoto,
  title,
  onClose,
  onShare,
  onReport,
}: {
  overPhoto: boolean;
  /** Shown once the real title is off-screen; null until then. */
  title: string | null;
  onClose: () => void;
  onShare: () => void;
  onReport: () => void;
}) {
  const { theme } = useAppThemeContext();
  const floating = overPhoto && !title;
  const button = (icon: 'close' | 'ios-share' | 'share' | 'outlined-flag', label: string, onPress: () => void) => (
    <TouchableOpacity onPress={onPress} style={styles.target} accessibilityRole="button" accessibilityLabel={label}>
      <View style={[styles.chip, floating && { backgroundColor: theme.surface }]}>
        <MaterialIcons name={icon} size={21} color={theme.text} />
      </View>
    </TouchableOpacity>
  );
  return (
    <View
      style={[
        styles.header,
        !floating && { backgroundColor: theme.surface },
        !!title && { borderBottomColor: theme.border },
      ]}
      pointerEvents="box-none"
    >
      {button('close', 'Close', onClose)}
      <Text
        style={[styles.title, { color: theme.text }]}
        numberOfLines={1}
        maxFontSizeMultiplier={1.4}
        // The title itself is in the content; this repeats it for sighted readers.
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        {title ?? ''}
      </Text>
      {button(Platform.OS === 'ios' ? 'ios-share' : 'share', 'Share bounty', onShare)}
      {button('outlined-flag', 'Report bounty', onReport)}
    </View>
  );
}

const styles = StyleSheet.create({
  header: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 2,
    height: HEADER_HEIGHT,
    paddingHorizontal: 8,
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'transparent',
  },
  target: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  chip: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  title: { flex: 1, paddingHorizontal: 6, fontSize: 16, fontWeight: '600' },
});
