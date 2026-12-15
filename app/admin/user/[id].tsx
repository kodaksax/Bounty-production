// app/admin/user/[id].tsx — one person's whole history (UX-08).
//
// Everything comes from one admin-gated read, admin_user_overview()
// (20261211140000), so a person who only made offers no longer reads
// 0 / 0 / 0. Five tabs:
//   As poster   jobs, offers received (oldest waiting), funding, held money
//   As helper   offers, hires, work sent in, ratings, earnings by release,
//               withdrawals, payout readiness read live from Stripe
//   Trust       reports, warnings (with whether each notice arrived), blocks
//               both ways, admin actions, disputes; Disputes and Activity
//               links open filtered to this person
//   Comms       chats and notifications (no message text), delivery
//               problems, support
//   Money       read-only; the adjustment shortcut only pre-fills the
//               existing Payout recovery form
// Actions: Warn, Suspend, Ban, Restore (each with a reason, each tells the
// person) and Nudge about one of their open jobs.
//
// A section that couldn't be read says "Couldn't check …", never 0.
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { AdminHeader } from '../../../components/admin/AdminHeader';
import { AdminStatusBadge } from '../../../components/admin/AdminStatusBadge';
import {
  AdminBadge,
  AdminButton,
  AdminError,
  AdminFilterChips,
  AdminLoading,
  AdminScreen,
  formatRelative,
  shortId,
} from '../../../components/admin/AdminUI';
import { errorMessage, useAdminSheet, type SheetTargetRow } from '../../../components/admin/ConfirmSheet';
import { useNudgeFlow } from '../../../components/admin/Nudge';
import { CommsTab } from '../../../components/admin/user-overview/CommsTab';
import { HelperTab } from '../../../components/admin/user-overview/HelperTab';
import { MoneyTab } from '../../../components/admin/user-overview/MoneyTab';
import { CaseNote, CouldntCheck } from '../../../components/admin/user-overview/parts';
import { PosterTab } from '../../../components/admin/user-overview/PosterTab';
import { TrustTab } from '../../../components/admin/user-overview/TrustTab';
import { useAppTheme } from '../../../hooks/use-app-theme';
import type { ViolationType } from '../../../lib/admin/adminDataClient';
import { adminDataClient } from '../../../lib/admin/adminDataClient';
import {
  defaultTab,
  ID_STATE_LABEL,
  USER_TABS,
  userOverviewClient,
  type UserTab,
  type OverviewResult,
  type Person,
  type UserOverview,
} from '../../../lib/admin/userOverviewClient';
import { ROUTES } from '../../../lib/routes';

const VIOLATION_OPTIONS: { label: string; value: ViolationType }[] = [
  { label: 'Spam', value: 'spam' },
  { label: 'Harassment', value: 'harassment' },
  { label: 'Inappropriate content', value: 'inappropriate_content' },
  { label: 'Fraud / scam', value: 'fraud' },
  { label: 'Guideline violation', value: 'guideline_violation' },
  { label: 'Other', value: 'other' },
];

// Every account_status change requires a reason, written to admin_action_log
// (20260726000000_enforce_account_status.sql). It is never shown to the person.
const STATUS_CHANGE_REASONS = ['Spam', 'Harassment', 'Fraud / scam', 'Inappropriate content', 'Guideline violation', 'Other'];

const TAB_LABEL: Record<UserTab, string> = {
  poster: 'As poster',
  helper: 'As helper',
  trust: 'Trust',
  comms: 'Comms',
  money: 'Money',
};

function asTab(raw: unknown): UserTab | null {
  return USER_TABS.includes(raw as UserTab) ? (raw as UserTab) : null;
}

const RISK_TONE: Record<string, 'success' | 'warning' | 'error' | 'neutral'> = {
  normal: 'success',
  low: 'success',
  elevated: 'warning',
  medium: 'warning',
  highest: 'error',
  high: 'error',
};

