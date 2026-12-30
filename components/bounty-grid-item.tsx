'use client';

import { MaterialIcons } from '@expo/vector-icons';
import { Image as ExpoImage } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Animated, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useNormalizedProfile } from '../hooks/useNormalizedProfile';
import { useCountdown } from '../hooks/useCountdown';
import { usePressAnimation } from '../hooks/use-accessible-animation';
import { press } from '../lib/motion';
import { useHapticFeedback } from '../lib/haptic-feedback';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';
import { getBountyCoverUri } from '../lib/utils/bounty-cover';
import { formatBountyWhere } from '../lib/utils/bounty-distance';
import { getScheduleChip } from '../lib/utils/schedule-utils';
import { BountyDetailModal } from './bountydetailmodal';
import { OwnBountyEditButton } from './own-bounty-edit-button';
import { useModalOrigin } from './ui/app-modal';
import { LiveText } from './ui/live-motion';
import { CountdownBadge, URGENT_CHIP_FILL } from './ui/countdown-badge';
import { withAlpha } from '../lib/utils';
import { appWidth } from '../lib/utils/app-width';

const SCREEN_WIDTH = appWidth();
// Must match the grid feed's screen padding (SPACING.SCREEN_HORIZONTAL) and the
// implicit gap the pair row's space-between leaves between the two columns.
const H_PAD = 16;
const COL_GAP = 10;
export const GRID_CARD_WIDTH = (SCREEN_WIDTH - H_PAD * 2 - COL_GAP) / 2;

// Same anatomy as the featured carousel card (bounty-featured-item.tsx): a
// cover with its chips overlaid, then an info block of fixed-height slots with
// the price row pinned to the bottom. Only the scale differs — this card keeps
// its existing square, two-per-row footprint, so every box below is a fraction
// of the card's own width rather than a copy of the featured card's pixels.
//
// Fixed slots are what make the format hold: a one-line title, a missing
// description or an incomplete listing changes what's in a slot, never where
// the slots are, so titles and prices line up across both columns.
const CW = GRID_CARD_WIDTH;
const COVER_HEIGHT = Math.round(CW * 0.42);
const INFO_PADDING = Math.round(CW * 0.058);
const TITLE_LINE_HEIGHT = Math.round(CW * 0.085);
/** Two lines, reserved whether the title wraps or not. */
const TITLE_HEIGHT = TITLE_LINE_HEIGHT * 2;
const DESCRIPTION_HEIGHT = Math.round(CW * 0.075);
const LOCATION_HEIGHT = Math.round(CW * 0.065);
const META_HEIGHT = Math.round(CW * 0.105);
/** Gaps between the text slots; the gap above the meta row is elastic. */
const SLOT_GAP = Math.max(2, Math.round(CW * 0.012));

const FONT = {
  title: Math.round(CW * 0.072),
  description: Math.round(CW * 0.06),
  location: Math.round(CW * 0.055),
  price: Math.round(CW * 0.085),
  username: Math.round(CW * 0.06),
  chip: Math.round(CW * 0.055),
};

// Fixed-height text slots only hold if the text can't grow without bound.
// Matches the cap on the featured card.
const CARD_MAX_FONT_SCALE = 1.2;

export interface BountyGridItemProps {
  id: string | number;
  title: string;
  username?: string;
  price: number;
  distance: number | null;
  location?: string | null;
  description?: string;
  isForHonor?: boolean;
  user_id?: string | null;
  work_type?: 'online' | 'in_person';
  poster_avatar?: string | null;
  end_date?: string | null;
  /** Cover image source — same first-image-wins rule as the featured card. */
  attachments_json?: string;
  // Schedule fields, for the chip overlaid on the cover.
  schedule_type?: 'asap' | 'scheduled' | 'flexible' | null;
  start_date?: string | null;
  duration_minutes?: number | null;
  is_time_sensitive?: boolean;
  /** Category accent (same palette as the featured carousel cards). */
  categoryColor?: string;
  categoryLabel?: string;
  /** Listing is missing scope / location / timing. See
   * lib/utils/bounty-completeness.ts. */
  incomplete?: boolean;
  missingSummary?: string;
}

