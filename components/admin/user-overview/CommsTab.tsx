// User page › Comms: chat and notification counts (no message text), what
// failed to reach them, and their support conversations.
import React from 'react';
import type { UserOverview } from '../../../lib/admin/userOverviewClient';
import { AdminPanel, AdminRow, AdminSection } from '../AdminUI';
import { AdminSupportTickets } from '../AdminSupportTickets';
import { CaseNote, EmptyNote, Line, ListPanel, Stats, when, WithSection } from './parts';

const PROBLEM_WORD: Record<string, string> = {
  push_receipt: 'Phone refused the push',
  outbox_failed: 'Push and email both failed',
};

export function CommsTab({ overview, userId }: { overview: UserOverview; userId: string }) {
  return (
    <>
      <WithSection section={overview.comms} source="their messages and notifications">
        {(c) => {
          const problems =
            c.deliveryProblems.failedOutbox30d + c.deliveryProblems.pushErrors30d + c.deliveryProblems.emailFallbacks30d;
          return (
            <>
              <AdminSection title="Chats">
                <Stats
                  items={[
                    { label: 'Conversations', value: c.conversations },
                    { label: 'Messages sent', value: c.messagesSent },
                    { label: 'Last message', value: when(c.lastMessageAt) },
                  ]}
                />
              </AdminSection>

              <AdminSection title="Notifications">
                {c.pushTokens.enabled === 0 ? (
                  <CaseNote tone="warning" icon="notifications-off">
                    No phone is registered for push. They only see notices in the app or by email.
                  </CaseNote>
                ) : null}
                <AdminPanel>
                  <AdminRow label="Notifications" value={`${c.notifications.total} (${c.notifications.unread} unread)`} icon="notifications" />
                  <AdminRow label="Last one" value={when(c.notifications.lastAt)} icon="schedule" />
                  <AdminRow label="Phones for push" value={`${c.pushTokens.enabled} of ${c.pushTokens.total} on`} icon="smartphone" last />
                </AdminPanel>
              </AdminSection>

              <AdminSection title="Delivery problems (30 days)">
                <Stats
                  items={[
                    { label: 'Push refused', value: c.deliveryProblems.pushErrors30d, tone: c.deliveryProblems.pushErrors30d ? 'warning' : undefined },
                    { label: 'Sent by email instead', value: c.deliveryProblems.emailFallbacks30d },
                    { label: 'Failed outright', value: c.deliveryProblems.failedOutbox30d, tone: c.deliveryProblems.failedOutbox30d ? 'error' : undefined },
                  ]}
                />
                {problems === 0 && c.deliveryProblems.recent.length === 0 ? (
                  <EmptyNote text="Nothing failed to reach them." />
                ) : (
                  <ListPanel>
                    {c.deliveryProblems.recent.map((p, i) => (
                      <Line
                        key={`${p.kind}-${p.at}-${i}`}
                        title={PROBLEM_WORD[p.kind] ?? p.kind}
                        sub={`${p.type ?? 'notice'} · ${when(p.at)}${p.error ? ` · ${p.error}` : ''}${p.fallback ? ` · email ${p.fallback}` : ''}`}
                        last={i === c.deliveryProblems.recent.length - 1}
                      />
                    ))}
                  </ListPanel>
                )}
              </AdminSection>

              {c.support.cases.length > 0 || c.support.emailRequests > 0 ? (
                <AdminSection title="Support cases">
                  <ListPanel>
                    {c.support.cases.map((s, i) => (
                      <Line
                        key={s.id}
                        title={s.summary ?? s.kind ?? 'Support case'}
                        sub={`${s.status ?? 'open'} · ${when(s.createdAt)}`}
                        last={i === c.support.cases.length - 1 && c.support.emailRequests === 0}
                      />
                    ))}
                    {c.support.emailRequests > 0 ? (
                      <Line title={`${c.support.emailRequests} request${c.support.emailRequests === 1 ? '' : 's'} by email form`} last />
                    ) : null}
                  </ListPanel>
                </AdminSection>
              ) : null}
            </>
          );
        }}
      </WithSection>

      {/* PostHog Support conversations opened from the app or site. */}
      <AdminSupportTickets userId={userId} />
    </>
  );
}
