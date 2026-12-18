/**
 * The answers to "How did you hear about Bounty?", and the Skip that always
 * comes after them. One tap on an answer is the answer: no confirm button.
 *
 * Shared by the onboarding step and the post-publish card, so both offer the
 * same options in the same order for the whole app session.
 *
 * Text is never clipped: the pills have a minimum height, not a fixed one, and
 * wrap onto as many rows as the text size needs.
 */
import { useMemo } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  getSessionAcquisitionOptions,
  type AcquisitionSource,
} from '../../lib/onboarding/acquisition-question';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';

/** At or above the 44pt minimum tap target. */
export const ACQUISITION_TAP_TARGET = 48;

export function AcquisitionOptions({ onSelect }: { onSelect: (source: AcquisitionSource) => void }) {
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);

  return (
    <View style={styles.options}>
      {getSessionAcquisitionOptions().map(option => (
        <TouchableOpacity
          key={option.value}
          style={styles.option}
          onPress={() => onSelect(option.value)}
          activeOpacity={0.85}
          accessibilityRole="button"
          accessibilityLabel={option.label}
        >
          <Text style={styles.optionText}>{option.label}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

export function AcquisitionSkip({ onSkip }: { onSkip: () => void }) {
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);

  return (
    <TouchableOpacity
      style={styles.skip}
      onPress={onSkip}
      accessibilityRole="button"
      accessibilityLabel="Skip this question"
    >
      <Text style={styles.skipText}>Skip</Text>
    </TouchableOpacity>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    options: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 10,
    },
    option: {
      minHeight: ACQUISITION_TAP_TARGET,
      maxWidth: '100%',
      justifyContent: 'center',
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderWidth: 1.5,
      borderColor: theme.border,
      borderRadius: theme.radius.xl,
      backgroundColor: theme.surface,
    },
    optionText: {
      fontSize: 15,
      fontWeight: '600',
      color: theme.text,
    },
    skip: {
      minHeight: ACQUISITION_TAP_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: 10,
    },
    skipText: {
      fontSize: 15,
      fontWeight: '600',
      color: theme.textSecondary,
    },
  });
}