function BountyGridItemComponent({
  id,
  title,
  username,
  price,
  distance,
  location,
  description,
  isForHonor,
  user_id,
  work_type,
  poster_avatar,
  end_date,
  attachments_json,
  schedule_type,
  start_date,
  duration_minutes,
  is_time_sensitive,
  categoryColor,
  categoryLabel,
  incomplete,
  missingSummary,
}: BountyGridItemProps) {
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);

  const [showDetail, setShowDetail] = useState(false);
  const { triggerHaptic } = useHapticFeedback();
  const hasJoinedPosterIdentity = typeof username === 'string' && poster_avatar !== undefined;
  const { profile: posterProfile, loading: profileLoading } = useNormalizedProfile(
    user_id ?? undefined,
    // Skip the Supabase profile lookup when the bounty row already carries
    // both username and avatar state from the feed JOIN, including null avatars.
    { enabled: !hasJoinedPosterIdentity }
  );
  // Empty while the name is looked up. It is also handed to the detail sheet,
  // which looks the poster up itself when it gets none.
  const [resolvedUsername, setResolvedUsername] = useState<string>(username || '');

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

  const firstImageUri = useMemo(() => getBountyCoverUri(attachments_json), [attachments_json]);

  const scheduleChip = useMemo(() => {
    if (schedule_type) {
      return getScheduleChip(schedule_type, start_date, end_date, duration_minutes);
    }
    if (is_time_sensitive) {
      return { label: 'URGENT', icon: '🔴', variant: 'urgent' as const };
    }
    return null;
  }, [schedule_type, start_date, end_date, duration_minutes, is_time_sensitive]);

  // Under 24h to the deadline, a live countdown takes the chip's place.
  const { isWithin24h: showCountdown } = useCountdown(end_date);

  // Depresses under the finger like every other card and button (it used to
  // grow 4% with a bounce, spilling into the next tile).
  const { style: pressStyle, animatePressIn: handlePressIn, animatePressOut: handlePressOut } =
    usePressAnimation();

  // The detail dialog grows out of this card rather than appearing mid-screen.
  const { originRef, origin, openFrom } = useModalOrigin<React.ComponentRef<typeof TouchableOpacity>>();

  const handlePress = useCallback(() => {
    triggerHaptic('light');
    openFrom(() => setShowDetail(true));
  }, [triggerHaptic, openFrom]);

  return (
    <>
      <Animated.View style={pressStyle}>
        <TouchableOpacity
          ref={originRef}
          activeOpacity={press.scaledOpacity}
          style={s.card}
          onPress={handlePress}
          onPressIn={handlePressIn}
          onPressOut={handlePressOut}
          accessibilityRole="button"
          accessibilityLabel={`${title} by ${resolvedUsername || 'a poster'}${isForHonor ? ', for honor' : `, $${price}`}`}
          accessibilityHint="Tap to view bounty details"
        >
          {/* Cover — image or category gradient placeholder */}
          {firstImageUri ? (
            <ExpoImage
              source={{ uri: firstImageUri }}
              style={s.cover}
              contentFit="cover"
              recyclingKey={firstImageUri}
            />
          ) : (
            <LinearGradient
              colors={[
                (categoryColor || theme.primary) + 'cc',
                (categoryColor || theme.primary) + '66',
                theme.primary,
              ]}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
              style={s.cover}
            >
              <MaterialIcons
                name="work-outline"
                size={Math.round(CW * 0.15)}
                color="rgba(255,255,255,0.25)"
              />
            </LinearGradient>
          )}

          {/* "Limited details" rides the cover rather than the info block: in
              the flow below it would push the title, description and price
              down on exactly the cards that have it. */}
          {incomplete ? (
            <View style={s.limitedBadge}>
              <MaterialIcons name="info-outline" size={10} color="rgba(255,255,255,0.85)" />
              <Text
                style={s.limitedText}
                numberOfLines={1}
                maxFontSizeMultiplier={CARD_MAX_FONT_SCALE}
              >
                {missingSummary || 'Limited details'}
              </Text>
            </View>
          ) : null}

          {/* The poster's own bounty: Edit on the cover's bottom-right (opens the job page's editor). */}
          <OwnBountyEditButton
            bountyId={id}
            posterId={user_id}
            source="feed_grid"
            title={title}
            variant="onImage"
            style={s.editOnCover}
          />

          {/* Category chip overlaid on the cover's bottom-left */}
          {categoryLabel ? (
            <View style={[s.coverChip, { backgroundColor: categoryColor || theme.primary }]}>
              <Text
                style={s.coverChipText}
                numberOfLines={1}
                maxFontSizeMultiplier={CARD_MAX_FONT_SCALE}
              >
                {categoryLabel}
              </Text>
            </View>
          ) : null}

          {/* Schedule chip overlaid top-right — a live countdown takes over
              once the deadline is under 24h away. */}
          {showCountdown ? (
            <CountdownBadge
              endDate={end_date}
              size="sm"
              style={[s.scheduleChip, s.scheduleChipUrgent]}
            />
          ) : (
            scheduleChip && (
              <View
                style={[
                  s.scheduleChip,
                  scheduleChip.variant === 'urgent' && s.scheduleChipUrgent,
                  scheduleChip.variant === 'warning' && s.scheduleChipWarning,
                ]}
              >
                <Text
                  style={s.scheduleChipText}
                  numberOfLines={1}
                  maxFontSizeMultiplier={CARD_MAX_FONT_SCALE}
                >
                  {scheduleChip.label}
                </Text>
              </View>
            )
          )}

          {/* Info below cover — each slot keeps its height whether or not it
              has content; the description renders as an empty line rather
              than collapsing. */}
          <View style={s.info}>
            <LiveText style={s.title} numberOfLines={2} maxFontSizeMultiplier={CARD_MAX_FONT_SCALE}>
              {title}
            </LiveText>
            <LiveText
              style={s.description}
              numberOfLines={1}
              maxFontSizeMultiplier={CARD_MAX_FONT_SCALE}
            >
              {description || ''}
            </LiveText>
            <LiveText
              style={s.location}
              numberOfLines={1}
              maxFontSizeMultiplier={CARD_MAX_FONT_SCALE}
            >
              {work_type === 'online'
                ? 'Online'
                : formatBountyWhere(distance, location) ?? 'In person'}
            </LiveText>
            <View style={s.metaRow}>
              {isForHonor ? (
                <View style={s.honorBadge}>
                  <MaterialIcons name="favorite" size={10} color={theme.primary} />
                  <Text style={s.honorText} maxFontSizeMultiplier={CARD_MAX_FONT_SCALE}>
                    For Honor
                  </Text>
                </View>
              ) : (
                <LiveText style={s.amount} maxFontSizeMultiplier={CARD_MAX_FONT_SCALE}>
                  ${price}
                </LiveText>
              )}
              <LiveText
                style={s.username}
                numberOfLines={1}
                maxFontSizeMultiplier={CARD_MAX_FONT_SCALE}
              >
                {resolvedUsername ? `@${resolvedUsername}` : ' '}
              </LiveText>
            </View>
          </View>
        </TouchableOpacity>
      </Animated.View>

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
          }}
          onClose={() => setShowDetail(false)}
        />
      )}
    </>
  );
}

