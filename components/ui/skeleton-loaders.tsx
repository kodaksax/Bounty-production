/**
 * Placeholder shapes for content that is loading, each built from the real
 * component's own measurements (named in its comment). Change one, change the
 * other: a skeleton that is the wrong size is worse than none, because the
 * screen jumps when the content lands.
 *
 * Home's board has its own file (components/bounty-feed-skeleton.tsx).
 * Timing, the spoken label and the slow note come from LoadingRegion.
 */
import React from 'react';
import { StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAppThemeContext } from 'lib/themes';
import type { AppTheme } from '../../lib/themes/types';
import { FOCUS } from '../../lib/themes/poster-palette';
import { LoadingRegion } from './loading';
import { Skeleton, SkeletonLine } from './skeleton';

function useSkeletonStyles() {
  const { theme } = useAppThemeContext();
  return React.useMemo(() => makeStyles(theme), [theme]);
}

const times = (count: number, render: (i: number) => React.ReactNode) =>
  Array.from({ length: count }, (_, i) => render(i));

/* ─────────────────────────── Lists ─────────────────────────── */

/** Messages inbox rows (messaging/conversation-list-row.tsx). */
export function ConversationsListSkeleton({ count = 5 }: { count?: number }) {
  const s = useSkeletonStyles();
  return (
    <LoadingRegion label="Loading messages">
      {times(count, (i) => (
        <View key={i} style={s.conversationRow}>
          <Skeleton style={s.circle48} />
          <View style={s.flex}>
            <View style={s.spread}>
              <SkeletonLine lineHeight={20} width={i % 2 ? 110 : 140} />
              <SkeletonLine lineHeight={16} width={36} />
            </View>
            <SkeletonLine lineHeight={19} width={i % 2 ? '88%' : '70%'} />
          </View>
        </View>
      ))}
    </LoadingRegion>
  );
}

/** A conversation's bubbles (MessageBubble.tsx), newest at the bottom. */
export function ChatMessagesListSkeleton({ count = 6 }: { count?: number }) {
  const s = useSkeletonStyles();
  const widths = ['62%', '44%', '70%', '36%', '54%', '66%'] as const;
  return (
    <LoadingRegion label="Loading messages" style={s.chat}>
      {times(count, (i) => (
        <Skeleton
          key={i}
          style={{
            height: i % 3 === 0 ? 62 : 40,
            width: widths[i % widths.length],
            borderRadius: 18,
            marginBottom: 12,
            alignSelf: i % 2 ? 'flex-end' : 'flex-start',
          }}
        />
      ))}
    </LoadingRegion>
  );
}

/** Wallet and transaction history rows (transaction-history-screen.tsx). */
export function TransactionsListSkeleton({ count = 4 }: { count?: number }) {
  const s = useSkeletonStyles();
  return (
    <LoadingRegion label="Loading transactions">
      {times(count, (i) => (
        <View key={i} style={s.transactionCard}>
          <Skeleton style={s.circle44} />
          <View style={s.flex}>
            <View style={s.spread}>
              <SkeletonLine lineHeight={20} width={i % 2 ? 120 : 150} />
              <SkeletonLine lineHeight={20} width={64} />
            </View>
            <View style={{ height: 6 }} />
            <SkeletonLine lineHeight={16} width={72} />
          </View>
        </View>
      ))}
    </LoadingRegion>
  );
}

/** Notification rows (notification-list-item.tsx). */
export function NotificationsListSkeleton({ count = 7 }: { count?: number }) {
  const s = useSkeletonStyles();
  return (
    <LoadingRegion label="Loading notifications">
      {times(count, (i) => (
        <View key={i} style={s.notificationRow}>
          <Skeleton style={s.notificationIcon} />
          <View style={s.flex}>
            <View style={s.spread}>
              <SkeletonLine lineHeight={18} width={i % 2 ? 130 : 170} />
              <SkeletonLine lineHeight={16} width={28} />
            </View>
            <SkeletonLine lineHeight={18} width={i % 2 ? '74%' : '92%'} />
          </View>
        </View>
      ))}
    </LoadingRegion>
  );
}