export default function AdminUserDetailScreen() {
  const router = useRouter();
  const { theme } = useAppTheme();
  const sheet = useAdminSheet();
  const nudge = useNudgeFlow();
  const { id, tab: tabParam } = useLocalSearchParams<{ id: string; tab?: string }>();

  const [result, setResult] = useState<OverviewResult | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [tab, setTabState] = useState<UserTab | null>(asTab(tabParam));

  const load = useCallback(async () => {
    if (!id) {
      setError('No user id was provided.');
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    setError(null);
    try {
      setResult(await userOverviewClient.fetchOverview(id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load user');
    } finally {
      setIsLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const overview: UserOverview | null = result && result.found ? result : null;
  const person: Person | null = overview?.person.ok ? overview.person.data : null;
  const activeTab: UserTab = tab ?? defaultTab(person);

  const setTab = useCallback(
    (next: UserTab) => {
      setTabState(next);
      // Keeps the tab in the URL, so a link or a reload lands on it.
      (router as unknown as { setParams?: (p: Record<string, string>) => void }).setParams?.({ tab: next });
    },
    [router]
  );

  /** Who a trust action is about, and the state it ends in. */
  const accountTarget = useCallback(
    (becomes?: { label: string; danger?: boolean }): SheetTargetRow[] => {
      if (!person) return [];
      const rows: SheetTargetRow[] = [
        { label: 'Account', value: `@${person.username}` },
        { label: 'Id', value: person.id, mono: true },
        { label: 'Now', value: person.accountStatus },
      ];
      if (becomes) rows.push({ label: 'Becomes', value: becomes.label, tone: becomes.danger ? 'danger' : 'success' });
      return rows;
    },
    [person]
  );

  const handleWarn = useCallback(async () => {
    if (!person) return;
    const choice = await sheet.choose<ViolationType>({
      title: `Warn @${person.username}?`,
      body: 'Choose the reason. They get a message telling them why, and it goes on their record.',
      target: accountTarget(),
      options: VIOLATION_OPTIONS.map(({ label, value }) => ({ label, value })),
    });
    if (choice == null) return;
    const label = VIOLATION_OPTIONS.find((o) => o.value === choice)?.label ?? choice;
    setPendingAction('warn');
    try {
      const res = await adminDataClient.sendWarning({
        userId: person.id,
        violationType: choice,
        message: `Your account has received a warning for: ${label}. Please review our community guidelines to avoid further action.`,
      });
      // "Sent" only when the record AND the notice both landed (COM-01).
      sheet.notify(
        res.notified
          ? { tone: 'success', title: 'Warning sent', message: `@${person.username} was sent a warning and it was recorded.` }
          : {
              tone: 'warning',
              title: 'Warning recorded, not sent',
              message: `The warning is on @${person.username}'s record, but they were not notified${res.notifyError ? ` (${res.notifyError})` : ''}. Do not send it again: that would record a second warning.`,
            }
      );
      void load();
    } catch (err) {
      sheet.notify({ tone: 'error', title: 'Warning not sent', message: errorMessage(err, 'The warning could not be recorded.') });
    } finally {
      setPendingAction(null);
    }
  }, [person, sheet, accountTarget, load]);

  const changeStatus = useCallback(
    async (status: 'active' | 'suspended' | 'banned') => {
      if (!person) return;
      const verb = status === 'active' ? 'Restore' : status === 'banned' ? 'Ban' : 'Suspend';
      const done = status === 'active' ? 'restored' : status === 'banned' ? 'banned' : 'suspended';
      const restricting = status !== 'active';
      const becomes = { label: done[0].toUpperCase() + done.slice(1), danger: restricting };
      const reason = await sheet.choose<string>({
        title: `${verb} @${person.username}?`,
        body: 'Choose the reason. It goes in the admin log; the person is told their account changed, not your reason.',
        target: accountTarget(becomes),
        options: STATUS_CHANGE_REASONS.map((r) => ({ label: r, value: r })),
      });
      if (reason == null) return;
      const ok = await sheet.confirm({
        title: `${verb} this account?`,
        body:
          status === 'suspended'
            ? "They can't sign in or use Bounty. Suspensions don't expire: the account stays suspended until an admin restores it. They get a notice."
            : status === 'banned'
              ? "They can't sign in or use Bounty. A ban doesn't expire either; only an admin can restore it. They get a notice."
              : 'They get full access back and a notice saying so.',
        target: [...accountTarget(becomes), { label: 'Reason', value: reason }],
        confirmLabel: verb,
        destructive: restricting,
        typedPhrase: status === 'banned' ? 'BAN' : undefined,
      });
      if (!ok) return;
      setPendingAction(status);
      try {
        const res = await adminDataClient.updateUserStatus(person.id, status, reason);
        // Never say they were told unless the notice was written (COM-01).
        sheet.notify({
          tone: res.notified ? 'success' : 'warning',
          title: `Account ${done}`,
          message: res.notified
            ? `@${person.username} has been ${done} and was sent a notice.`
            : `@${person.username} has been ${done}, but they could not be notified${res.notifyError ? ` (${res.notifyError})` : ''}.`,
        });
        void load();
      } catch (err) {
        sheet.notify({ tone: 'error', title: "Couldn't change the account status", message: errorMessage(err, 'The account status could not be changed.') });
      } finally {
        setPendingAction(null);
      }
    },
    [person, sheet, accountTarget, load]
  );

  const handleNudge = useCallback(async () => {
    if (!person || !overview) return;
    if (!overview.nudgeableJobs.ok) {
      sheet.notify({ tone: 'error', title: "Couldn't check their jobs", message: overview.nudgeableJobs.error });
      return;
    }
    const jobs = overview.nudgeableJobs.data;
    if (jobs.length === 0) {
      sheet.notify({
        tone: 'info',
        title: 'Nothing to nudge them about',
        message: 'Nudges are about one job, and they have no job that is open or in progress.',
      });
      return;
    }
    let job = jobs[0];
    if (jobs.length > 1) {
      const picked = await sheet.choose<string>({
        title: `Nudge @${person.username} about which job?`,
        body: 'Only their open and in-progress jobs are listed.',
        options: jobs.map((j) => ({
          value: `${j.bountyId}:${j.role}`,
          label: j.title,
          description: `As ${j.role} · ${j.status.replace(/_/g, ' ')}`,
        })),
      });
      if (picked == null) return;
      job = jobs.find((j) => `${j.bountyId}:${j.role}` === picked) ?? jobs[0];
    }
    await nudge({ bountyId: job.bountyId, userId: person.id, role: job.role, note: 'Sent from the user page' });
  }, [person, overview, sheet, nudge]);

  const header = useMemo(() => <AdminHeader title="Person" subtitle={person?.username} showBack backFallback={ROUTES.ADMIN.USERS} />, [person?.username]);

  if (isLoading && !result) {
    return (
      <AdminScreen>
        {header}
        <AdminLoading label="Loading their history…" />
      </AdminScreen>
    );
  }

  if (error || !result || !result.found) {
    return (
      <AdminScreen>
        {header}
        <AdminError
          title={error ? "Couldn't load this person" : 'Person not found'}
          message={
            error
              ? 'Their history could not be read. It is served by admin_user_overview, which needs an admin session.'
              : result && !result.found && result.authAccount
                ? `Account ${shortId(id)} can sign in but has no profile.`
                : `No account exists with id ${shortId(id)}.`
          }
          detail={error}
          onRetry={error ? load : undefined}
        />
      </AdminScreen>
    );
  }

  const ov = result;
  const busy = pendingAction != null;
  const risk = ov.risk.ok ? ov.risk.data : null;

  return (
    <AdminScreen>
      {header}
      <ScrollView contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: 48 }}>
        {!person ? (
          <CouldntCheck source="this person's account details" />
        ) : (
          <>
            <View style={[styles.badgeRow, { marginBottom: theme.spacing.md }]}>
              <AdminStatusBadge status={person.accountStatus as 'active' | 'suspended' | 'banned'} type="user" />
              {person.personClass === 'internal' ? <AdminBadge label="Internal" tone="info" icon="science" /> : null}
              {person.personClass === 'deleted' ? <AdminBadge label="Deleted account" tone="error" icon="delete" /> : null}
              {person.roles.admin ? <AdminBadge label="Admin" tone="brand" icon="admin-panel-settings" /> : null}
              <AdminBadge
                label={ID_STATE_LABEL[person.idCheck.idState]}
                tone={person.idCheck.idState === 'verified' ? 'success' : person.idCheck.idState === 'rejected' ? 'error' : 'warning'}
                icon="badge"
              />
              {risk ? (
                risk.radar.ok ? (
                  risk.radar.charges > 0 || risk.radar.blocked > 0 ? (
                    <AdminBadge
                      label={`Radar: ${risk.radar.worstLevel}${risk.radar.blocked ? ` · ${risk.radar.blocked} blocked` : ''}`}
                      tone={RISK_TONE[risk.radar.worstLevel] ?? 'neutral'}
                      icon="shield"
                    />
                  ) : null
                ) : (
                  <AdminBadge label="Couldn't check Radar" tone="warning" icon="shield" />
                )
              ) : (
                <AdminBadge label="Couldn't check risk" tone="warning" icon="shield" />
              )}
            </View>

            <Text style={{ fontSize: 24, fontWeight: '700', color: theme.text }}>@{person.username}</Text>
            {person.displayName && person.displayName !== person.username ? (
              <Text style={{ fontSize: 15, color: theme.textSecondary, marginTop: 2 }}>{person.displayName}</Text>
            ) : null}
            <Text style={{ fontSize: 13, color: theme.textSecondary, marginTop: 4, lineHeight: 19 }}>
              {[
                person.email,
                person.roles.poster && person.roles.helper ? 'Poster and helper' : person.roles.poster ? 'Poster' : person.roles.helper ? 'Helper' : 'Hasn’t posted or made an offer',
                `Last active ${person.lastSessionAt ? formatRelative(person.lastSessionAt) : 'never'}`,
                `joined ${person.createdAt ? formatRelative(person.createdAt) : '—'}`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
            <Text style={{ fontSize: 12, color: theme.textSecondary, marginTop: 2 }}>
              {`Badge: ${person.idCheck.verification} · phone ${person.idCheck.phoneVerified ? 'verified' : 'not verified'} · email ${person.idCheck.emailConfirmed ? 'confirmed' : 'not confirmed'}${risk?.riskLevel ? ` · risk ${risk.riskLevel}${risk.riskScore != null ? ` (${risk.riskScore})` : ''}` : ''}`}
            </Text>

            {person.restriction.restricted || person.restriction.reason ? (
              <View style={{ marginTop: theme.spacing.md }}>
                <CaseNote tone="warning" icon="gpp-maybe">
                  {`Restricted${person.restriction.reason ? `: ${person.restriction.reason}` : ''}`}
                </CaseNote>
              </View>
            ) : null}
            {person.accountStatus !== 'active' ? (
              <View style={{ marginTop: person.restriction.restricted ? 0 : theme.spacing.md }}>
                <CaseNote tone="error" icon="block">
                  {`${person.accountStatus === 'banned' ? 'Banned' : 'Suspended'}. This doesn't expire: they stay locked out until an admin restores the account.`}
                </CaseNote>
              </View>
            ) : null}

            <View style={[styles.actions, { marginTop: theme.spacing.md }]}>
              <AdminButton label="Warn" icon="warning" variant="secondary" loading={pendingAction === 'warn'} disabled={busy} onPress={handleWarn} style={styles.actionButton} />
              <AdminButton label="Nudge" icon="notifications-active" variant="secondary" disabled={busy} onPress={handleNudge} style={styles.actionButton} />
              {person.accountStatus === 'active' ? (
                <AdminButton label="Suspend" icon="pause-circle-filled" variant="warning" loading={pendingAction === 'suspended'} disabled={busy} onPress={() => changeStatus('suspended')} style={styles.actionButton} />
              ) : null}
              {person.accountStatus !== 'banned' ? (
                <AdminButton label="Ban" icon="block" variant="danger" loading={pendingAction === 'banned'} disabled={busy} onPress={() => changeStatus('banned')} style={styles.actionButton} />
              ) : null}
              {person.accountStatus !== 'active' ? (
                <AdminButton label="Restore" icon="restore" variant="primary" loading={pendingAction === 'active'} disabled={busy} onPress={() => changeStatus('active')} style={styles.actionButton} />
              ) : null}
            </View>
          </>
        )}

        <View style={{ marginTop: theme.spacing.lg, marginHorizontal: -theme.spacing.lg }}>
          <AdminFilterChips options={USER_TABS} value={activeTab} onChange={setTab} labelFor={(t) => TAB_LABEL[t]} />
        </View>

        <View style={{ marginTop: theme.spacing.md }}>
          {activeTab === 'poster' ? <PosterTab overview={ov} userId={ov.person.ok ? ov.person.data.id : String(id)} /> : null}
          {activeTab === 'helper' ? <HelperTab overview={ov} userId={String(id)} /> : null}
          {activeTab === 'trust' ? <TrustTab overview={ov} userId={String(id)} userName={person?.username ?? ''} onChanged={load} /> : null}
          {activeTab === 'comms' ? <CommsTab overview={ov} userId={String(id)} /> : null}
          {activeTab === 'money' ? <MoneyTab overview={ov} userId={String(id)} /> : null}
        </View>
      </ScrollView>
    </AdminScreen>
  );
}

const styles = StyleSheet.create({
  badgeRow: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  actionButton: { flexGrow: 1, flexBasis: '30%' },
});
