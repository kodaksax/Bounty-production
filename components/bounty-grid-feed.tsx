"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Animated, FlatList, ScrollView, StyleSheet, View } from "react-native"
import type { FlatListProps } from "react-native"
import { SPACING } from '../lib/constants/accessibility'
import { appWidth } from '../lib/utils/app-width'

export const FEATURED_CARD_WIDTH = appWidth() * 0.78
import type { Bounty } from '../lib/services/database.types'
import { formatPublicLocation } from '../lib/utils/public-location'
import { useAppThemeContext } from '../lib/themes/AppThemeContext'
import type { AppTheme } from '../lib/themes/types'
import { BOUNTY_CATEGORIES, getBountyCategoryDef } from '../lib/constants/bounty-categories'
import {
  getBountyCompleteness,
  summarizeMissingDetails,
  type BountyCompleteness,
} from '../lib/utils/bounty-completeness'
import { BountyFeaturedItem, FEATURED_CARD_HEIGHT } from './bounty-featured-item'
import { buildGridRows, getBountyCategory, type GridRow } from './bounty-grid-rows'
import { BountyGridItem, GRID_CARD_WIDTH } from './bounty-grid-item'
import { LiveCard, type LiveCue } from './ui/live-motion'
import { useHeldWhileDetailOpen } from '../hooks/useOpenBountyDetail'
import type { LiveBounty } from '../lib/utils/live-bounty'
import { distance, duration, easeOut } from '../lib/motion'

// ── Category definitions ───────────────────────────────────────────────────
// Keyed by label to match the categoryKey values produced by getBountyCategory
// below. Source of truth for id/label/icon/color is lib/constants/bounty-categories.ts.

interface CategoryDef {
  label: string
  icon: string
  color: string
}

const CATEGORY_DEFS: Record<string, CategoryDef> = Object.fromEntries(
  BOUNTY_CATEGORIES.map((c) => [c.label, { label: c.label, icon: c.icon, color: c.color }])
)

// ── Animated row wrapper (staggered entrance) ──────────────────────────────

/** Rows drawn within this of the first ones are the opening; later ones just appear. */
const ENTRANCE_WINDOW_MS = 600

interface AnimatedRowProps {
  index: number
  /** Read once, on mount: a row scrolled back into the window must not replay. */
  enter: boolean
  children: React.ReactNode
}

function AnimatedRow({ index, enter, children }: AnimatedRowProps) {
  const [entering] = useState(enter)
  const [anim] = useState(() => new Animated.Value(entering ? 0 : 1))

  useEffect(() => {
    if (!entering) return
    Animated.timing(anim, {
      toValue: 1,
      duration: duration.arrive,
      delay: Math.min(index, 6) * 45,
      easing: easeOut,
      useNativeDriver: true,
    }).start()
  }, [])

  const translateY = anim.interpolate({ inputRange: [0, 1], outputRange: [distance.content, 0] })

  return (
    <Animated.View style={{ opacity: anim, transform: [{ translateY }] }}>
      {children}
    </Animated.View>
  )
}

// ── Props ──────────────────────────────────────────────────────────────────

interface BountyGridFeedProps {
  bounties: LiveBounty[]
  /** The hunter asked for highest pay first, so a changed reward re-sorts at once. */
  sortByHighestPay?: boolean
  bountyDistances: Map<string, number | null>
  listHeader?: React.ReactElement
  /** Shown under the header while there are no cards: loading, empty or failed. */
  emptyState?: FlatListProps<unknown>['ListEmptyComponent']
  refreshControl?: FlatListProps<unknown>['refreshControl']
  /** Forwarded to the underlying FlatList — the feed uses it to tint the
   *  status-bar area green while the banner in `listHeader` still reaches
   *  the top of the screen. */
  onScroll?: FlatListProps<unknown>['onScroll']
  /** Just-posted bounties, newest first: placed first under the carousel
   *  instead of in price order. See buildGridRows. */
  pinnedIds?: string[]
  listRef?: React.Ref<FlatList>
  /** What, if anything, a card should animate. See ui/live-motion. */
  getCue?: (id: string | number) => LiveCue | undefined
  reduceMotion?: boolean
  /** Keep the rows being read still while rows above them change. */
  holdPosition?: boolean
}

