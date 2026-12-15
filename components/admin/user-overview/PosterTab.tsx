// User page › As poster: jobs, offers received (oldest waiting), funding and
// money held on their jobs right now.
import { useRouter } from 'expo-router';
import React from 'react';
import { Text } from 'react-native';
import { useAppTheme } from '../../../hooks/use-app-theme';
import type { UserOverview } from '../../../lib/admin/userOverviewClient';
import { ROUTES } from '../../../lib/routes';
import { AdminLinkRow, AdminPanel, AdminRow, AdminSection, formatMoney } from '../AdminUI';
import { CaseNote, EmptyNote, JOB_STATUS_WORD, Line, ListPanel, Stats, when, WithSection } from './parts';

export function PosterTab({ overview, userId }: { overview: UserOverview; userId: string }) {
  const router = useRouter();
  const { theme } = useAppTheme();

  return (
    <WithSection section={overview.poster} source="their jobs as a poster">
      {(p) => (
        <>
          <AdminSection title="Jobs posted">
            <Stats
              items={[
                { label: 'Posted', value: p.jobs.total },
                { label: 'Taking offers', value: p.jobs.open },
                { label: 'Helper working', value: p.jobs.inProgress },
                { label: 'Done', value: p.jobs.completed },
                { label: 'Cancelled / closed', value: p.jobs.cancelled },
                ...(p.jobs.test > 0 ? [{ label: 'Test jobs', value: p.jobs.test }] : []),
              ]}
            />
            {p.jobs.recent.length === 0 ? (
              <EmptyNote text="They haven't posted a job." />
            ) : (
              <ListPanel>
                {p.jobs.recent.map((j, i) => (
                  <Line
                    key={j.id}
                    title={j.title}
                    sub={`${JOB_STATUS_WORD[j.status] ?? j.status} · ${j.isForHonor ? 'for honor' : formatMoney(j.amount)} · ${j.offers} offer${j.offers === 1 ? '' : 's'}${j.pendingOffers ? ` (${j.pendingOffers} waiting)` : ''} · posted ${when(j.createdAt)}`}
                    onPress={() => router.push(ROUTES.ADMIN.BOUNTY_DETAIL(j.id) as never)}
                    last={i === p.jobs.recent.length - 1}
                  />
                ))}
              </ListPanel>
            )}
            {p.jobs.total > p.jobs.recent.length ? (
              <AdminPanel style={{ paddingVertical: 0, marginTop: theme.spacing.sm }}>
                <AdminLinkRow
                  icon="work"
                  label="All their jobs"
                  count={p.jobs.total}
                  onPress={() => router.push(`${ROUTES.ADMIN.BOUNTIES}?posterId=${userId}` as never)}
                  last
                />
              </AdminPanel>
            ) : null}
          </AdminSection>

          <AdminSection title="Offers received">
            {p.offersReceived.pending > 0 && p.offersReceived.oldestPendingAt ? (
              <CaseNote tone="warning" icon="hourglass-bottom">
                {`${p.offersReceived.pending} offer${p.offersReceived.pending === 1 ? ' is' : 's are'} waiting for them; the oldest since ${when(p.offersReceived.oldestPendingAt)}${p.offersReceived.neverOpened ? `. ${p.offersReceived.neverOpened} never opened` : ''}.`}
              </CaseNote>
            ) : null}
            <Stats
              items={[
                { label: 'Offers received', value: p.offersReceived.total },
                { label: 'Waiting', value: p.offersReceived.pending, tone: p.offersReceived.pending ? 'warning' : undefined },
                { label: 'Hired', value: p.offersReceived.accepted },
                { label: 'Not chosen / closed', value: p.offersReceived.declinedOrClosed },
              ]}
            />
            {p.offersReceived.oldestPendingBountyId ? (
              <AdminPanel style={{ paddingVertical: 0 }}>
                <AdminLinkRow
                  icon="schedule"
                  label="Open the job with the oldest waiting offer"
                  onPress={() =>
                    router.push(`${ROUTES.ADMIN.BOUNTY_DETAIL(p.offersReceived.oldestPendingBountyId!)}?tab=offers` as never)
                  }
                  last
                />
              </AdminPanel>
            ) : null}
          </AdminSection>

          <AdminSection title="Funding">
            <AdminPanel>
              <AdminRow label="Held on their jobs now" value={formatMoney(p.funding.heldNow)} icon="lock" />
              <AdminRow label="Jobs holding money" value={String(p.funding.jobsHolding)} icon="work-outline" />
              <AdminRow label="Paid in from wallet (escrow)" value={formatMoney(p.funding.v1EscrowFunded)} icon="account-balance-wallet" />
              <AdminRow label="Charged by card (pays at hire)" value={formatMoney(p.funding.v2Captured)} icon="credit-card" />
              <AdminRow label="Card holds (newest flow)" value={formatMoney(p.funding.v3Funded)} icon="credit-score" last />
            </AdminPanel>
            <Text style={{ fontSize: 12, color: theme.textSecondary, lineHeight: 18 }}>
              Held = money on a job that isn&apos;t settled yet: wallet escrow minus what was released, the fee and
              refunds, plus card payments not yet paid out or refunded.
            </Text>
          </AdminSection>
        </>
      )}
    </WithSection>
  );
}
