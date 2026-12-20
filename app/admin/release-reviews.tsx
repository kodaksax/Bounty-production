// app/admin/release-reviews.tsx - Releases held for a person to decide.
//
// Approve runs the normal release. Reject leaves the money held and records
// why; it never refunds.
import React, { useCallback, useEffect, useState } from 'react';
import { RefreshControl, ScrollView, Text, View } from 'react-native';
import { AdminHeader } from '../../components/admin/AdminHeader';
import {
  AdminButton,
  AdminEmpty,
  AdminError,
  AdminErrorBanner,
  AdminLoading,
  AdminPanel,
  AdminScreen,
} from '../../components/admin/AdminUI';
import { errorMessage, useAdminSheet, type SheetTargetRow } from '../../components/admin/ConfirmSheet';
import { useAppTheme } from '../../hooks/use-app-theme';
import {
  REASON_LABELS,
  approveRelease,
  fetchReleaseReviews,
  rejectReleaseReview,
  type ReleaseReview,
} from '../../lib/admin/releaseReviewsClient';
import { ROUTES } from '../../lib/routes';

export const REJECT_REASONS = [
  'Suspected collusion between the accounts',
  'Card risk (Stripe Radar)',
  'The work is not believable',
  'Waiting for more information',
];

const money = (n: number) => `$${n.toFixed(2)}`;

function daysOld(since: string | null): string {
  if (!since) return 'age unknown';
  const days = Math.floor((Date.now() - new Date(since).getTime()) / 86_400_000);
  return days < 1 ? 'under a day old' : `${days} day${days === 1 ? '' : 's'} old`;
}

function fundingGap(review: ReleaseReview): string {
  if (!review.fundedAt) return 'Funding time unknown';
  const minutes = Math.round(
    (new Date(review.requestedAt).getTime() - new Date(review.fundedAt).getTime()) / 60_000
  );
  if (minutes < 120) return `Release asked ${Math.max(minutes, 0)} min after funding`;
  return `Release asked ${Math.round(minutes / 60)} h after funding`;
}

function radarText(level: string, blocked: number): string {
  const base = level === 'unknown' ? 'no Radar record' : `Radar ${level}`;
  return blocked > 0 ? `${base}, ${blocked} blocked` : base;
}

function statusText(review: ReleaseReview): string {
  if (review.status === 'release_pending') return 'Waiting for a decision';
  if (review.status === 'rejected') return `Rejected, money held: ${review.decisionReason ?? ''}`;
  if (review.status === 'superseded') return 'Settled by dispute resolution';
  return review.releasedAt ? 'Approved and released' : 'Approved, release not finished';
}

function targetRows(review: ReleaseReview): SheetTargetRow[] {
  return [
    { label: 'Job', value: review.bountyTitle },
    { label: 'Amount', value: money(review.amount) },
    { label: 'Poster', value: review.posterName },
    { label: 'Helper', value: review.hunterName },
    {
      label: 'Radar',
      value: review.radarLevel,
      tone: review.radarLevel === 'highest' ? 'danger' : 'default',
    },
  ];
}

