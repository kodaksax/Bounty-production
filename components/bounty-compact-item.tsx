"use client"

import { MaterialIcons } from "@expo/vector-icons"
import { useRouter } from 'expo-router'
import React, { useCallback, useEffect, useMemo, useState } from "react"
import { StyleSheet, Text, TouchableOpacity, View } from "react-native"
import { useNormalizedProfile } from '../hooks/useNormalizedProfile'
import { SIZING, SPACING, TYPOGRAPHY, getLineHeight } from '../lib/constants/accessibility'
import { useHapticFeedback } from '../lib/haptic-feedback'
import { useAppThemeContext } from '../lib/themes/AppThemeContext'
import type { AppTheme } from '../lib/themes/types'
import { BountyDetailModal } from "./bountydetailmodal"
import { press } from "../lib/motion"
import { useModalOrigin } from "./ui/app-modal"
import { LiveText } from './ui/live-motion'
import { Avatar, AvatarFallback, AvatarImage } from './ui/avatar'
import { formatBountyWhere } from '../lib/utils/bounty-distance'
import { withAlpha } from '../lib/utils';
import { OwnBountyEditButton } from './own-bounty-edit-button';

export interface BountyCompactItemProps {
  id: string | number
  title: string
  username?: string
  price: number
  distance: number | null
  location?: string | null
  description?: string
  isForHonor?: boolean
  user_id?: string | null
  work_type?: 'online' | 'in_person'
  poster_avatar?: string | null
  /** Listing is missing scope / location / timing. See
   * lib/utils/bounty-completeness.ts. */
  incomplete?: boolean
  missingSummary?: string
  category?: string
  createdAt?: string
  /** 0-based index in the feed's rendered order — forwarded to bounty_viewed
   * as position_in_list. See components/bounty-feed.tsx. */
  position?: number
  /**
   * Looks the position up when the card is opened, instead of `position`. A
   * live arrival moves every row down one; as a prop that would re-render every
   * card on screen for a number only analytics reads.
   */
  getPosition?: (id: string | number) => number | undefined
  /** bounty-ranking-v2 experiment arm this row was rendered under, if any. */
  rankingVariant?: 'control' | 'test'
  /** Pre-jitter rank_score from the ranking-v2 formula, for bounty_viewed debugging. */
  rankScore?: number
  /** Set only on the first row of a dormant/honor section. */
  sectionLabel?: 'dormant' | 'honor'
  /**
   * Replaces opening the worker-facing detail dialog (with its Apply button).
   * The Profile history passes it for the viewer's own bounties, which open
   * the poster's management screen instead.
   */
  onPress?: () => void
}

