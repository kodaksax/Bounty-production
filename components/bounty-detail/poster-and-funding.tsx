import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import React, { useMemo, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { type PosterIdentity, useBountyTrustSignals } from '../../hooks/useBountyTrustSignals';
import { FUNDING_COPY } from '../../lib/strings/funding-copy';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import { Avatar, AvatarFallback, AvatarImage } from '../ui/avatar';
import { LiveText } from '../ui/live-motion';
import { Skeleton, SkeletonLine } from '../ui/skeleton';
import { makeDetailStyles } from './styles';

/** Keeps "3 completed bounties" whole: the line may only wrap at a " · ". */
const keepPartsWhole = (line: string) =>
  line
    .split(' · ')
    .map((part) => part.replace(/ /g, '\u00a0'))
    .join(' · ');

/**
 * Who posted it, and whether the money is held, in two quiet rows. Every
 * claim comes from useBountyTrustSignals and is left out when the backend
 * didn't answer. The full funding sentence is one tap away and is always
 * read out by a screen reader.
 */
export function PosterAndFunding({
  bountyId,
  posterId,
  poster,
  loading,
  name,
  avatarUrl,
  onOpenProfile,
}: {
  bountyId: string | number;
  posterId: string | null;
  poster?: PosterIdentity | null;
  loading: boolean;
  name: string;
  avatarUrl?: string | null;
  onOpenProfile: () => void;
}) {
  const { theme } = useAppThemeContext();
  const d = useMemo(() => makeDetailStyles(theme), [theme]);
  const { fundingState, posterLine, idVerified } = useBountyTrustSignals({ bountyId, posterId, poster });
  const [open, setOpen] = useState(false);
  const funding = fundingState ? FUNDING_COPY[fundingState] : null;
  const unfunded = fundingState === 'not_held';

  return (
    <View style={[styles.wrap, { borderColor: theme.border }]}>
      <TouchableOpacity
        style={[d.row, styles.poster]}
        onPress={onOpenProfile}
        // No profile to open without an id; while loading, a second tap would open it twice.
        disabled={!posterId || loading}
        accessibilityRole="button"
        accessibilityLabel={[name, idVerified && 'ID verified', posterLine].filter(Boolean).join('. ')}
        accessibilityHint="Opens their profile"
        testID="bounty-poster-trust"
      >
        {loading ? (
          <>
            <Skeleton style={styles.avatar} />
            <View>
              <SkeletonLine lineHeight={20} width={120} />
              <SkeletonLine lineHeight={16} width={160} />
            </View>
          </>
        ) : (
          <>
            <Avatar style={styles.avatar}>
              <AvatarImage src={avatarUrl || '/placeholder.svg?height=40&width=40'} alt={name} />
              <AvatarFallback style={[styles.avatarFallback, { backgroundColor: theme.surfaceSecondary }]}>
                <Text style={[styles.initials, { color: theme.text }]} maxFontSizeMultiplier={1.2}>
                  {name.substring(0, 2).toUpperCase()}
                </Text>
              </AvatarFallback>
            </Avatar>
            <View style={d.flex}>
              <View style={styles.nameLine}>
                <LiveText style={d.strong}>{name}</LiveText>
                {idVerified && (
                  <View style={[d.row, styles.verified]}>
                    <MaterialIcons name="verified" size={16} color={theme.primaryLight} />
                    <Text style={[d.meta, { color: theme.primaryLight }]}>ID verified</Text>
                  </View>
                )}
              </View>
              {!!posterLine && <Text style={d.meta}>{keepPartsWhole(posterLine)}</Text>}
            </View>
            {!!posterId && <MaterialIcons name="chevron-right" size={22} color={theme.textSecondary} />}
          </>
        )}
      </TouchableOpacity>

      {funding && (
        <>
          <TouchableOpacity
            style={[d.row, styles.funding]}
            onPress={() => setOpen((v) => !v)}
            accessibilityRole="button"
            accessibilityLabel={`${funding.title}. ${funding.body}`}
            accessibilityState={{ expanded: open }}
            testID="bounty-funding-state"
          >
            <View style={styles.fundingIcon}>
              <MaterialIcons
                name={funding.icon}
                size={20}
                color={unfunded ? theme.warningText : fundingState === 'held' ? theme.primaryLight : theme.textSecondary}
              />
            </View>
            <Text style={[d.meta, d.flex, styles.fundingText, { color: unfunded ? theme.warningText : theme.text }]}>
              {funding.short}
            </Text>
            <MaterialIcons name="info-outline" size={18} color={theme.textSecondary} style={styles.info} />
          </TouchableOpacity>
          {open && <Text style={[d.meta, styles.fundingBody]}>{funding.body}</Text>}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    marginTop: 14,
    paddingVertical: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  poster: { gap: 12, minHeight: 60, paddingVertical: 6 },
  avatar: { width: 40, height: 40, borderRadius: 20 },
  avatarFallback: { alignItems: 'center', justifyContent: 'center' },
  initials: { fontSize: 14, fontWeight: '700' },
  nameLine: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 6 },
  verified: { gap: 3 },
  funding: { gap: 12, minHeight: 44, paddingVertical: 6 },
  fundingIcon: { width: 40, alignItems: 'center' },
  fundingText: { fontWeight: '600' },
  info: { marginRight: 2 },
  fundingBody: { marginLeft: 52, marginBottom: 10 },
});
