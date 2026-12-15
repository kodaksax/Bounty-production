// Messages (OPS-04, COM-02): who wrote, how often and when, and whether what
// we sent them arrived. Metadata only: admin_bounty_communications() never
// returns message text. Reading the thread waits on the break-glass decision
// (audit decision 8), so the button is shown, disabled, with the reason.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useAppTheme } from '../../../hooks/use-app-theme';
import { bountyCaseClient, type AdminBountyCommunications } from '../../../lib/admin/bountyCaseClient';
import {
  AdminBadge,
  AdminButton,
  AdminError,
  AdminLoading,
  AdminPanel,
  AdminRow,
  AdminSection,
  formatDateTime,
  formatRelative,
} from '../AdminUI';
import { CouldntCheck, EmptyNote } from './CaseParts';

const SIDE_LABEL = { poster: 'Poster', helper: 'Helper', other: 'Someone else (e.g. an offer)' } as const;

function statusTone(status: string): React.ComponentProps<typeof AdminBadge>['tone'] {
  if (status === 'sent' || status === 'delivered') return 'success';
  if (status === 'failed' || status === 'dead') return 'error';
  if (status === 'superseded') return 'neutral';
  return 'warning';
}

function deliveryLabel(status: string): string {
  switch (status) {
    case 'sent':
      return 'Sent';
    case 'failed':
      return 'Failed';
    case 'superseded':
      return 'Replaced by a newer notice';
    case 'pending':
      return 'Queued, not sent yet';
    default:
      return status.replace(/_/g, ' ');
  }
}

