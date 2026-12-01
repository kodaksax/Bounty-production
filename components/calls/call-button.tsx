/**
 * The Call button. Two looks: an icon for a chat header, and a full-width
 * button for the job pages. It only draws; useCallLauncher decides whether
 * it shows and what a tap does.
 */
import * as React from 'react';
import { StyleSheet, TouchableOpacity } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import { PosterButton } from '../poster/poster-button';

const HINT = "Calls through a Bounty phone number. Neither of you sees the other's number.";

export function CallButton({
  variant,
  otherName,
  onPress,
  testID,
}: {
  variant: 'icon' | 'full';
  otherName: string;
  onPress: () => void;
  testID?: string;
}) {
  const { theme } = useAppThemeContext();
  const label = `Call ${otherName}`;
  if (variant === 'icon') {
    return (
      <TouchableOpacity
        onPress={onPress}
        style={styles.icon}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={HINT}
        hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
        testID={testID ?? 'call-button-icon'}
      >
        <MaterialIcons name="phone" size={24} color={theme.text} />
      </TouchableOpacity>
    );
  }
  return (
    <PosterButton
      kind="secondary"
      icon="phone"
      label={label}
      accessibilityHint={HINT}
      onPress={onPress}
      testID={testID ?? 'call-button-full'}
    />
  );
}

const styles = StyleSheet.create({
  icon: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
});