/** People rows: followers, following. */
export function PeopleListSkeleton({ count = 6 }: { count?: number }) {
  const s = useSkeletonStyles();
  return (
    <LoadingRegion label="Loading people" style={s.padX}>
      {times(count, (i) => (
        <View key={i} style={s.personRow}>
          <Skeleton style={s.circle48} />
          <View style={s.flex}>
            <SkeletonLine lineHeight={21} width={i % 2 ? 120 : 150} />
            <SkeletonLine lineHeight={19} width={90} />
          </View>
        </View>
      ))}
    </LoadingRegion>
  );
}

/** A past job as a card: history-screen.tsx, archived-bounty-card.tsx. */
export function JobRecordsSkeleton({ count = 4, label = 'Loading jobs' }: { count?: number; label?: string }) {
  const s = useSkeletonStyles();
  return (
    <LoadingRegion label={label}>
      {times(count, (i) => (
        <View key={i} style={s.recordCard}>
          <View style={s.spread}>
            <Skeleton style={s.pill} />
            <SkeletonLine lineHeight={16} width={64} />
          </View>
          <SkeletonLine lineHeight={22} width={i % 2 ? '64%' : '82%'} />
          <View>
            <SkeletonLine lineHeight={20} width="94%" />
            <SkeletonLine lineHeight={20} width="70%" />
          </View>
          <SkeletonLine lineHeight={22} width={56} />
        </View>
      ))}
    </LoadingRegion>
  );
}

/** Bounty rows inside another screen: "Bounties Posted" on a profile (bounty-compact-item.tsx). */
export function BountyRowsSkeleton({ count = 3 }: { count?: number }) {
  const s = useSkeletonStyles();
  return (
    <LoadingRegion label="Loading bounties">
      {times(count, (i) => (
        <View key={i} style={s.bountyRow}>
          <Skeleton style={s.circle36} />
          <View style={s.flex}>
            <SkeletonLine lineHeight={22} width={i % 2 ? '62%' : '80%'} />
            <SkeletonLine lineHeight={18} width="48%" />
          </View>
          <SkeletonLine lineHeight={20} width={44} />
        </View>
      ))}
    </LoadingRegion>
  );
}

/** Linked card or bank rows (wallet-screen.tsx `accountCard`). */
export function PaymentMethodSkeleton({ count = 1 }: { count?: number }) {
  const s = useSkeletonStyles();
  return (
    <LoadingRegion label="Loading payment methods">
      {times(count, (i) => (
        <View key={i} style={s.accountCard}>
          <Skeleton style={s.accountIcon} />
          <View style={s.flex}>
            <SkeletonLine lineHeight={20} width={150} />
            <SkeletonLine lineHeight={18} width={120} />
          </View>
        </View>
      ))}
    </LoadingRegion>
  );
}

/* ─────────────────────────── Profiles ─────────────────────────── */

function ProfileCard({ s }: { s: Styles }) {
  return (
    <View style={s.profileCard}>
      <View style={s.profileHeader}>
        <Skeleton style={s.circle64} />
        <View style={s.flex}>
          <SkeletonLine lineHeight={28} width={140} />
          <SkeletonLine lineHeight={16} width={84} />
        </View>
      </View>
      <View style={{ height: 12 }} />
      <SkeletonLine lineHeight={20} width="92%" />
      <View style={s.profileStats}>
        {times(2, (i) => (
          <View key={i} style={s.center}>
            <SkeletonLine lineHeight={32} width={32} />
            <SkeletonLine lineHeight={20} width={88} />
          </View>
        ))}
      </View>
    </View>
  );
}

/** The card at the top of a profile (enhanced-profile-section.tsx). */
export function EnhancedProfileSectionSkeleton() {
  const s = useSkeletonStyles();
  return (
    <LoadingRegion label="Loading profile">
      <ProfileCard s={s} />
    </LoadingRegion>
  );
}

