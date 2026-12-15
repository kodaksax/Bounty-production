// User page › As helper: offers, hires, submitted work, ratings, earnings
// (one line per release, credited to the hired helper) and withdrawals, with
// payout readiness read live from Stripe.
import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useState } from 'react';
import { Text } from 'react-native';
import { useAppTheme } from '../../../hooks/use-app-theme';
import {
  userOverviewClient,
  type PayoutReadiness,
  type UserOverview,
} from '../../../lib/admin/userOverviewClient';
import { ROUTES } from '../../../lib/routes';
import { AdminBadge, AdminButton, AdminPanel, AdminRow, AdminSection, formatMoney } from '../AdminUI';
import { EmptyNote, JOB_STATUS_WORD, Line, ListPanel, OFFER_STATUS_WORD, REJECTION_WORD, Stats, when, WithSection } from './parts';

const STRIPE_FIELD_WORD: Record<string, string> = {
  external_account: 'bank account',
  'individual.verification.document': 'ID document',
  'individual.id_number': 'SSN / ID number',
  'individual.ssn_last_4': 'last 4 of SSN',
  'tos_acceptance.date': 'accept Stripe terms',
  'tos_acceptance.ip': 'accept Stripe terms',
  'business_profile.url': 'website',
  'business_profile.mcc': 'business type',
};

function payoutLine(r: PayoutReadiness | null): { label: string; tone: 'success' | 'warning' | 'error' | 'neutral' } {
  if (!r) return { label: 'Checking Stripe…', tone: 'neutral' };
  switch (r.state) {
    case 'ready':
      return { label: 'Can be paid out', tone: 'success' };
    case 'not_ready':
      return { label: "Can't be paid out yet", tone: 'warning' };
    case 'no_account':
      return { label: 'No payout account set up', tone: 'neutral' };
    default:
      return { label: "Couldn't check Stripe", tone: 'error' };
  }
}

