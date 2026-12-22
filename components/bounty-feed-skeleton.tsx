/**
 * What Home shows while the board loads, one shape per display format. Each is
 * built from the real card's own measurements, so nothing moves when the
 * bounties land:
 *
 *   card     one full page (bounty-list-item.tsx), as tall as the list
 *   compact  rows (bounty-compact-item.tsx)
 *   grid     the featured carousel and square pairs (bounty-grid-feed.tsx)
 */
import React from 'react';
import { StyleSheet, View } from 'react-native';
import type { BountyFormat } from '../lib/bounty-format-context';
import { SIZING, SPACING } from '../lib/constants/accessibility';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';
import { FEATURED_CARD_HEIGHT } from './bounty-featured-item';
import { FEATURED_CARD_WIDTH } from './bounty-grid-feed';
import { GRID_CARD_WIDTH } from './bounty-grid-item';
import { LoadingRegion } from './ui/loading';
import { Skeleton, SkeletonLine } from './ui/skeleton';

function CardPage({ s }: { s: Styles }) {
  return (
    <View style={s.page}>
      <View style={s.posterRow}>
        <Skeleton style={s.avatar} />
        <View>
          <SkeletonLine lineHeight={18} width={120} />
          <SkeletonLine lineHeight={15} width={76} />
        </View>
        <Skeleton style={s.pill} />
      </View>
      <View style={s.main}>
        <View>
          <SkeletonLine lineHeight={34} width="92%" />
          <SkeletonLine lineHeight={34} width="58%" />
        </View>
        <View>
          <SkeletonLine lineHeight={22} width="100%" />
          <SkeletonLine lineHeight={22} width="96%" />
          <SkeletonLine lineHeight={22} width="70%" />
        </View>
        <SkeletonLine lineHeight={18} width="46%" />
      </View>
      <View style={s.footer}>
        <View>
          <SkeletonLine lineHeight={16} width={52} />
          <SkeletonLine lineHeight={32} width={84} />
        </View>
        <Skeleton style={s.cta} />
      </View>
    </View>
  );
}

function CompactRow({ s }: { s: Styles }) {
  return (
    <View style={s.row}>
      <Skeleton style={s.rowAvatar} />
      <View style={s.rowMain}>
        <SkeletonLine lineHeight={22} width="78%" />
        <SkeletonLine lineHeight={18} width="52%" />
      </View>
      <SkeletonLine lineHeight={20} width={44} />
    </View>
  );
}

/** Cover on top, title over two lines, price and poster along the bottom. */
function CoverCard({ s, width, height, cover }: { s: Styles; width: number; height: number; cover: number }) {
  const unit = (height - cover) / 8;
  return (
    <View style={[s.coverCard, { width, height }]}>
      <Skeleton style={{ height: cover, borderRadius: 0 }} />
      <View style={s.coverInfo}>
        <SkeletonLine lineHeight={unit * 1.2} width="90%" />
        <SkeletonLine lineHeight={unit * 1.2} width="60%" />
        <SkeletonLine lineHeight={unit} width="76%" />
        <View style={s.coverMeta}>
          <SkeletonLine lineHeight={unit * 1.3} width={width * 0.24} />
          <SkeletonLine lineHeight={unit} width={width * 0.3} />
        </View>
      </View>
    </View>
  );
}

function GridPair({ s }: { s: Styles }) {
  const cover = Math.round(GRID_CARD_WIDTH * 0.42);
  return (
    <View style={s.pair}>
      <CoverCard s={s} width={GRID_CARD_WIDTH} height={GRID_CARD_WIDTH} cover={cover} />
      <CoverCard s={s} width={GRID_CARD_WIDTH} height={GRID_CARD_WIDTH} cover={cover} />
    </View>
  );
}

export function BountyFeedSkeleton({
  format,
  pageHeight,
  more = false,
  testID = 'bounty-feed-skeleton',
}: {
  format: BountyFormat;
  /** The list's measured height: a card page is exactly that tall. */
  pageHeight?: number;
  /** The next page is loading under cards already on screen. */
  more?: boolean;
  testID?: string;
}) {
  const { theme } = useAppThemeContext();
  const s = React.useMemo(() => makeStyles(theme), [theme]);
  const label = more ? 'Loading more bounties' : 'Loading bounties';

  if (format === 'grid') {
    return (
      <LoadingRegion label={label} testID={testID}>
        <View style={s.carousel}>
          <CoverCard s={s} width={FEATURED_CARD_WIDTH} height={FEATURED_CARD_HEIGHT} cover={165} />
          <CoverCard s={s} width={FEATURED_CARD_WIDTH} height={FEATURED_CARD_HEIGHT} cover={165} />
        </View>
        <GridPair s={s} />
        <GridPair s={s} />
      </LoadingRegion>
    );
  }

  if (format === 'compact') {
    return (
      <LoadingRegion label={label} testID={testID}>
        {Array.from({ length: more ? 2 : 7 }, (_, i) => (
          <CompactRow key={i} s={s} />
        ))}
      </LoadingRegion>
    );
  }

  return (
    <LoadingRegion label={label} style={pageHeight ? { height: pageHeight } : s.unmeasured} testID={testID}>
      <CardPage s={s} />
    </LoadingRegion>
  );
}

type Styles = ReturnType<typeof makeStyles>;

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    unmeasured: { minHeight: 520 },
    page: {
      flex: 1,
      paddingHorizontal: SPACING.SCREEN_HORIZONTAL,
      paddingTop: 24,
      paddingBottom: 120,
      justifyContent: 'space-between',
    },
    posterRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 8 },
    avatar: { width: 48, height: 48, borderRadius: 24 },
    pill: { width: 88, height: 26, borderRadius: 999, marginLeft: 'auto' },
    main: { gap: 12, marginTop: 16 },
    footer: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: t.surface,
      borderRadius: 16,
      padding: 16,
      borderWidth: 1,
      ...t.insetBorder,
    },
    cta: { width: 132, height: 48, borderRadius: 12 },

    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: SPACING.ELEMENT_GAP,
      // Same fill as the real row: a deep green in dark mode.
      backgroundColor: t.isDark ? 'rgba(2,44,34,0.55)' : t.surface,
      borderRadius: SPACING.ELEMENT_GAP,
      padding: SPACING.ELEMENT_GAP,
      marginBottom: 10,
      minHeight: SIZING.MIN_TOUCH_TARGET + SPACING.ELEMENT_GAP * 2,
    },
    rowAvatar: { width: 36, height: 36, borderRadius: 18 },
    rowMain: { flex: 1 },

    carousel: { flexDirection: 'row', gap: 12, marginBottom: 14, overflow: 'visible' },
    pair: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 10 },
    coverCard: {
      borderRadius: 16,
      overflow: 'hidden',
      backgroundColor: t.surfaceRaised,
      borderWidth: 1,
      ...t.insetBorder,
    },
    coverInfo: { flex: 1, padding: 10 },
    coverMeta: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      marginTop: 'auto',
    },
  });
}