/** Someone else's whole profile (app/profile/[userId].tsx). */
export function UserProfileScreenSkeleton() {
  const s = useSkeletonStyles();
  return (
    <LoadingRegion label="Loading profile" style={s.padX}>
      <ProfileCard s={s} />
      <View style={s.profileActions}>
        <Skeleton style={s.profileButton} />
        <Skeleton style={s.profileButton} />
      </View>
      <SkeletonLine lineHeight={24} width={120} />
      <View style={s.bountyRowGroup}>
        {times(2, (i) => (
          <View key={i} style={s.bountyRow}>
            <Skeleton style={s.circle36} />
            <View style={s.flex}>
              <SkeletonLine lineHeight={22} width={i ? '62%' : '80%'} />
              <SkeletonLine lineHeight={18} width="48%" />
            </View>
            <SkeletonLine lineHeight={20} width={44} />
          </View>
        ))}
      </View>
    </LoadingRegion>
  );
}

/** Work-sample tiles. The section keeps its own heading while these load. */
export function PortfolioSkeleton({ count = 3 }: { count?: number }) {
  const s = useSkeletonStyles();
  return (
    <LoadingRegion label="Loading work samples">
      <View style={s.portfolio}>
        {times(count, (i) => (
          <Skeleton key={i} style={s.portfolioTile} />
        ))}
      </View>
    </LoadingRegion>
  );
}

/* ─────────────────────────── Jobs ─────────────────────────── */

/** My Jobs' one big card (my-jobs/featured-job-card.tsx). */
export function FeaturedJobSkeleton({ heroHeight = FOCUS.featureHero }: { heroHeight?: number }) {
  const s = useSkeletonStyles();
  return (
    <LoadingRegion label="Loading your jobs">
      <View style={s.featured}>
        <Skeleton style={{ height: heroHeight, borderRadius: 0 }} />
        <View style={s.featuredInfo}>
          <SkeletonLine lineHeight={18} width="48%" />
          <View>
            <SkeletonLine lineHeight={30} width="92%" />
            <SkeletonLine lineHeight={30} width="56%" />
          </View>
          <SkeletonLine lineHeight={20} width="40%" />
          <SkeletonLine lineHeight={26} width="70%" />
          <View>
            <SkeletonLine lineHeight={25} width="96%" />
            <SkeletonLine lineHeight={25} width="60%" />
          </View>
          <Skeleton style={s.featuredAction} />
        </View>
      </View>
    </LoadingRegion>
  );
}

/**
 * A job's own page, poster or helper: the header, the five-step bar, what's
 * happening and the pinned next step (poster/layout.tsx, workspace-header.tsx,
 * poster/questions.tsx). Pass the screen's real top bar so there is a way back
 * while it loads.
 */
export function JobWorkspaceSkeleton({
  topBar,
  label = 'Loading the job',
  testID,
}: {
  topBar?: React.ReactNode;
  label?: string;
  testID?: string;
}) {
  const s = useSkeletonStyles();
  return (
    <SafeAreaView style={s.workspace} edges={['top', 'bottom']}>
      {topBar ? <View style={s.workspaceTop}>{topBar}</View> : null}
      <LoadingRegion label={label} style={s.flex} testID={testID}>
        <View style={s.workspaceBody}>
          <View style={s.jobRow}>
            <Skeleton style={s.jobTile} />
            <View style={s.flex}>
              <SkeletonLine lineHeight={23} width="84%" />
              <SkeletonLine lineHeight={18} width="52%" />
            </View>
          </View>
          <View style={s.steps}>
            {times(5, (i) => (
              <Skeleton key={i} style={s.step} />
            ))}
          </View>
          <SkeletonLine lineHeight={18} width="56%" />
          <View style={s.questionGroup}>
            <SkeletonLine lineHeight={18} width={130} />
            <SkeletonLine lineHeight={35} width="90%" />
            <SkeletonLine lineHeight={35} width="60%" />
          </View>
          <View style={s.questionGroup}>
            <SkeletonLine lineHeight={18} width={120} />
            <SkeletonLine lineHeight={26} width="96%" />
            <SkeletonLine lineHeight={26} width="72%" />
          </View>
        </View>
        <View style={s.workspaceFooter}>
          <Skeleton style={s.workspaceAction} />
        </View>
      </LoadingRegion>
    </SafeAreaView>
  );
}

/** The helper screens' name for the same page. */
export function HunterDashboardSkeleton({ topBar }: { topBar?: React.ReactNode }) {
  return <JobWorkspaceSkeleton topBar={topBar} />;
}

/**
 * A job someone is deciding on (app/bounty/[id]/public.tsx). `header` is the
 * screen's real one, so there is a way back while it loads.
 */