export default function AdminReleaseReviewsScreen() {
  const { theme } = useAppTheme();
  const sheet = useAdminSheet();
  const [reviews, setReviews] = useState<ReleaseReview[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setReviews(await fetchReleaseReviews());
      setError(null);
    } catch (err) {
      setError(errorMessage(err, 'Could not load the queue.'));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const approve = async (review: ReleaseReview) => {
    const ok = await sheet.confirm({
      title: 'Release this payment?',
      body: 'The money goes to the helper. This cannot be undone from the console.',
      target: targetRows(review),
      confirmLabel: 'Release payment',
      destructive: true,
      typedPhrase: 'release',
    });
    if (!ok) return;
    setBusyId(review.id);
    try {
      const message = await approveRelease(review);
      sheet.notify({ tone: 'success', title: 'Release approved', message });
    } catch (err) {
      sheet.notify({
        tone: 'error',
        title: 'The release did not finish',
        message: errorMessage(err, 'Refresh the list to check before trying again.'),
      });
    }
    await load();
    setBusyId(null);
  };

  const reject = async (review: ReleaseReview) => {
    const reason = await sheet.choose<string>({
      title: 'Why reject it?',
      body: 'The money stays held. Nothing is refunded.',
      target: targetRows(review),
      options: REJECT_REASONS.map(value => ({ value, label: value })),
    });
    if (!reason) return;
    const ok = await sheet.confirm({
      title: 'Reject this release?',
      target: [
        ...targetRows(review),
        { label: 'Reason', value: reason },
        { label: 'Money', value: 'Stays held. No refund.', tone: 'warning' },
      ],
      confirmLabel: 'Reject release',
      destructive: true,
    });
    if (!ok) return;
    setBusyId(review.id);
    try {
      await rejectReleaseReview(review.id, reason);
      sheet.notify({ tone: 'success', title: 'Release rejected', message: 'The money is still held.' });
    } catch (err) {
      sheet.notify({
        tone: 'error',
        title: "Couldn't reject the release",
        message: errorMessage(err, 'Refresh the list and try again.'),
      });
    }
    await load();
    setBusyId(null);
  };

  const line = { color: theme.textSecondary, fontSize: 13, lineHeight: 19 };

  return (
    <AdminScreen>
      <AdminHeader title="Release Reviews" backFallback={ROUTES.ADMIN.INDEX} />
      {reviews === null ? (
        error ? (
          <AdminError message={error} onRetry={load} />
        ) : (
          <AdminLoading shape="list" label="Loading the queue…" />
        )
      ) : (
        <ScrollView
          contentContainerStyle={{ padding: theme.spacing.lg }}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={theme.primary} />
          }
        >
          {error ? <AdminErrorBanner message={error} onRetry={load} /> : null}
          {reviews.length === 0 ? (
            <AdminEmpty
              icon="check-circle"
              title="Nothing is held"
              description="No release has needed a review."
            />
          ) : (
            reviews.map(review => {
              const unfinished = review.status === 'approved' && !review.releasedAt;
              return (
                <AdminPanel key={review.id}>
                  <Text style={{ color: theme.text, fontSize: 18, fontWeight: '700' }}>
                    {money(review.amount)} · {review.bountyTitle}
                  </Text>
                  <Text
                    style={{
                      color: review.status === 'release_pending' ? theme.warning : theme.text,
                      fontWeight: '600',
                      marginVertical: theme.spacing.xs,
                    }}
                  >
                    {statusText(review)}
                  </Text>
                  <Text style={line}>
                    Poster {review.posterName} · {daysOld(review.posterSince)} ·{' '}
                    {radarText(review.posterRadar.worstLevel, review.posterRadar.blocked)}
                  </Text>
                  <Text style={line}>
                    Helper {review.hunterName} · {daysOld(review.hunterSince)} ·{' '}
                    {radarText(review.hunterRadar.worstLevel, review.hunterRadar.blocked)}
                  </Text>
                  <Text style={line}>{fundingGap(review)}</Text>
                  <Text style={line}>
                    Held because: {review.reasons.map(r => REASON_LABELS[r] ?? r).join('; ')}
                  </Text>

                  {review.status === 'release_pending' || review.status === 'rejected' || unfinished ? (
                    <View
                      style={{
                        flexDirection: 'row',
                        flexWrap: 'wrap',
                        gap: theme.spacing.sm,
                        marginTop: theme.spacing.md,
                      }}
                    >
                      <AdminButton
                        label={
                          unfinished
                            ? 'Run release again'
                            : review.status === 'rejected'
                              ? 'Approve instead'
                              : 'Approve and release'
                        }
                        onPress={() => void approve(review)}
                        loading={busyId === review.id}
                        disabled={busyId !== null}
                      />
                      {review.status === 'release_pending' ? (
                        <AdminButton
                          label="Reject"
                          variant="secondary"
                          onPress={() => void reject(review)}
                          disabled={busyId !== null}
                        />
                      ) : null}
                    </View>
                  ) : null}
                </AdminPanel>
              );
            })
          )}
        </ScrollView>
      )}
    </AdminScreen>
  );
}