const HOLD_POSITION = { minIndexForVisible: 0 }
const CARD_ACCENT = { borderRadius: 16 }

// ── Component ──────────────────────────────────────────────────────────────

export function BountyGridFeed({
  bounties,
  sortByHighestPay = false,
  bountyDistances,
  listHeader,
  emptyState,
  refreshControl,
  onScroll,
  pinnedIds,
  listRef,
  getCue,
  reduceMotion = false,
  holdPosition = false,
}: BountyGridFeedProps) {
  const { theme } = useAppThemeContext()
  const s = useMemo(() => makeStyles(theme), [theme])

  // scope / where / when presence per bounty — drives the "Limited details"
  // badge on the cards and the demotion in buildGridRows.
  const completenessById = useMemo(() => {
    const m = new Map<string, BountyCompleteness>()
    bounties.forEach(b => m.set(String(b.id), getBountyCompleteness(b)))
    return m
  }, [bounties])

  const liveRows = useMemo(
    () => buildGridRows(bounties, completenessById, pinnedIds, sortByHighestPay),
    [bounties, completenessById, pinnedIds, sortByHighestPay]
  )
  // A card that changes rows is a new card, which would close its detail sheet.
  const rows = useHeldWhileDetailOpen<GridRow[]>(liveRows, kept => {
    const now = new Map(bounties.map(b => [String(b.id), b] as const))
    const latest = (b: Bounty) => now.get(String(b.id)) ?? b
    return kept.map(row =>
      row.type === 'featuredCarousel'
        ? { ...row, items: row.items.map(i => ({ ...i, item: latest(i.item) })) }
        : { ...row, left: latest(row.left), right: row.right && latest(row.right) }
    )
  })

  const openingRef = useRef(true)
  const hasRows = rows.length > 0
  useEffect(() => {
    if (!hasRows) return
    const t = setTimeout(() => {
      openingRef.current = false
    }, ENTRANCE_WINDOW_MS)
    return () => clearTimeout(t)
  }, [hasRows])

  const renderRow = useCallback(({ item, index }: { item: GridRow; index: number }) => {
    const incompleteProps = (b: Bounty) => {
      const c = completenessById.get(String(b.id))
      return c && !c.isComplete
        ? { incomplete: true, missingSummary: summarizeMissingDetails(c.missing) }
        : { incomplete: false, missingSummary: '' }
    }
    let content: React.ReactNode
    // The rows make the grid's entrance, so a 'settle' cue has nothing to add.
    const cueFor = (b: Bounty) => {
      const cue = getCue?.(b.id)
      return cue?.kind === 'settle' ? undefined : cue
    }

    if (item.type === 'featuredCarousel') {
      content = (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={s.carousel}
          contentContainerStyle={s.carouselContent}
        >
          {item.items.map(({ item: b, categoryKey }) => {
            const def = CATEGORY_DEFS[categoryKey]
            return (
              <LiveCard
                key={String(b.id)}
                cue={cueFor(b)}
                reduceMotion={reduceMotion}
                accentStyle={CARD_ACCENT}
                style={{ width: FEATURED_CARD_WIDTH, height: FEATURED_CARD_HEIGHT }}
              >
                <BountyFeaturedItem
                  id={b.id}
                  title={b.title}
                  username={b.username}
                  price={Number(b.amount)}
                  distance={bountyDistances.get(String(b.id)) ?? null}
                  location={formatPublicLocation(b) ?? undefined}
                  description={b.description}
                  isForHonor={Boolean(b.is_for_honor)}
                  user_id={b.user_id}
                  work_type={b.work_type}
                  poster_avatar={b.poster_avatar ?? undefined}
                  categoryColor={def.color}
                  categoryLabel={def.label}
                  {...incompleteProps(b)}
                  attachments_json={b.attachments_json}
                  schedule_type={b.schedule_type}
                  start_date={b.start_date}
                  end_date={b.end_date}
                  duration_minutes={b.duration_minutes}
                  is_time_sensitive={b.is_time_sensitive}
                />
              </LiveCard>
            )
          })}
        </ScrollView>
      )
    } else {
      const { left, right } = item
      const leftDef = CATEGORY_DEFS[item.categoryKey]
      const rightDef = item.rightCategoryKey ? CATEGORY_DEFS[item.rightCategoryKey] : null
      content = (
        <View style={s.pairRow}>
          {/* Keyed by bounty, so a card keeps its own state (an open detail
              sheet) instead of handing it to whichever bounty takes its slot. */}
          <LiveCard
            key={String(left.id)}
            cue={cueFor(left)}
            reduceMotion={reduceMotion}
            accentStyle={CARD_ACCENT}
          >
            <BountyGridItem
              id={left.id}
              title={left.title}
              username={left.username}
              price={Number(left.amount)}
              distance={bountyDistances.get(String(left.id)) ?? null}
              location={formatPublicLocation(left) ?? undefined}
              description={left.description}
              isForHonor={Boolean(left.is_for_honor)}
              user_id={left.user_id}
              work_type={left.work_type}
              poster_avatar={left.poster_avatar ?? undefined}
              end_date={left.end_date ?? left.deadline}
              attachments_json={left.attachments_json}
              schedule_type={left.schedule_type}
              start_date={left.start_date}
              duration_minutes={left.duration_minutes}
              is_time_sensitive={left.is_time_sensitive}
              categoryColor={leftDef.color}
              categoryLabel={leftDef.label}
              {...incompleteProps(left)}
            />
          </LiveCard>
          {right ? (
            <LiveCard
              key={String(right.id)}
              cue={cueFor(right)}
              reduceMotion={reduceMotion}
              accentStyle={CARD_ACCENT}
            >
              <BountyGridItem
                id={right.id}
                title={right.title}
                username={right.username}
                price={Number(right.amount)}
                distance={bountyDistances.get(String(right.id)) ?? null}
                location={formatPublicLocation(right) ?? undefined}
                description={right.description}
                isForHonor={Boolean(right.is_for_honor)}
                user_id={right.user_id}
                work_type={right.work_type}
                poster_avatar={right.poster_avatar ?? undefined}
                end_date={right.end_date ?? right.deadline}
                attachments_json={right.attachments_json}
                schedule_type={right.schedule_type}
                start_date={right.start_date}
                duration_minutes={right.duration_minutes}
                is_time_sensitive={right.is_time_sensitive}
                categoryColor={rightDef?.color}
                categoryLabel={rightDef?.label}
                {...incompleteProps(right)}
              />
            </LiveCard>
          ) : (
            <View style={{ width: GRID_CARD_WIDTH }} />
          )}
        </View>
      )
    }

    return (
      <AnimatedRow index={index} enter={openingRef.current && !reduceMotion}>
        {content}
      </AnimatedRow>
    )
  }, [bountyDistances, s, completenessById, getCue, reduceMotion])

  return (
    <FlatList
      data={rows}
      ref={listRef}
      keyExtractor={item => (item.type === 'featuredCarousel' ? 'featured-carousel' : item.key)}
      maintainVisibleContentPosition={holdPosition ? HOLD_POSITION : undefined}
      renderItem={renderRow}
      contentContainerStyle={s.list}
      showsVerticalScrollIndicator={false}
      ListHeaderComponent={listHeader ?? undefined}
      ListEmptyComponent={emptyState}
      refreshControl={refreshControl}
      onScroll={onScroll}
      scrollEventThrottle={16}
      removeClippedSubviews
      maxToRenderPerBatch={8}
      windowSize={7}
      initialNumToRender={6}
    />
  )
}

// ── Styles ─────────────────────────────────────────────────────────────────

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    list: {
      paddingHorizontal: SPACING.SCREEN_HORIZONTAL,
      paddingBottom: 120,
      paddingTop: 8,
    },
    carousel: {
      marginHorizontal: -SPACING.SCREEN_HORIZONTAL,
      marginBottom: 14,
    },
    carouselContent: {
      paddingHorizontal: SPACING.SCREEN_HORIZONTAL,
      gap: 12,
    },
    pairRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      marginBottom: 10,
    },
  })
}