export function BountyDetailSkeleton({ header, testID }: { header?: React.ReactNode; testID?: string }) {
  const s = useSkeletonStyles();
  return (
    <SafeAreaView style={s.detail} edges={['top', 'bottom']}>
      {header}
      <LoadingRegion label="Loading the job" style={s.flex} testID={testID}>
        <View style={s.detailBody}>
          <View style={s.detailCard}>
            <View style={s.spread}>
              <Skeleton style={s.pill} />
              <SkeletonLine lineHeight={18} width={72} />
            </View>
            <View style={{ height: 16 }} />
            <SkeletonLine lineHeight={34} width="90%" />
            <SkeletonLine lineHeight={34} width="55%" />
            <View style={{ height: 16 }} />
            <SkeletonLine lineHeight={39} width={96} />
            <View style={s.detailDivider} />
            <View style={s.detailPoster}>
              <Skeleton style={s.circle44} />
              <View style={s.flex}>
                <SkeletonLine lineHeight={17} width={64} />
                <SkeletonLine lineHeight={20} width={128} />
              </View>
            </View>
          </View>
          <View style={s.detailCard}>
            <SkeletonLine lineHeight={22} width={110} />
            <View style={{ height: 16 }} />
            <SkeletonLine lineHeight={24} width="100%" />
            <SkeletonLine lineHeight={24} width="94%" />
            <SkeletonLine lineHeight={24} width="68%" />
          </View>
        </View>
        <View style={s.detailFooter}>
          <Skeleton style={s.detailAction} />
        </View>
      </LoadingRegion>
    </SafeAreaView>
  );
}

/* ─────────────────────────── Admin ─────────────────────────── */

/** Stat tiles, then a list: the overview, analytics and command centre. */
export function DashboardSkeleton({ label = 'Loading the dashboard' }: { label?: string }) {
  const s = useSkeletonStyles();
  return (
    <LoadingRegion label={label} style={s.adminPad}>
      <View style={s.metrics}>
        {times(6, (i) => (
          <View key={i} style={s.metricTile}>
            <SkeletonLine lineHeight={16} width="70%" />
            <SkeletonLine lineHeight={34} width="46%" />
          </View>
        ))}
      </View>
      <AdminRows s={s} count={3} />
    </LoadingRegion>
  );
}

/** Queue and table rows on the admin screens. */
export function AdminListSkeleton({ label = 'Loading', count = 6 }: { label?: string; count?: number }) {
  const s = useSkeletonStyles();
  return (
    <LoadingRegion label={label} style={s.adminPad}>
      <AdminRows s={s} count={count} />
    </LoadingRegion>
  );
}

function AdminRows({ s, count }: { s: Styles; count: number }) {
  return (
    <>
      {times(count, (i) => (
        <View key={i} style={s.adminCard}>
          <View style={s.spread}>
            <SkeletonLine lineHeight={20} width={i % 2 ? '44%' : '58%'} />
            <Skeleton style={s.pill} />
          </View>
          <SkeletonLine lineHeight={18} width="82%" />
          <SkeletonLine lineHeight={18} width="40%" />
        </View>
      ))}
    </>
  );
}

/* ─────────────────────────── Styles ─────────────────────────── */

type Styles = ReturnType<typeof makeStyles>;