export function MessagesTab({ bountyId }: { bountyId: string }) {
  const { theme } = useAppTheme();
  const [data, setData] = useState<AdminBountyCommunications | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tip, setTip] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setError(null);
    try {
      const next = await bountyCaseClient.fetchCommunications(bountyId);
      if (mine === seq.current) setData(next);
    } catch (err) {
      if (mine === seq.current) setError(err instanceof Error ? err.message : 'The read failed');
    }
  }, [bountyId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (error && !data) {
    return (
      <AdminError
        title="Couldn't check messages"
        message="Message activity and notifications for this job could not be read."
        detail={error}
        onRetry={() => void load()}
      />
    );
  }
  if (!data) return <AdminLoading label="Checking messages…" />;

  const { chat, notifications, outbox, reminders, pushTokens, threadRead } = data;

  return (
    <View>
      <AdminSection title="Chat">
        {chat === 'unavailable' ? (
          <CouldntCheck source="chat activity" />
        ) : chat.conversations === 0 ? (
          <EmptyNote text="There is no chat for this job." />
        ) : (
          <AdminPanel>
            {(['poster', 'helper', 'other'] as const).map((side, i, all) => {
              const s = chat.bySide[side];
              if (!s && side === 'other') return null;
              return (
                <AdminRow
                  key={side}
                  label={SIDE_LABEL[side]}
                  icon={side === 'poster' ? 'person' : side === 'helper' ? 'handyman' : 'group'}
                  value={
                    !s || s.messages === 0
                      ? `Hasn't written${s?.automated ? ` · ${s.automated} automatic` : ''}`
                      : `${s.messages} message${s.messages === 1 ? '' : 's'} · last ${formatRelative(s.lastMessageAt)}${
                          s.automated ? ` · ${s.automated} automatic` : ''
                        }`
                  }
                  last={i === all.length - 1 || (side === 'helper' && !chat.bySide.other)}
                />
              );
            })}
          </AdminPanel>
        )}
        {/* Disabled until the break-glass decision. Hover (web) or tap shows why. */}
        <Pressable
          onHoverIn={() => setTip(true)}
          onHoverOut={() => setTip(false)}
          onPress={() => setTip((v) => !v)}
          accessibilityRole="button"
          accessibilityState={{ disabled: true }}
          accessibilityLabel="Read thread"
          accessibilityHint={threadRead.reason}
        >
          <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
            <AdminButton label="Read thread" icon="lock" variant="secondary" disabled onPress={() => undefined} />
          </View>
          {tip ? (
            <View
              style={{
                marginTop: 6,
                padding: theme.spacing.md,
                borderRadius: theme.radius.md,
                backgroundColor: theme.text,
              }}
            >
              <Text style={{ fontSize: 12, color: theme.background, lineHeight: 17 }}>{threadRead.reason}</Text>
            </View>
          ) : null}
        </Pressable>
        <Text style={{ fontSize: 12, color: theme.textSecondary, marginTop: theme.spacing.sm, lineHeight: 18 }}>
          {threadRead.reason} Counts and times only; no message text is loaded here.
        </Text>
      </AdminSection>

      <AdminSection title="Can we reach them by push?">
        {pushTokens === 'unavailable' ? (
          <CouldntCheck source="push tokens" />
        ) : (
          <AdminPanel>
            <AdminRow label="Poster" icon="notifications" value={pushLabel(pushTokens.poster)} />
            <AdminRow label="Helper" icon="notifications" value={pushLabel(pushTokens.helper)} last />
          </AdminPanel>
        )}
      </AdminSection>

      <AdminSection title={`Notices queued${outbox === 'unavailable' ? '' : ` · ${outbox.length}`}`}>
        {outbox === 'unavailable' ? (
          <CouldntCheck source="queued notices" />
        ) : outbox.length === 0 ? (
          <EmptyNote text="Nothing was queued for this job." />
        ) : (
          <AdminPanel style={{ paddingVertical: 0 }}>
            {outbox.map((o, i) => (
              <View
                key={o.id}
                style={{
                  paddingVertical: theme.spacing.md,
                  borderBottomWidth: i === outbox.length - 1 ? 0 : 1,
                  borderBottomColor: theme.border,
                  gap: 4,
                }}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Text style={{ flex: 1, fontSize: 14, fontWeight: '600', color: theme.text }}>
                    {(o.type ?? 'notice').replace(/_/g, ' ')} → {o.recipientRoles.join(', ') || 'nobody'}
                  </Text>
                  <AdminBadge label={deliveryLabel(o.status)} tone={statusTone(o.status)} />
                </View>
                <Text style={{ fontSize: 12, color: theme.textSecondary, lineHeight: 17 }}>
                  {formatDateTime(o.createdAt)}
                  {o.attempts ? ` · ${o.attempts} attempt${o.attempts === 1 ? '' : 's'}` : ''}
                  {o.push ? ` · push: ${Object.entries(o.push).map(([k, n]) => `${n} ${k}`).join(', ')}` : ''}
                  {o.emailFallback ? ' · email sent instead' : ''}
                  {o.lastError ? ` · error: ${o.lastError}` : ''}
                </Text>
              </View>
            ))}
          </AdminPanel>
        )}
      </AdminSection>

      <AdminSection title={`In-app notices${notifications === 'unavailable' ? '' : ` · ${notifications.length}`}`}>
        {notifications === 'unavailable' ? (
          <CouldntCheck source="in-app notices" />
        ) : notifications.length === 0 ? (
          <EmptyNote text="No in-app notice mentions this job." />
        ) : (
          <AdminPanel style={{ paddingVertical: 0 }}>
            {notifications.map((n, i) => (
              <AdminRow
                key={n.id}
                label={`${(n.type ?? 'notice').replace(/_/g, ' ')} → ${n.recipientRole.replace(/_/g, ' ')}`}
                value={`${formatRelative(n.createdAt)} · ${n.read ? 'read' : 'unread'}`}
                last={i === notifications.length - 1}
              />
            ))}
          </AdminPanel>
        )}
      </AdminSection>

      <AdminSection title="Reminders to the poster">
        {reminders === 'unavailable' ? (
          <CouldntCheck source="reminders" />
        ) : reminders.length === 0 ? (
          <EmptyNote text="No automatic reminder was sent for this job." />
        ) : (
          <AdminPanel style={{ paddingVertical: 0 }}>
            {reminders.map((r, i) => (
              <AdminRow
                key={`${r.stage}-${r.sentAt}`}
                label={`Reminder ${r.stage}${r.applicantCount != null ? ` · ${r.applicantCount} offers waiting` : ''}`}
                value={formatDateTime(r.sentAt)}
                last={i === reminders.length - 1}
              />
            ))}
          </AdminPanel>
        )}
      </AdminSection>
    </View>
  );
}

function pushLabel(n: number | null): string {
  if (n == null) return 'Nobody in this role';
  return n === 0 ? 'No push on any device' : `${n} device${n === 1 ? '' : 's'}`;
}