function BountyCompactItemComponent({
  id, title, username, price, distance, location, description,
  isForHonor, user_id, work_type, poster_avatar, incomplete, missingSummary,
  category, createdAt, position, getPosition, rankingVariant, rankScore, sectionLabel, onPress
}: BountyCompactItemProps) {
  const { theme } = useAppThemeContext()
  const s = useMemo(() => makeStyles(theme), [theme])

  const [showDetail, setShowDetail] = useState(false)
  const router = useRouter()
  const { triggerHaptic } = useHapticFeedback()
  const hasJoinedPosterIdentity = typeof username === 'string' && poster_avatar !== undefined
  const { profile: posterProfile, loading: profileLoading } = useNormalizedProfile(
    user_id ?? undefined,
    // Skip the Supabase profile lookup when the bounty row already carries
    // both username and avatar state from the feed JOIN, including null avatars.
    { enabled: !hasJoinedPosterIdentity }
  )
  // Empty while the name is looked up. It is also handed to the detail sheet,
  // which looks the poster up itself when it gets none.
  const [resolvedUsername, setResolvedUsername] = useState<string>(username || '')
  const avatarUrl = poster_avatar || posterProfile?.avatar

  useEffect(() => {
    if (username) { setResolvedUsername(username); return }
    if (posterProfile?.username) { setResolvedUsername(posterProfile.username); return }
    setResolvedUsername(profileLoading ? '' : 'Anonymous')
  }, [username, posterProfile?.username, profileLoading])

  const handleAvatarPress = useCallback((e: any) => {
    e.stopPropagation()
    triggerHaptic('light')
    if (user_id) router.push(`/profile/${user_id}`)
  }, [user_id, router, triggerHaptic])

  // The detail dialog grows out of this row rather than appearing mid-screen.
  const { originRef, origin, openFrom } = useModalOrigin<React.ComponentRef<typeof TouchableOpacity>>()

  const handleBountyPress = useCallback(() => {
    triggerHaptic('light')
    if (onPress) { onPress(); return }
    openFrom(() => setShowDetail(true))
  }, [triggerHaptic, openFrom, onPress])

  const accessibilityLabel = `Bounty: ${title} by ${resolvedUsername || 'a poster'}${isForHonor ? ', for honor' : `, $${price}`}${work_type === 'online' ? ', online work' : `, ${formatBountyWhere(distance, location) ?? 'location to be determined'}`}${incomplete ? `, limited details${missingSummary ? `, ${missingSummary}` : ''}` : ''}`

  return (
    <>
      <TouchableOpacity
        ref={originRef}
        activeOpacity={press.opacity}
        style={s.row}
        onPress={handleBountyPress}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={onPress ? 'Opens your bounty' : 'Tap to view bounty details and apply'}
      >
        {/* Leading avatar */}
        <TouchableOpacity
          onPress={handleAvatarPress}
          disabled={!user_id}
          style={s.leadingAvatarWrap}
          accessibilityRole="button"
          accessibilityLabel={`View ${resolvedUsername || 'the poster'}'s profile`}
        >
          <Avatar style={s.avatar}>
            <AvatarImage src={avatarUrl || "/placeholder.svg?height=36&width=36"} alt={resolvedUsername} />
            <AvatarFallback style={s.avatarFallback}>
              <Text style={s.avatarText}>
                {resolvedUsername.substring(0, 2).toUpperCase()}
              </Text>
            </AvatarFallback>
          </Avatar>
        </TouchableOpacity>

        {/* Main content */}
        <View style={s.mainContent}>
          {sectionLabel && (
            <Text style={s.sectionLabel} accessibilityRole="header">
              {sectionLabel === 'honor' ? 'Honor bounties' : 'Dormant — low recent interest'}
            </Text>
          )}
          <LiveText style={s.title} numberOfLines={2}>{title}</LiveText>
          <View style={s.metaRow}>
            <LiveText style={s.username}>{resolvedUsername || ' '}</LiveText>
            <View style={s.dot} />
            {work_type === 'online' ? (
              <View style={s.onlineBadge}>
                <MaterialIcons name="wifi" size={10} color={theme.primary} />
                <Text style={s.onlineText}>Online</Text>
              </View>
            ) : (
              <LiveText style={s.distance} numberOfLines={1}>
                {formatBountyWhere(distance, location) ?? 'Location TBD'}
              </LiveText>
            )}
          </View>
          {incomplete && (
            <View style={s.limitedRow}>
              <MaterialIcons name="info-outline" size={11} color={theme.textSecondary} />
              <Text style={s.limitedText} numberOfLines={1}>
                Limited details{missingSummary ? ` · ${missingSummary}` : ''}
              </Text>
            </View>
          )}
          {/* The poster's own bounty: fix it from the feed (opens the job page's editor). */}
          <OwnBountyEditButton
            bountyId={id}
            posterId={user_id}
            source="feed_compact"
            title={title}
            variant="chip"
            style={s.editChip}
          />
        </View>

        {/* Trailing price and chevron */}
        <View style={s.trailing}>
          {isForHonor ? (
            <View style={s.honorBadge}>
              <MaterialIcons name="favorite" size={12} color={theme.onPrimary} />
              <Text style={s.honorText}>For Honor</Text>
            </View>
          ) : (
            <LiveText style={s.price}>${price}</LiveText>
          )}
          <MaterialIcons name="chevron-right" size={20} color={theme.textSecondary} />
        </View>
      </TouchableOpacity>

      {showDetail && (
        <BountyDetailModal
          origin={origin}
          bounty={{
            id, username: resolvedUsername, title, price, distance, location: location ?? undefined,
            description, user_id, work_type, poster_avatar: poster_avatar ?? undefined, is_for_honor: isForHonor,
            category, created_at: createdAt, position_in_list: getPosition?.(id) ?? position,
            ranking_variant: rankingVariant, rank_score: rankScore,
          }}
          onClose={() => setShowDetail(false)}
        />
      )}
    </>
  )
}