function makeStyles(t: AppTheme) {
  const p = t.poster;
  return StyleSheet.create({
    flex: { flex: 1 },
    center: { alignItems: 'center' },
    padX: { paddingHorizontal: 16 },
    spread: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    circle36: { width: 36, height: 36, borderRadius: 18 },
    circle44: { width: 44, height: 44, borderRadius: 22 },
    circle48: { width: 48, height: 48, borderRadius: 24 },
    circle64: { width: 64, height: 64, borderRadius: 32 },
    pill: { width: 76, height: 23, borderRadius: 999 },

    conversationRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.spacing.md,
      paddingVertical: t.spacing.md,
      paddingHorizontal: t.spacing.lg,
    },
    chat: { flex: 1, justifyContent: 'flex-end', paddingHorizontal: 16, paddingBottom: 84 },
    transactionCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 14,
      backgroundColor: t.surface,
      borderRadius: 12,
      padding: 16,
      marginBottom: 10,
      borderWidth: 1,
      ...t.insetBorder,
    },
    notificationRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      paddingVertical: 12,
      paddingHorizontal: 14,
      minHeight: 78,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: t.border,
      backgroundColor: t.surface,
    },
    notificationIcon: { width: 36, height: 36, borderRadius: 12, marginRight: 12, marginTop: 2 },
    personRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingVertical: 12,
      borderBottomWidth: 1,
      borderBottomColor: t.border,
    },
    recordCard: {
      backgroundColor: t.surface,
      borderRadius: 12,
      padding: 16,
      marginBottom: 12,
      borderWidth: 1,
      borderColor: t.surfaceSecondary,
      gap: 8,
    },
    bountyRowGroup: { marginTop: 8 },
    bountyRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      backgroundColor: t.surface,
      borderRadius: 12,
      padding: 12,
      marginBottom: 10,
      minHeight: 68,
    },
    accountCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      backgroundColor: t.surface,
      borderRadius: 12,
      padding: 16,
      marginBottom: 8,
    },
    accountIcon: { width: 48, height: 48, borderRadius: 8 },

    profileCard: { backgroundColor: t.surface, borderRadius: 16, padding: 16, marginBottom: 16 },
    profileHeader: { flexDirection: 'row', alignItems: 'center', gap: 16 },
    profileStats: {
      flexDirection: 'row',
      justifyContent: 'space-around',
      marginTop: 16,
      paddingTop: 12,
      borderTopWidth: 1,
      borderTopColor: t.surfaceSecondary,
    },
    profileActions: { flexDirection: 'row', gap: 12, marginBottom: 20 },
    profileButton: { flex: 1, height: 48, borderRadius: 12 },
    portfolio: { flexDirection: 'row', gap: 12 },
    portfolioTile: { width: 128, height: 128, borderRadius: 8 },

    featured: { backgroundColor: p.card, borderRadius: FOCUS.featureRadius, overflow: 'hidden' },
    featuredInfo: { paddingTop: 22, paddingHorizontal: 22, paddingBottom: 24, gap: 10 },
    featuredAction: { height: FOCUS.featureAction, borderRadius: 18, marginTop: 6 },

    workspace: { flex: 1, backgroundColor: p.bg },
    workspaceTop: { paddingHorizontal: 20, paddingBottom: 4 },
    workspaceBody: { flex: 1, paddingTop: 4, paddingHorizontal: 20, gap: 12 },
    jobRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    jobTile: { width: FOCUS.jobIcon, height: FOCUS.jobIcon, borderRadius: 15 },
    steps: { flexDirection: 'row', gap: FOCUS.stepGap },
    step: { flex: 1, height: FOCUS.stepHeight, borderRadius: 3 },
    questionGroup: { gap: 6, paddingTop: 10 },
    workspaceFooter: {
      borderTopWidth: 1,
      borderTopColor: p.line,
      paddingTop: 12,
      paddingHorizontal: 20,
      paddingBottom: 12,
    },
    workspaceAction: { height: FOCUS.buttonPrimary, borderRadius: FOCUS.buttonRadius },

    detail: { flex: 1, backgroundColor: t.background },
    detailBody: { flex: 1, padding: 16, gap: 16, overflow: 'hidden' },
    detailCard: {
      backgroundColor: t.surface,
      borderRadius: 24,
      padding: 24,
      borderWidth: 1,
      ...t.insetBorder,
    },
    detailDivider: { height: 1, backgroundColor: t.border, marginVertical: 20 },
    detailPoster: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    detailFooter: {
      paddingHorizontal: 16,
      paddingTop: 12,
      paddingBottom: 8,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: t.border,
    },
    detailAction: { height: 56, borderRadius: 16 },

    adminPad: { padding: 16 },
    metrics: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginBottom: 20 },
    metricTile: {
      flexGrow: 1,
      flexBasis: '45%',
      backgroundColor: t.surface,
      borderRadius: 12,
      padding: 16,
    },
    adminCard: {
      backgroundColor: t.surface,
      borderRadius: 12,
      padding: 16,
      marginBottom: 12,
      gap: 6,
    },
  });
}
