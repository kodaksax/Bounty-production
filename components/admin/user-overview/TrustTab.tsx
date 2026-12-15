// User page › Trust: reports against and by them, warnings with whether each
// notice reached them, blocks both ways, admin actions on the account (with
// the notice outcome for suspend/ban/restore), and the disputes they are in.
import { useRouter } from 'expo-router';
import React, { useState } from 'react';
import { adminDataClient } from '../../../lib/admin/adminDataClient';
import { errorMessage, useAdminSheet } from '../ConfirmSheet';
import { AdminPillButton, ReasonForm } from '../ReasonForm';
import type { UserOverview } from '../../../lib/admin/userOverviewClient';
import { ROUTES } from '../../../lib/routes';
import { AdminLinkRow, AdminPanel, AdminSection, formatMoney } from '../AdminUI';
import { DeliveryLine, EmptyNote, Line, ListPanel, Stats, when, WithSection } from './parts';
import { Text, View } from 'react-native';
import { useAppTheme } from '../../../hooks/use-app-theme';

const VIOLATION_WORD: Record<string, string> = {
  spam: 'Spam',
  harassment: 'Harassment',
  inappropriate_content: 'Inappropriate content',
  fraud: 'Fraud / scam',
  guideline_violation: 'Guideline violation',
  other: 'Other',
};

const REPORT_ABOUT: Record<string, string> = {
  profile: 'their profile',
  job: 'one of their jobs',
  bounty: 'a job',
  message: 'a message',
};

const ACTION_WORD: Record<string, string> = {
  account_status_change: 'Account status changed',
  manual_balance_adjustment: 'Balance adjusted',
  admin_nudge_sent: 'Nudged',
  warning_revoked: 'Warning revoked',
  report_decision: 'Report decided',
  block_removed: 'Block removed',
  support_case_assigned: 'Support case taken',
  support_case_note: 'Support case note',
  support_case_replied: 'Support reply sent',
  support_case_resolved: 'Support case resolved',
  trust_review_updated: 'Review item updated',
  cancellation_approved: 'Cancellation approved',
  role_change: 'Admin role changed',
  correction_note: 'Correction note',
};

