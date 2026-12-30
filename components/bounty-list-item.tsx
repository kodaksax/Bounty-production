'use client';

import { MaterialIcons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Dimensions, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useNormalizedProfile } from '../hooks/useNormalizedProfile';
import { SPACING } from '../lib/constants/accessibility';
import { useHapticFeedback } from '../lib/haptic-feedback';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';
import { formatBountyWhere } from '../lib/utils/bounty-distance';
import { getScheduleChip, scheduleChipIcon } from '../lib/utils/schedule-utils';
import { BountyDetailModal } from './bountydetailmodal';
import { useModalOrigin } from './ui/app-modal';
import { LiveText } from './ui/live-motion';
import { Avatar, AvatarFallback, AvatarImage } from './ui/avatar';
import { withAlpha } from '../lib/utils';
import { OFFER_COPY } from '../lib/strings/offer-copy';
import { feedTakeHome } from '../lib/utils/hunter-stage-copy';
import { OwnBountyEditButton } from './own-bounty-edit-button';

const { width: SCREEN_WIDTH } = Dimensions.get('window');

export interface BountyListItemProps {
  id: string | number;
  title: string;
  username?: string;
  price: number;
  distance: number | null;
  location?: string | null;
  description?: string;
  isForHonor?: boolean;
  /** bounties.payment_architecture_version, for the job detail's "how you get paid". */
  paymentArchitectureVersion?: number | null;
  user_id?: string | null;
  work_type?: 'online' | 'in_person';
  poster_avatar?: string | null;
  // Schedule fields (Phase 1: time as first-class citizen)
  schedule_type?: 'asap' | 'scheduled' | 'flexible' | null;
  start_date?: string | null;
  end_date?: string | null;
  duration_minutes?: number | null;
  is_time_sensitive?: boolean;
  /** Listing is missing scope / location / timing — badge it and (in the feed)
   * rank it below complete ones. See lib/utils/bounty-completeness.ts. */
  incomplete?: boolean;
  /** Compact "No location or timing" summary shown next to the badge. */
  missingSummary?: string;
  category?: string;
  createdAt?: string;
  /** 0-based index in the feed's rendered order — forwarded to bounty_viewed
   * as position_in_list. See components/bounty-feed.tsx. */
  position?: number;
  /**
   * Looks the position up when the card is opened, instead of `position`. A
   * live arrival moves every row down one; as a prop that would re-render every
   * card on screen for a number only analytics reads.
   */
  getPosition?: (id: string | number) => number | undefined;
  /** bounty-ranking-v2 experiment arm this card was rendered under, if any. */
  rankingVariant?: 'control' | 'test';
  /** Pre-jitter rank_score from the ranking-v2 formula, for bounty_viewed debugging. */
  rankScore?: number;
  /** Set only on the first card of a dormant/honor section — renders a small
   * divider caption so the section boundary is visible without breaking this
   * list's paging/snap layout (see components/bounty-feed.tsx). */
  sectionLabel?: 'dormant' | 'honor';
}

