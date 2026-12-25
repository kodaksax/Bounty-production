import { MaterialIcons } from '@expo/vector-icons';
import type { ComponentProps } from 'react';
import React, { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { statusToneColors } from './status-pill';
import {
  type VerificationBadge,
  type VerificationBadgeInput,
  getVerificationBadges,
} from '../../lib/utils/verification-badges';

type MaterialIconName = ComponentProps<typeof MaterialIcons>['name'];

const BADGE_ICONS: Record<string, MaterialIconName> = {
  email_confirmed: 'email',
  phone_verified: 'smartphone',
  id_verified: 'badge',
  age_verified: 'how-to-reg',
  profile_complete: 'person',
  trusted: 'verified-user',
};

// Every verification is the same kind of fact, so every earned one reads in
// the success tone and the icons tell them apart. (They were five stock
// Tailwind hues, several below AA as text on their own tint.)

interface VerificationBadgeChipsProps {
  input: VerificationBadgeInput;
  /**
   * Defaults to true (self-view: show all badges). When false, this is
   * someone else's profile — public_profiles never exposes
   * email_confirmed/phone_verified/age_verified (by design, to protect PII),
   * so those fields are always undefined here and their badges would always
   * render as permanently locked regardless of the real value. "Trusted"
   * requires all of them, so it's unearnable cross-user too. Only badges
   * this view can actually prove (id_verified, profile_complete) are shown.
   */
  isOwnProfile?: boolean;
  /**
   * Self-view only: false shows earned badges alone, for when a checklist on
   * the same screen already lists what is left (#1212).
   */
  showLocked?: boolean;
}

// Badges that require fields only ever selected for the viewer's own profile
// (see the comment above) — never render these cross-user, earned or not.
const OWN_PROFILE_ONLY_BADGES: ReadonlySet<string> = new Set([
  'email_confirmed',
  'phone_verified',
  'age_verified',
  'trusted',
]);

/**
 * Renders a row of verification badge chips.
 * Earned badges display in full color; unearned badges are muted/outlined
 * with a lock icon overlay.
 */
export function VerificationBadgeChips({ input, isOwnProfile = true, showLocked = true }: VerificationBadgeChipsProps) {
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  // Cross-user, only EARNED badges render. A locked "ID Verified" chip on a
  // stranger's profile reads as a credential at a glance; the owner sees the
  // locked ones as a to-do list, nobody else needs them (trust-spine T23).
  const badges = getVerificationBadges(input).filter((badge) =>
    isOwnProfile
      ? showLocked || badge.earned
      : badge.earned && !OWN_PROFILE_ONLY_BADGES.has(badge.id)
  );

  if (badges.length === 0) return null;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <MaterialIcons name="verified-user" size={16} color={theme.primaryLight} />
        <Text style={styles.title}>Verified by Bounty</Text>
      </View>
      <View style={styles.chips}>
        {badges.map((badge) => (
          <BadgeChip key={badge.id} badge={badge} />
        ))}
      </View>
    </View>
  );
}

function BadgeChip({ badge }: { badge: VerificationBadge }) {
  const { theme } = useAppThemeContext();
  const styles = makeStyles(theme);
  const { fg: color, bg } = statusToneColors(theme, 'success');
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
