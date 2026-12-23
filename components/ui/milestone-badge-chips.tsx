import { MaterialIcons } from '@expo/vector-icons';
import type { ComponentProps } from 'react';
import React, { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { statusToneColors, type StatusTone } from './status-pill';
import {
  type MilestoneBadge,
  type MilestoneBadgeInput,
  getMilestoneBadges,
} from '../../lib/utils/verification-badges';

type MaterialIconName = ComponentProps<typeof MaterialIcons>['name'];

const BADGE_ICONS: Record<string, MaterialIconName> = {
  first_bounty_posted: 'flag',
  bounties_completed_5: 'workspace-premium',
  top_rated: 'star',
};

// Semantic tones instead of stock Tailwind hues: progress milestones are
// success, the rating star is the one warm accent.
const BADGE_TONES: Record<string, StatusTone> = {
  first_bounty_posted: 'success',
  bounties_completed_5: 'success',
  top_rated: 'warning',
};

interface MilestoneBadgeChipsProps {
  input: MilestoneBadgeInput;
  /**
   * Defaults to true (self-view): locked milestones show as goals. On someone
   * else's profile only earned milestones render, and the section disappears
   * when there are none — a locked "Top Rated" next to "Jobs Completed 0"
   * read as a claim (trust-spine audit T23).
   */
  isOwnProfile?: boolean;
  /**
   * Self-view only: false shows earned milestones alone, for when a checklist
   * on the same screen already lists what is left (#1212).
   */
  showLocked?: boolean;
}

/**
 * Renders a row of marketplace-activity milestone badge chips — same
 * earned/muted-with-lock visual pattern as VerificationBadgeChips, but for a
 * conceptually distinct set (real deterministic activity, not identity/KYC).
 */
export function MilestoneBadgeChips({ input, isOwnProfile = true, showLocked = true }: MilestoneBadgeChipsProps) {
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const badges = getMilestoneBadges(input).filter((badge) => (isOwnProfile && showLocked) || badge.earned);

  if (badges.length === 0) return null;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <MaterialIcons name="military-tech" size={16} color={theme.primaryLight} />
        <Text style={styles.title}>Bounty history</Text>
      </View>
      <View style={styles.chips}>
        {badges.map((badge) => (
          <BadgeChip key={badge.id} badge={badge} />
        ))}
      </View>
    </View>
  );
}

function BadgeChip({ badge }: { badge: MilestoneBadge }) {
  const { theme } = useAppThemeContext();
  const styles = makeStyles(theme);
  const { fg: color, bg } = statusToneColors(theme, BADGE_TONES[badge.id] ?? 'success');
  const iconName: MaterialIconName = BADGE_ICONS[badge.id] ?? 'help-outline';

  if (badge.earned) {
    return (
      <View
        style={[styles.chip, { backgroundColor: bg }]}
        accessible={true}
        accessibilityRole="text"
        accessibilityLabel={`${badge.label} earned`}
      >
        <MaterialIcons name={iconName} size={14} color={color} />
        <Text style={[styles.chipLabel, { color }]}>{badge.label}</Text>
      </View>
    );
  }

  return (
    <View
      style={[styles.chip, styles.chipUnearned]}
      accessible={true}
      accessibilityRole="text"
      accessibilityLabel={`${badge.label} not yet earned`}
    >
      <MaterialIcons name={iconName} size={14} color={theme.textSecondary} />
      <Text style={styles.chipLabelUnearned}>{badge.label}</Text>
      <MaterialIcons name="lock" size={11} color={theme.textSecondary} style={styles.lockIcon} />
    </View>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    container: {
      marginBottom: 8,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      marginBottom: 8,
    },
    title: {
      fontSize: 13,
      fontWeight: '600',
      color: theme.text,
    },
    chips: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    // Fills, no outlines. Earned badges take a semantic tone; locked ones
    // sit on the neutral tint so the earned ones carry the colour.
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 999,
      gap: 5,
    },
    chipUnearned: {
      backgroundColor: theme.neutralTint,
    },
    chipLabel: {
      fontSize: 12,
      fontWeight: '600',
    },
    chipLabelUnearned: {
      fontSize: 12,
      fontWeight: '600',
      color: theme.textSecondary,
    },
    lockIcon: {
      marginLeft: 1,
    },
  });
}