function BountyListItemComponent({
  id,
  title,
  username,
  price,
  distance,
  location,
  description,
  isForHonor,
  paymentArchitectureVersion,
  user_id,
  work_type,
  poster_avatar,
  schedule_type,
  start_date,
  end_date,
  duration_minutes,
  is_time_sensitive,
  incomplete,
  missingSummary,
  category,
  createdAt,
  position,
  getPosition,
  rankingVariant,
  rankScore,
  sectionLabel,
}: BountyListItemProps) {
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);

  const [showDetail, setShowDetail] = useState(false);
  const router = useRouter();
  const { triggerHaptic } = useHapticFeedback();
  const hasJoinedPosterIdentity = typeof username === 'string' && poster_avatar !== undefined;
  const { profile: posterProfile, loading: profileLoading } = useNormalizedProfile(
    user_id ?? undefined,
    // Skip the Supabase profile lookup when the bounty row already carries
    // both username and avatar state from the feed JOIN — this prevents N
    // concurrent network calls for N visible list items on every feed load,
    // including rows where the avatar is explicitly null.
    { enabled: !hasJoinedPosterIdentity }
  );
  // Empty while the name is looked up. It is also handed to the detail sheet,
  // which looks the poster up itself when it gets none.
  const [resolvedUsername, setResolvedUsername] = useState<string>(username || '');
  const avatarUrl = poster_avatar || posterProfile?.avatar;

  // Derive time chip — prefer structured schedule fields, fall back to is_time_sensitive
  const scheduleChip = useMemo(() => {
    if (schedule_type) {
      return getScheduleChip(schedule_type, start_date, end_date, duration_minutes);
    }
    if (is_time_sensitive) {
      return { label: 'URGENT', icon: '🔴', variant: 'urgent' as const };
    }
    return null;
  }, [schedule_type, start_date, end_date, duration_minutes, is_time_sensitive]);

  useEffect(() => {
    if (username) {
      setResolvedUsername(username);
      return;
    }
    if (posterProfile?.username) {
      setResolvedUsername(posterProfile.username);
      return;
    }
    setResolvedUsername(profileLoading ? '' : 'Anonymous');
  }, [username, posterProfile?.username, profileLoading]);

  const handleAvatarPress = useCallback(
    (e: any) => {
      e.stopPropagation();
      triggerHaptic('light');
      if (user_id) router.push(`/profile/${user_id}`);
    },
    [user_id, router, triggerHaptic]
  );

  // The detail dialog grows out of the button that opened it.
  const { originRef, origin, openFrom } = useModalOrigin<React.ComponentRef<typeof TouchableOpacity>>();

  const handleBountyPress = useCallback(() => {
    triggerHaptic('light');
    openFrom(() => setShowDetail(true));
  }, [triggerHaptic, openFrom]);

  return (
    <>
      <View style={s.page}>
        {/* Top: poster info */}
        <View style={s.posterRow}>
          <TouchableOpacity
            onPress={handleAvatarPress}
            disabled={!user_id}
            style={s.avatarWrap}
            accessibilityRole="button"
            accessibilityLabel={`View ${resolvedUsername || 'the poster'}'s profile`}
          >
            <Avatar style={s.avatar}>
              <AvatarImage
                src={avatarUrl || '/placeholder.svg?height=48&width=48'}
                alt={resolvedUsername}
              />
              <AvatarFallback style={s.avatarFallback}>
                <Text style={s.avatarText}>{resolvedUsername.substring(0, 2).toUpperCase()}</Text>
              </AvatarFallback>
            </Avatar>
          </TouchableOpacity>
          <View>
            <LiveText style={s.posterName}>{resolvedUsername || ' '}</LiveText>
            <Text style={s.posterLabel}>{OFFER_COPY.postedAJob}</Text>
          </View>
          <View style={s.workTypeBadge}>
            {work_type === 'online' ? (
              <View style={s.onlineBadge}>
                <MaterialIcons name="wifi" size={12} color={theme.primaryLight} />
                <Text style={s.onlineText}>Online</Text>
              </View>
            ) : (
              <View style={s.inPersonBadge}>
                <MaterialIcons name="near-me" size={12} color={theme.primaryLight} />
                <Text style={s.inPersonText}>In person</Text>
              </View>
            )}
          </View>
        </View>

        {/* Center: main content */}
        <View style={s.mainContent}>
          {sectionLabel && (
            <Text style={s.sectionLabel} accessibilityRole="header">
              {sectionLabel === 'honor' ? 'Honor bounties' : 'Quieter bounties'}
            </Text>
          )}
          <View style={s.titleRow}>
            <LiveText style={s.title}>{title}</LiveText>
            {isForHonor && (
              <View style={s.honorBadgeLarge}>
                <MaterialIcons name="favorite" size={16} color={theme.primaryLight} />
                <Text style={s.honorBadgeLargeText}>For Honor</Text>
              </View>
            )}
          </View>

          {description ? (
            <LiveText style={s.description} numberOfLines={4}>
              {description}
            </LiveText>
          ) : null}

          {incomplete && (
            <View style={s.limitedBadge} accessibilityRole="text">
              <MaterialIcons name="info-outline" size={14} color={theme.textSecondary} />
              <Text style={s.limitedBadgeText} numberOfLines={1}>
                Limited details{missingSummary ? ` · ${missingSummary}` : ''}
              </Text>
            </View>
          )}

          <View style={s.locationRow}>
            {work_type !== 'online' && (
              <>
                <MaterialIcons name="near-me" size={14} color={theme.textSecondary} />
                <LiveText style={s.locationText} numberOfLines={1}>
                  {formatBountyWhere(distance, location) ?? 'Location to be confirmed'}
                </LiveText>
              </>
            )}
            {scheduleChip && (
              <View
                style={[
                  s.scheduleChip,
                  scheduleChip.variant === 'urgent'  && s.scheduleChipUrgent,
                  scheduleChip.variant === 'warning' && s.scheduleChipWarning,
                  scheduleChip.variant === 'muted'   && s.scheduleChipMuted,
                ]}
              >
                <MaterialIcons
                  name={scheduleChipIcon(scheduleChip.variant)}
                  size={12}
                  color={theme.textSecondary}
                />
                <LiveText style={s.scheduleChipText}>{scheduleChip.label}</LiveText>
              </View>
            )}
          </View>
        </View>

        {/* Bottom: price + CTA */}
        <View style={s.footer}>
          <View style={s.priceBlock}>
            {isForHonor ? (
              <>
                <Text style={s.priceLabel}>Reward</Text>
                <Text style={s.priceValueHonor}>Honor</Text>
              </>
            ) : (
              <>
                <Text style={s.priceLabel}>Reward</Text>
                <LiveText style={s.priceValue}>${price}</LiveText>
                {!!feedTakeHome(price) && (
                  <Text style={s.takeHome} testID="feed-take-home">{feedTakeHome(price)}</Text>
                )}
              </>
            )}
          </View>
          <View style={s.actions}>
            {/* The poster's own bounty: fix it from the feed (opens the job page's editor). */}
            <OwnBountyEditButton bountyId={id} posterId={user_id} source="feed_card" title={title} />
            <TouchableOpacity
              ref={originRef}
              style={s.applyButton}
              onPress={handleBountyPress}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel={OFFER_COPY.seeJobLabel(title)}
            >
              <Text style={s.applyButtonText}>{OFFER_COPY.seeJob}</Text>
              <MaterialIcons name="arrow-forward" size={18} color={theme.onPrimary} />
            </TouchableOpacity>
          </View>
        </View>
      </View>

      {showDetail && (
        <BountyDetailModal
          origin={origin}
          bounty={{
            id,
            username: resolvedUsername,
            title,
            price,
            distance,
            location: location ?? undefined,
            description,
            user_id,
            work_type,
            poster_avatar: poster_avatar ?? undefined,
            is_for_honor: isForHonor,
            payment_architecture_version: paymentArchitectureVersion ?? undefined,
            category,
            created_at: createdAt,
            position_in_list: getPosition?.(id) ?? position,
            ranking_variant: rankingVariant,
            rank_score: rankScore,
          }}
          onClose={() => setShowDetail(false)}
        />
      )}
    </>
  );
}

