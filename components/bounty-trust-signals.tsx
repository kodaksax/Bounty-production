import { MaterialIcons } from '@expo/vector-icons';
import React, { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { type PosterIdentity, useBountyTrustSignals } from '../hooks/useBountyTrustSignals';
import { FUNDING_COPY } from '../lib/strings/funding-copy';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';
import { VerificationBadge } from './ui/verification-badge';

export { FUNDING_COPY };

interface BountyTrustSignalsProps {
  bountyId: string | number;
  posterId?: string | null;
  /** Already-loaded public profile of the poster (account age + ID status). */
  poster?: PosterIdentity | null;
}

/**
 * What a hunter can check about a bounty before applying: whether the money
 * is actually held, and who the poster is in terms of evidence the server
 * holds (account age, earned ID verification, completed bounties, rating).
 *
 * Every line is read from the backend and omitted when the backend didn't
 * answer -- nothing here has a reassuring default. A brand-new poster with no
 * history reads as exactly that ("Joined today · No completed bounties
 * yet"). Unverified ID is silence, not a pill, same as the applicant card.
 * (trust-spine audit T10/T14, docs/trust-spine-audit-2026-09-30.md)
 */
export function BountyTrustSignals({ bountyId, posterId, poster }: BountyTrustSignalsProps) {
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const { fundingState, posterLine, idVerified } = useBountyTrustSignals({ bountyId, posterId, poster });
  const funding = fundingState ? FUNDING_COPY[fundingState] : null;

  if (!funding && !posterLine && !idVerified) return null;

  return (
    <View style={s.container}>
      {funding && (
        <View
          style={s.row}
          accessible
          accessibilityLabel={`${funding.title}. ${funding.body}`}
          testID="bounty-funding-state"
        >
          <MaterialIcons name={funding.icon} size={16} color={fundingState === 'held' ? theme.primary : theme.textSecondary} />
          <View style={s.rowText}>
            <Text style={s.title}>{funding.title}</Text>
            <Text style={s.body}>{funding.body}</Text>
          </View>
        </View>
      )}
      {(posterLine || idVerified) && (
        <View style={s.row} testID="bounty-poster-trust">
          <MaterialIcons name="person-outline" size={16} color={theme.textSecondary} />
          <View style={s.rowText}>
            <Text style={s.title}>About the poster</Text>
            {!!posterLine && <Text style={s.body}>{posterLine}</Text>}
            {idVerified && (
              <View style={s.badgeRow}>
                <VerificationBadge status="verified" size="small" showLabel showExplanation />
              </View>
            )}
          </View>
        </View>
      )}
    </View>
  );
}

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    container: {
      backgroundColor: t.surface,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: t.border,
      padding: 14,
      gap: 12,
      marginBottom: 16,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 10,
    },
    rowText: {
      flex: 1,
      gap: 2,
    },
    title: {
      color: t.text,
      fontSize: 14,
      fontWeight: '600',
    },
    body: {
      color: t.textSecondary,
      fontSize: 13,
      lineHeight: 18,
    },
    badgeRow: {
      flexDirection: 'row',
      marginTop: 4,
    },
  });
}