export function HelperTab({ overview, userId }: { overview: UserOverview; userId: string }) {
  const router = useRouter();
  const { theme } = useAppTheme();
  const [readiness, setReadiness] = useState<PayoutReadiness | null>(null);

  const checkStripe = useCallback(async () => {
    setReadiness(null);
    setReadiness(await userOverviewClient.fetchPayoutReadiness(userId));
  }, [userId]);

  useEffect(() => {
    void checkStripe();
  }, [checkStripe]);

  const line = payoutLine(readiness);
  const due = readiness ? [...readiness.pastDue, ...readiness.currentlyDue] : [];

  return (
    <>
      <WithSection section={overview.helper} source="their work as a helper">
        {(h) => (
          <>
            <AdminSection title="Offers made">
              <Stats
                items={[
                  { label: 'Offers', value: h.offers.total },
                  { label: 'Waiting', value: h.offers.pending },
                  { label: 'Hired', value: h.offers.accepted },
                  { label: 'Poster declined', value: h.offers.declined },
                  { label: 'Expired / closed', value: h.offers.expiredOrClosed },
                ]}
              />
              {h.offers.recent.length === 0 ? (
                <EmptyNote text="They haven't made an offer." />
              ) : (
                <ListPanel>
                  {h.offers.recent.map((o, i) => (
                    <Line
                      key={o.id}
                      title={o.title ?? 'Deleted job'}
                      sub={`${o.hired ? 'Hired' : OFFER_STATUS_WORD[o.status] ?? o.status}${o.rejectionSource && !o.hired ? ` (${REJECTION_WORD[o.rejectionSource] ?? o.rejectionSource})` : ''} · offered ${when(o.offeredAt)}`}
                      onPress={() => router.push(`${ROUTES.ADMIN.BOUNTY_DETAIL(o.bountyId)}?tab=offers` as never)}
                      last={i === h.offers.recent.length - 1}
                    />
                  ))}
                </ListPanel>
              )}
            </AdminSection>

            <AdminSection title="Hired for">
              <Stats
                items={[
                  { label: 'Hired', value: h.hires.total },
                  { label: 'Working now', value: h.hires.inProgress },
                  { label: 'Done', value: h.hires.completed },
                ]}
              />
              {h.hires.recent.length > 0 ? (
                <ListPanel>
                  {h.hires.recent.map((j, i) => (
                    <Line
                      key={j.id}
                      title={j.title}
                      sub={`${JOB_STATUS_WORD[j.status] ?? j.status} · ${formatMoney(j.amount)} · posted ${when(j.createdAt)}`}
                      onPress={() => router.push(ROUTES.ADMIN.BOUNTY_DETAIL(j.id) as never)}
                      last={i === h.hires.recent.length - 1}
                    />
                  ))}
                </ListPanel>
              ) : null}
            </AdminSection>

            <AdminSection title="Work sent in">
              <Stats
                items={[
                  { label: 'Sent in', value: h.submissions.total },
                  { label: 'Waiting for review', value: h.submissions.pending },
                  { label: 'Approved', value: h.submissions.approved },
                  { label: 'Changes asked', value: h.submissions.revisionRequested },
                  { label: 'Rejected', value: h.submissions.rejected },
                ]}
              />
            </AdminSection>

            <AdminSection title="Ratings">
              <Stats
                items={[
                  { label: 'Received', value: h.ratings.received },
                  { label: 'Average', value: h.ratings.average == null ? null : h.ratings.average.toFixed(1) },
                  { label: 'Given', value: h.ratings.given },
                  ...(h.ratings.receivedHidden ? [{ label: 'Hidden', value: h.ratings.receivedHidden }] : []),
                ]}
              />
              {h.ratings.recent.length > 0 ? (
                <ListPanel>
                  {h.ratings.recent.map((r, i) => (
                    <Line
                      key={r.id}
                      title={`${'★'.repeat(Math.round(r.rating))} ${r.rating}${r.hidden ? ' · hidden' : ''}`}
                      sub={`${r.comment ? `“${r.comment}” · ` : ''}${when(r.createdAt)}`}
                      last={i === h.ratings.recent.length - 1}
                    />
                  ))}
                </ListPanel>
              ) : null}
            </AdminSection>
          </>
        )}
      </WithSection>

      <AdminSection title="Earnings">
        <WithSection section={overview.earnings} source="their earnings">
          {(e) => (
            <>
              <Stats
                items={[
                  { label: 'Earned (after fee)', value: e.total == null ? null : formatMoney(e.total) },
                  { label: 'Paid jobs', value: e.count },
                ]}
              />
              {e.total == null ? (
                <Text style={{ fontSize: 12, color: theme.warning, marginBottom: 8 }}>
                  {e.missingAmounts} release{e.missingAmounts === 1 ? ' has' : 's have'} no recorded amount, so there is no total.
                </Text>
              ) : null}
              {e.releases.length === 0 ? (
                <EmptyNote text="No money has been released to them yet." />
              ) : (
                <ListPanel>
                  {e.releases.map((r, i) => (
                    <Line
                      key={`${r.rail}-${r.ref}`}
                      title={r.title ?? 'Deleted job'}
                      sub={`${when(r.at)}${r.fee != null ? ` · fee ${formatMoney(r.fee)}` : ''}`}
                      right={r.net == null ? '—' : formatMoney(r.net)}
                      onPress={r.bountyId ? () => router.push(`${ROUTES.ADMIN.BOUNTY_DETAIL(r.bountyId!)}?tab=money` as never) : undefined}
                      last={i === e.releases.length - 1}
                    />
                  ))}
                </ListPanel>
              )}
            </>
          )}
        </WithSection>
      </AdminSection>

      <AdminSection title="Getting paid">
        <AdminPanel>
          <AdminRow
            label="Stripe, checked now"
            value={<AdminBadge label={line.label} tone={line.tone} icon="account-balance" />}
            icon="sync"
          />
          {readiness?.state === 'unavailable' ? (
            <AdminRow label="Why" value={readiness.error ?? 'No answer'} icon="error-outline" />
          ) : null}
          {due.length > 0 ? (
            <AdminRow
              label="Still needed"
              value={Array.from(new Set(due.map((d) => STRIPE_FIELD_WORD[d] ?? d))).join(', ')}
              icon="assignment-late"
            />
          ) : null}
          {readiness?.disabledReason ? (
            <AdminRow label="Stripe says" value={readiness.disabledReason} icon="block" />
          ) : null}
          {readiness?.bankAccounts != null ? (
            <AdminRow label="Bank accounts" value={String(readiness.bankAccounts)} icon="account-balance" />
          ) : null}
          {readiness && readiness.cachedPayoutsEnabled != null && readiness.payoutsEnabled != null &&
          readiness.cachedPayoutsEnabled !== readiness.payoutsEnabled ? (
            <AdminRow
              label="Our copy disagrees"
              value={`Profile says payouts ${readiness.cachedPayoutsEnabled ? 'on' : 'off'}; Stripe says ${readiness.payoutsEnabled ? 'on' : 'off'}`}
              icon="sync-problem"
            />
          ) : null}
          <WithSection section={overview.helper} source="their withdrawals">
            {(h) => (
              <>
                <AdminRow
                  label="Withdrawals"
                  value={`${h.withdrawals.completed} paid (${formatMoney(h.withdrawals.completedAmount)}) · ${h.withdrawals.pending} pending · ${h.withdrawals.failed} failed`}
                  icon="payments"
                />
                {h.payoutCached.payoutFailedAt ? (
                  <AdminRow
                    label="Last payout failure"
                    value={`${when(h.payoutCached.payoutFailedAt)}${h.payoutCached.payoutFailureCode ? ` · ${h.payoutCached.payoutFailureCode}` : ''}`}
                    icon="error-outline"
                  />
                ) : null}
              </>
            )}
          </WithSection>
          <AdminRow label="Stripe account" value={readiness?.accountId ?? '—'} icon="link" mono last />
        </AdminPanel>
        <AdminButton label="Check Stripe again" icon="refresh" variant="secondary" onPress={checkStripe} />
      </AdminSection>
    </>
  );
}
