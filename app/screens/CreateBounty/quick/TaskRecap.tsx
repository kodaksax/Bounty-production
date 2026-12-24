import { MaterialIcons } from '@expo/vector-icons';
import React, { useMemo } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAppThemeContext } from '../../../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../../../lib/themes/types';

interface TaskRecapProps {
  icon?: keyof typeof MaterialIcons.glyphMap;
  title: string;
  description?: string | null;
  onEdit: () => void;
  disabled?: boolean;
  /** Prefix for the block's and its Edit's testIDs. */
  testID: string;
}

/**
 * The job as it stands, with a way back to change it. Shown on step 2 after a
 * template tap, and on step 3 over "Post Bounty" for everyone: step 3 used to
 * publish without saying what, so a poster whose title had been swapped by a
 * template only found out from the live bounty (2026-12-23).
 */
export function TaskRecap({ icon = 'assignment', title, description, onEdit, disabled = false, testID }: TaskRecapProps) {
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const detail = description?.trim();
  return (
    <View style={styles.box} testID={`${testID}-task-summary`}>
      <MaterialIcons name={icon} size={18} color={theme.primary} style={styles.icon} />
      <View style={styles.text}>
        <Text style={styles.title} numberOfLines={2}>
          {title}
        </Text>
        {detail ? (
          <Text style={styles.detail} numberOfLines={2}>
            {detail}
          </Text>
        ) : null}
      </View>
      <TouchableOpacity
        onPress={onEdit}
        disabled={disabled}
        hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
        accessibilityRole="button"
        accessibilityLabel="Edit what you need done"
        accessibilityState={{ disabled }}
        testID={`${testID}-edit-task`}
      >
        <Text style={styles.edit}>Edit</Text>
      </TouchableOpacity>
    </View>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    box: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      paddingHorizontal: 18,
      paddingVertical: 14,
      marginBottom: 18,
      borderRadius: 20,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.border,
    },
    icon: { marginTop: 2 },
    text: { flex: 1, marginLeft: 12, marginRight: 12 },
    title: { fontSize: 16, fontWeight: '700', color: theme.text },
    detail: { marginTop: 2, fontSize: 14, lineHeight: 20, color: theme.textSecondary },
    edit: { fontSize: 15, fontWeight: '700', color: theme.primary },
  });
}