export const BountyListItem = React.memo(
  BountyListItemComponent,
  (prev, next) =>
    prev.id === next.id &&
    prev.title === next.title &&
    prev.username === next.username &&
    prev.price === next.price &&
    prev.distance === next.distance &&
    prev.location === next.location &&
    prev.description === next.description &&
    prev.isForHonor === next.isForHonor &&
    prev.paymentArchitectureVersion === next.paymentArchitectureVersion &&
    prev.user_id === next.user_id &&
    prev.work_type === next.work_type &&
    prev.poster_avatar === next.poster_avatar &&
    prev.schedule_type === next.schedule_type &&
    prev.start_date === next.start_date &&
    prev.end_date === next.end_date &&
    prev.duration_minutes === next.duration_minutes &&
    prev.is_time_sensitive === next.is_time_sensitive &&
    prev.incomplete === next.incomplete &&
    prev.missingSummary === next.missingSummary &&
    prev.category === next.category &&
    prev.createdAt === next.createdAt &&
    prev.position === next.position &&
    prev.getPosition === next.getPosition &&
    prev.rankingVariant === next.rankingVariant &&
    prev.rankScore === next.rankScore &&
    prev.sectionLabel === next.sectionLabel
);

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    page: {
      flex: 1,
      backgroundColor: t.background,
      paddingHorizontal: SPACING.SCREEN_HORIZONTAL,
      paddingVertical: 24,
      paddingBottom: 120,
      justifyContent: 'space-between',
    },

    // Poster row
    posterRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      marginTop: 8,
    },
    avatarWrap: {},
    avatar: {
      width: 48,
      height: 48,
      borderRadius: 24,
    },
    avatarFallback: {
      backgroundColor: t.surfaceSecondary,
      justifyContent: 'center',
      alignItems: 'center',
      width: 48,
      height: 48,
      borderRadius: 24,
    },
    avatarText: {
      fontSize: 14,
      fontWeight: '700',
      color: t.primaryLight,
    },
    posterName: {
      fontSize: 15,
      fontWeight: '700',
      color: t.text,
    },
    posterLabel: {
      fontSize: 12,
      color: t.textSecondary,
      marginTop: 1,
    },
    workTypeBadge: {
      marginLeft: 'auto',
    },
    // Meta pills are fills, never outlines.
    onlineBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      backgroundColor: t.primaryTint,
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 999,
    },
    onlineText: {
      fontSize: 12,
      fontWeight: '600',
      color: t.primaryLight,
    },
    inPersonBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      backgroundColor: t.primaryTint,
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 999,
    },
    inPersonText: {
      fontSize: 12,
      fontWeight: '600',
      color: t.primaryLight,
    },

    // Main content
    mainContent: {
      gap: 12,
      marginTop: 16,
    },
    titleRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: 12,
    },
    honorBadgeLarge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      backgroundColor: t.primaryTint,
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 999,
      alignSelf: 'flex-start',
    },
    honorBadgeLargeText: {
      color: t.primaryLight,
      fontWeight: '700',
      fontSize: 13,
    },
    title: {
      fontSize: 28,
      fontWeight: '800',
      color: t.text,
      letterSpacing: -0.5,
      lineHeight: 34,
      flex: 1,
    },
    description: {
      fontSize: 15,
      color: t.textSecondary,
      lineHeight: 22,
    },
    locationRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    sectionLabel: {
      fontSize: 12,
      fontWeight: '700',
      letterSpacing: 0.4,
      textTransform: 'uppercase',
      color: t.textSecondary,
      marginBottom: 8,
    },
    limitedBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: 5,
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: t.warningTint,
    },
    limitedBadgeText: {
      fontSize: 12,
      fontWeight: '600',
      color: t.warningText,
      flexShrink: 1,
    },
    locationText: {
      fontSize: 13,
      color: t.textSecondary,
      fontWeight: '500',
      flexShrink: 1,
    },
    scheduleChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 12,
      backgroundColor: t.isDark ? withAlpha(t.text, 0.08) : 'rgba(0,0,0,0.06)',
    },
    scheduleChipUrgent: {
      backgroundColor: t.isDark ? withAlpha(t.error, 0.2) : withAlpha(t.error, 0.1),
    },
    scheduleChipWarning: {
      backgroundColor: t.isDark ? withAlpha(t.warning, 0.2) : withAlpha(t.warning, 0.1),
    },
    scheduleChipMuted: {
      backgroundColor: t.isDark ? withAlpha(t.text, 0.06) : 'rgba(0,0,0,0.04)',
    },
    scheduleChipText: {
      fontSize: 12,
      fontWeight: '700',
      color: t.textSecondary,
    },

    // Footer
    footer: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      backgroundColor: t.surface,
      borderRadius: 16,
      padding: 16,
      borderWidth: 1,
      ...t.insetBorder,
      ...t.shadows.md,
      shadowOpacity: t.isDark ? 0 : 0.06,
    },
    priceBlock: {
      gap: 2,
    },
    priceLabel: {
      ...t.textStyles.caption,
      fontWeight: '500',
      color: t.textSecondary,
    },
    priceValue: {
      fontSize: 26,
      fontWeight: '800',
      color: t.primaryLight,
    },
    takeHome: {
      fontSize: 15,
      fontWeight: '700',
      color: t.text,
    },
    priceValueHonor: {
      fontSize: 16,
      fontWeight: '700',
      color: t.primaryLight,
    },
    actions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 10,
    },
    applyButton: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      backgroundColor: t.primary,
      paddingHorizontal: 20,
      paddingVertical: 14,
      minHeight: 48,
      borderRadius: 12,
    },
    applyButtonText: {
      color: t.onPrimary,
      fontWeight: '700',
      fontSize: 17,
    },
  });
}