export function TrustTab({
  overview,
  userId,
  userName,
  onChanged,
}: {
  overview: UserOverview;
  userId: string;
  userName: string;
  /** Reload the page after a change made here (a revoked warning). */
  onChanged?: () => void;
}) {
  const router = useRouter();
  const { theme } = useAppTheme();
  const sheet = useAdminSheet();
  const [revoking, setRevoking] = useState<string | null>(null);

  // Warnings are append-only (SEC-07): revoke once, with a reason, logged.
  const revoke = async (warningId: string, reason: string) => {
    try {
      const r = await adminDataClient.revokeWarning(warningId, reason);
      setRevoking(null);
      sheet.notify({
        tone: r.alreadyRevoked ? 'info' : 'success',
        title: r.alreadyRevoked ? 'Already revoked' : 'Warning revoked',
        message: r.alreadyRevoked ? undefined : 'It stays on their record, marked revoked. They are not sent anything.',
      });
      onChanged?.();
    } catch (e) {
      sheet.notify({ tone: 'error', title: "Couldn't revoke the warning", message: errorMessage(e, 'Nothing was changed.') });
      throw e;
    }
  };
  const q = `userId=${userId}&userName=${encodeURIComponent(userName)}`;

  return (
    <>
      <WithSection section={overview.trust} source="reports, warnings and blocks">
        {(t) => (
          <>
            <Stats
              items={[
                { label: 'Reports about them', value: t.reportsAgainst.total, tone: t.reportsAgainst.open ? 'warning' : undefined },
                {
                  label: 'Warnings',
                  value: t.warnings.filter((w) => !w.revokedAt).length,
                  tone: t.warnings.some((w) => !w.revokedAt) ? 'warning' : undefined,
                },
                { label: 'Blocked by others', value: t.blocks.ofThem.length },
                { label: 'They blocked', value: t.blocks.byThem.length },
                { label: 'Admin actions', value: t.adminActions.total },
                { label: 'Reports they made', value: t.reportsFiled.total },
              ]}
            />

            <AdminSection title="Warnings">
              {t.warnings.length === 0 ? (
                <EmptyNote text="No warnings." />
              ) : (
                <ListPanel>
                  {t.warnings.map((w, i) => (
                    <View
                      key={w.id}
                      style={{
                        paddingVertical: 10,
                        borderBottomWidth: i === t.warnings.length - 1 ? 0 : 1,
                        borderBottomColor: theme.border,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 14,
                          color: w.revokedAt ? theme.textSecondary : theme.text,
                          textDecorationLine: w.revokedAt ? 'line-through' : 'none',
                        }}
                      >
                        {VIOLATION_WORD[w.violationType] ?? w.violationType}
                      </Text>
                      <Text style={{ fontSize: 12, color: theme.textSecondary, marginTop: 2 }}>
                        {when(w.createdAt)}
                        {w.adminName ? ` · by @${w.adminName}` : ''}
                      </Text>
                      <DeliveryLine delivery={w.delivery} />
                      {w.revokedAt ? (
                        <Text style={{ fontSize: 12, color: theme.textSecondary, marginTop: 2 }}>
                          Revoked {when(w.revokedAt)}
                          {w.revokedByName ? ` by @${w.revokedByName}` : ''}: “{w.revokeReason}”
                        </Text>
                      ) : revoking === w.id ? (
                        <ReasonForm
                          prompt="Why revoke this warning? It stays on their record, marked revoked."
                          placeholder="e.g. Sent to the wrong account"
                          submitLabel="Revoke warning"
                          busyLabel="Revoking…"
                          icon="undo"
                          tone="danger"
                          onSubmit={(reason) => revoke(w.id, reason)}
                          onCancel={() => setRevoking(null)}
                        />
                      ) : (
                        <View style={{ flexDirection: 'row', marginTop: 6 }}>
                          <AdminPillButton icon="undo" label="Revoke" onPress={() => setRevoking(w.id)} />
                        </View>
                      )}
                    </View>
                  ))}
                </ListPanel>
              )}
            </AdminSection>

            <AdminSection title="Reports about them">
              {t.reportsAgainst.recent.length === 0 ? (
                <EmptyNote text="Nobody has reported them, their jobs or their messages." />
              ) : (
                <ListPanel>
                  {t.reportsAgainst.recent.map((r, i) => (
                    <Line
                      key={r.id}
                      title={r.reason ?? 'No reason given'}
                      sub={`About ${REPORT_ABOUT[r.about] ?? r.about} · ${r.status ?? 'pending'} · ${when(r.createdAt)}${r.details ? ` · “${r.details}”` : ''}`}
                      onPress={() => router.push(ROUTES.ADMIN.TRUST_SAFETY_TAB('reports') as never)}
                      last={i === t.reportsAgainst.recent.length - 1}
                    />
                  ))}
                </ListPanel>
              )}
            </AdminSection>

            <AdminSection title="Blocks">
              {t.blocks.ofThem.length + t.blocks.byThem.length === 0 ? (
                <EmptyNote text="No blocks either way." />
              ) : (
                <ListPanel>
                  {t.blocks.ofThem.map((b) => (
                    <Line
                      key={`of-${b.userId}`}
                      icon="block"
                      title={`Blocked by @${b.username ?? b.userId.slice(0, 8)}`}
                      sub={when(b.createdAt)}
                      onPress={() => router.push(ROUTES.ADMIN.USER_DETAIL(b.userId) as never)}
                    />
                  ))}
                  {t.blocks.byThem.map((b, i) => (
                    <Line
                      key={`by-${b.userId}`}
                      icon="person-off"
                      title={`They blocked @${b.username ?? b.userId.slice(0, 8)}`}
                      sub={when(b.createdAt)}
                      onPress={() => router.push(ROUTES.ADMIN.USER_DETAIL(b.userId) as never)}
                      last={i === t.blocks.byThem.length - 1}
                    />
                  ))}
                </ListPanel>
              )}
            </AdminSection>

            <AdminSection title="Admin actions on this account">
              {t.adminActions.recent.length === 0 ? (
                <EmptyNote text="No admin has acted on this account." />
              ) : (
                <ListPanel>
                  {t.adminActions.recent.map((a, i) => (
                    <View
                      key={a.id}
                      style={{
                        paddingVertical: 10,
                        borderBottomWidth: i === t.adminActions.recent.length - 1 ? 0 : 1,
                        borderBottomColor: theme.border,
                      }}
                    >
                      <Text style={{ fontSize: 14, color: theme.text }}>
                        {a.actionType === 'account_status_change' && a.newStatus
                          ? `Account ${a.newStatus === 'active' ? 'restored' : a.newStatus}`
                          : ACTION_WORD[a.actionType] ?? a.actionType}
                        {a.amount != null ? ` · ${formatMoney(a.amount)}` : ''}
                        {a.result === 'failure' ? ' · failed' : ''}
                      </Text>
                      <Text style={{ fontSize: 12, color: theme.textSecondary, marginTop: 2 }}>
                        {when(a.createdAt)}
                        {a.adminName ? ` · by @${a.adminName}` : ''}
                        {a.reason ? ` · ${a.reason}` : ''}
                      </Text>
                      {a.delivery ? <DeliveryLine delivery={a.delivery} /> : null}
                    </View>
                  ))}
                </ListPanel>
              )}
            </AdminSection>

            {t.moderationOnTheirJobs > 0 ? (
              <EmptyNote text={`${t.moderationOnTheirJobs} of their jobs went through the moderation queue.`} />
            ) : null}
          </>
        )}
      </WithSection>

      <AdminSection title="Disputes">
        <WithSection section={overview.disputes} source="their disputes">
          {(d) => (
            <Stats
              items={[
                { label: 'Disputes they are in', value: d.total },
                { label: 'Still open', value: d.open, tone: d.open ? 'warning' : undefined },
              ]}
            />
          )}
        </WithSection>
        <AdminPanel style={{ paddingVertical: 0 }}>
          <AdminLinkRow
            icon="gavel"
            label="Their disputes"
            detail="Every dispute they are part of, open or closed"
            onPress={() => router.push(`${ROUTES.ADMIN.DISPUTES}?${q}` as never)}
          />
          <AdminLinkRow
            icon="history"
            label="Their activity log"
            detail="Every logged action by or about them"
            onPress={() => router.push(`${ROUTES.ADMIN.AUDIT_LOGS}?${q}` as never)}
            last
          />
        </AdminPanel>
      </AdminSection>
    </>
  );
}
