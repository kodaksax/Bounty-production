/**
 * Back and "Bounty Details", above a job someone is looking at. Its own
 * component so the loading screen can show the real one: the way back works
 * before the job has loaded.
 */
import { MaterialIcons } from '@expo/vector-icons';
import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';

export function BountyDetailHeader({ onBack }: { onBack: () => void }) {
  const { theme } = useAppThemeContext();
  return (
    <View style={styles.header}>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel="Go back"
        style={styles.backIcon}
        onPress={onBack}
      >
        <View style={[styles.backIconBg, { backgroundColor: theme.overlay }]}>
          <MaterialIcons name="arrow-back" size={24} color={theme.text} />
        </View>
      </TouchableOpacity>
      <Text style={[styles.title, { color: theme.text }]}>Bounty Details</Text>
      {/* Centres the title. */}
      <View style={styles.spacer} />
    </View>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 16,
  },
  backIcon: { padding: 4 },
  backIconBg: { width: 40, height: 40, borderRadius: 20, justifyContent: 'center', alignItems: 'center' },
  title: { fontSize: 18, fontWeight: '700', letterSpacing: 0.5 },
  spacer: { width: 40 },
});