export const BountyGridItem = React.memo(
  BountyGridItemComponent,
  (prev, next) =>
    prev.id === next.id &&
    prev.title === next.title &&
    prev.username === next.username &&
    prev.description === next.description &&
    prev.isForHonor === next.isForHonor &&
    prev.price === next.price &&
    prev.distance === next.distance &&
    prev.location === next.location &&
    prev.user_id === next.user_id &&
    prev.work_type === next.work_type &&
    prev.poster_avatar === next.poster_avatar &&
    prev.end_date === next.end_date &&
    prev.attachments_json === next.attachments_json &&
    prev.schedule_type === next.schedule_type &&
    prev.start_date === next.start_date &&
    prev.duration_minutes === next.duration_minutes &&
    prev.is_time_sensitive === next.is_time_sensitive &&
    prev.categoryColor === next.categoryColor &&
    prev.categoryLabel === next.categoryLabel &&
    prev.incomplete === next.incomplete &&
    prev.missingSummary === next.missingSummary
);

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    card: {
      width: GRID_CARD_WIDTH,
      // Unchanged: the square, two-per-row footprint the grid places today.
      aspectRatio: 1,
      overflow: 'hidden',
      backgroundColor: t.surfaceRaised,
      borderRadius: 16,
      borderWidth: 1,
      ...t.insetBorder, // pressed-in edge: dark top → light bottom
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.15,
      shadowRadius: 8,
      elevation: 5,
    },

    // ── Cover ────────────────────────────────────────────────────────────
    cover: {
      width: '100%',
      height: COVER_HEIGHT,
      alignItems: 'center',
      justifyContent: 'center',
    },
    editOnCover: {
      position: 'absolute',
      top: COVER_HEIGHT - Math.round(CW * 0.12),
      right: Math.round(CW * 0.045),
    },
    coverChip: {
      position: 'absolute',
      top: COVER_HEIGHT - Math.round(CW * 0.12),
      left: Math.round(CW * 0.045),
      maxWidth: '60%',
      paddingHorizontal: Math.round(CW * 0.04),
      paddingVertical: 2,
      borderRadius: 20,
    },
    coverChipText: {
      fontSize: FONT.chip,
      fontWeight: '700',
      color: '#fff',
    },
    scheduleChip: {
      position: 'absolute',
      top: Math.round(CW * 0.04),
      right: Math.round(CW * 0.04),
      maxWidth: '55%',
      paddingHorizontal: Math.round(CW * 0.035),
      paddingVertical: 2,
      borderRadius: 12,
      backgroundColor: 'rgba(0,0,0,0.55)',
    },
    scheduleChipUrgent: {
      backgroundColor: URGENT_CHIP_FILL,
    },
    scheduleChipWarning: {
      backgroundColor: 'rgba(180,100,0,0.85)',
    },
    scheduleChipText: {
      fontSize: FONT.chip,
      fontWeight: '700',
      color: '#fff',
    },
    limitedBadge: {
      position: 'absolute',
      top: Math.round(CW * 0.04),
      left: Math.round(CW * 0.04),
      // Leaves the opposite corner to the schedule chip / countdown.
      maxWidth: '55%',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 3,
      paddingHorizontal: Math.round(CW * 0.035),
      paddingVertical: 2,
      borderRadius: 999,
      backgroundColor: 'rgba(0,0,0,0.55)',
      borderWidth: 1,
      borderColor: withAlpha(t.text, 0.28),
    },
    limitedText: {
      fontSize: FONT.chip,
      fontWeight: '700',
      color: 'rgba(255,255,255,0.9)',
      flexShrink: 1,
    },

    // ── Info ─────────────────────────────────────────────────────────────
    // flex:1 rather than a height: the card is square and the cover is fixed,
    // so this takes the remainder and any rounding lands in the elastic gap
    // above metaRow.
    info: {
      flex: 1,
      padding: INFO_PADDING,
      backgroundColor: t.surfaceRaised,
    },
    title: {
      fontSize: FONT.title,
      fontWeight: '800',
      color: t.text,
      lineHeight: TITLE_LINE_HEIGHT,
      height: TITLE_HEIGHT,
      letterSpacing: -0.2,
    },
    description: {
      fontSize: FONT.description,
      color: t.textSecondary,
      lineHeight: DESCRIPTION_HEIGHT,
      height: DESCRIPTION_HEIGHT,
      marginTop: SLOT_GAP,
    },
    location: {
      fontSize: FONT.location,
      color: t.textDisabled,
      lineHeight: LOCATION_HEIGHT,
      height: LOCATION_HEIGHT,
      marginTop: SLOT_GAP,
    },
    metaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      height: META_HEIGHT,
      // Pinned to the bottom of the info block, so the price sits on the same
      // line on every card no matter what the slots above hold.
      marginTop: 'auto',
    },
    amount: {
      fontSize: FONT.price,
      lineHeight: META_HEIGHT,
      fontWeight: '800',
      color: t.primaryLight,
    },
    honorBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: t.isDark ? withAlpha(t.primary, 0.15) : withAlpha(t.primary, 0.1),
      borderRadius: 999,
      paddingHorizontal: Math.round(CW * 0.04),
      paddingVertical: 2,
      borderWidth: 1,
      borderColor: t.isDark ? withAlpha(t.primary, 0.35) : withAlpha(t.primary, 0.3),
      gap: 3,
    },
    honorText: {
      color: t.primaryLight,
      fontWeight: '800',
      fontSize: FONT.chip,
    },
    username: {
      fontSize: FONT.username,
      color: t.textSecondary,
      flexShrink: 1,
      marginLeft: 6,
      textAlign: 'right',
    },
  });
}