export const BountyCompactItem = React.memo(BountyCompactItemComponent, (prev, next) =>
  prev.id === next.id &&
  prev.title === next.title &&
  prev.username === next.username &&
  prev.price === next.price &&
  prev.distance === next.distance &&
  prev.location === next.location &&
  prev.description === next.description &&
  prev.isForHonor === next.isForHonor &&
  prev.user_id === next.user_id &&
  prev.work_type === next.work_type &&
  prev.poster_avatar === next.poster_avatar &&
  prev.incomplete === next.incomplete &&
  prev.missingSummary === next.missingSummary &&
  prev.category === next.category &&
  prev.createdAt === next.createdAt &&
  prev.position === next.position &&
  prev.getPosition === next.getPosition &&
  prev.rankingVariant === next.rankingVariant &&
  prev.rankScore === next.rankScore &&
  prev.sectionLabel === next.sectionLabel &&
  prev.onPress === next.onPress
)

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: t.isDark ? 'rgba(2,44,34,0.55)' : t.surface,
      borderRadius: SPACING.ELEMENT_GAP,
      paddingHorizontal: SPACING.ELEMENT_GAP,
      paddingVertical: SPACING.ELEMENT_GAP,
      marginBottom: 10,
      minHeight: SIZING.MIN_TOUCH_TARGET + SPACING.ELEMENT_GAP,
      borderWidth: t.isDark ? 0 : 1,
      borderColor: t.border,
    },
    leadingAvatarWrap: {
      marginRight: SPACING.ELEMENT_GAP,
    },
    avatar: {
      width: 36,
      height: 36,
      borderRadius: 18,
      borderWidth: 1,
      borderColor: t.isDark ? withAlpha(t.primary, 0.5) : t.border,
    },
    avatarFallback: {
      backgroundColor: t.isDark ? t.primary : t.surfaceSecondary,
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: 'center',
      justifyContent: 'center',
    },
    avatarText: {
      color: t.primaryLight,
      fontSize: 12,
      fontWeight: '700',
    },
    mainContent: {
      flex: 1,
      justifyContent: 'center',
      minHeight: SIZING.MIN_TOUCH_TARGET,
    },
    title: {
      color: t.text,
      fontWeight: '700',
      fontSize: TYPOGRAPHY.SIZE_BODY,
      lineHeight: getLineHeight(TYPOGRAPHY.SIZE_BODY),
      marginBottom: 4,
    },
    metaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      flexShrink: 1,
    },
    sectionLabel: {
      fontSize: TYPOGRAPHY.SIZE_XSMALL,
      fontWeight: '700',
      letterSpacing: 0.4,
      textTransform: 'uppercase',
      color: t.textSecondary,
      marginBottom: 3,
    },
    editChip: {
      alignSelf: 'flex-start',
      marginTop: 6,
    },
    limitedRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      marginTop: 3,
    },
    limitedText: {
      color: t.textSecondary,
      fontSize: TYPOGRAPHY.SIZE_XSMALL,
      fontWeight: '600',
      flexShrink: 1,
    },
    username: {
      color: t.isDark ? t.primaryLight : t.primary,
      fontSize: TYPOGRAPHY.SIZE_XSMALL,
    },
    dot: {
      width: 4,
      height: 4,
      borderRadius: 2,
      backgroundColor: t.textSecondary,
      marginHorizontal: 6,
      opacity: 0.9,
    },
    distance: {
      color: t.textSecondary,
      fontSize: TYPOGRAPHY.SIZE_XSMALL,
      flexShrink: 1,
    },
    onlineBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: t.isDark ? withAlpha(t.primary, 0.15) : withAlpha(t.primary, 0.08),
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: SPACING.COMPACT_GAP,
      gap: 2,
    },
    onlineText: {
      fontSize: 12,
      fontWeight: '600',
      color: t.primaryLight,
    },
    trailing: {
      alignItems: 'flex-end',
      justifyContent: 'center',
      marginLeft: SPACING.ELEMENT_GAP,
    },
    price: {
      color: t.isDark ? t.warningText : t.primary,
      fontWeight: '800',
      fontSize: 16,
      marginBottom: 2,
    },
    honorBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: '#B5E3C2',
      borderRadius: 999,
      paddingHorizontal: 8,
      paddingVertical: 4,
      gap: 4,
      marginBottom: 2,
    },
    honorText: {
      color: t.onPrimary,
      fontWeight: '800',
      fontSize: 12,
    },
  })
}

export default BountyCompactItem
