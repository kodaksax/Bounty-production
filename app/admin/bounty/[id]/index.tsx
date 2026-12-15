// app/admin/bounty/[id]/index.tsx - the admin bounty case file
//
// One page that answers "why isn't this moving, and what do I do?" (Admin
// Operations Audit OPS-09). The header says where the job is in the app's own
// stage words (admin_bounty_case computes it on the server in jobStage()'s
// order), who it is waiting on and since when, the money state and how it is
// paid. Six tabs hold the rest:
//
//   Overview  the record, the people, data-integrity notes, review items,
//             the open dispute, and the status / removal actions
//   Offers    who offered, ID check, distance, never-opened, expiry, outcome
//   Work      what the helper sent (parsed proof) and requests to cancel
//   Messages  counts and times per side, notification delivery. No text.
//   Money     read-only: held, fee, released, refunded, card payments
//   Timeline  the event ledger, with who really changed the status (OPS-07)
//
// The header also holds Nudge poster / Nudge helper: a templated reminder,
// previewed in the confirm sheet and logged (OPS-03).
//
// The old /requests, /completions and /timeline screens redirect here.
// A hard-deleted job opens read-only from its event history.
//
// Earlier fixes kept here: navigable people, accepted_by (not hunter_id), a
// transition for every status, the escrow lock, and the sheet confirms.
import { MaterialIcons } from '@expo/vector-icons';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { AdminAttachmentGallery } from '../../../../components/admin/AdminAttachmentGallery';
import { AdminHeader } from '../../../../components/admin/AdminHeader';
import { errorMessage, useAdminSheet, type SheetTargetRow } from '../../../../components/admin/ConfirmSheet';
import { AdminStatusBadge } from '../../../../components/admin/AdminStatusBadge';
import {
  AdminBadge,
  AdminButton,
  AdminError,
  AdminFilterChips,
  AdminLinkRow,
  AdminLoading,
  AdminPanel,
  AdminRow,
  AdminScreen,
  AdminSection,
  formatDateTime,
  formatMoney,
  shortId,
} from '../../../../components/admin/AdminUI';
import { CaseHeader } from '../../../../components/admin/bounty-case/CaseHeader';
import { CaseNudgeBar } from '../../../../components/admin/bounty-case/CaseNudgeBar';
import { CaseNote, IdCheckBadge, formatAge, hoursUntil } from '../../../../components/admin/bounty-case/CaseParts';
import { DeletedBountyView } from '../../../../components/admin/bounty-case/DeletedBountyView';
import { MessagesTab } from '../../../../components/admin/bounty-case/MessagesTab';
import { MoneyTab } from '../../../../components/admin/bounty-case/MoneyTab';
import { OffersTab } from '../../../../components/admin/bounty-case/OffersTab';
import { TimelineTab } from '../../../../components/admin/bounty-case/TimelineTab';
import { WorkTab } from '../../../../components/admin/bounty-case/WorkTab';
import { useAppTheme } from '../../../../hooks/use-app-theme';
import type { ViolationType } from '../../../../lib/admin/adminDataClient';
import { AdminModerationError, adminDataClient } from '../../../../lib/admin/adminDataClient';
import {
  bountyCaseClient,
  type AdminBountyCase,
  type AdminDeletedBountyCase,
} from '../../../../lib/admin/bountyCaseClient';
import { commandCenterClient, escrowHoldReasonLabel } from '../../../../lib/admin/commandCenterClient';
import { ROUTES } from '../../../../lib/routes';
import type {
  AdminBounty,
  AdminBountyFinancialSummary,
  AdminBountyStatus,
  AdminCommandBountyDetail,
} from '../../../../lib/types-admin';

export const CASE_TABS = ['overview', 'offers', 'work', 'messages', 'money', 'timeline'] as const;
export type CaseTab = (typeof CASE_TABS)[number];

const TAB_LABELS: Record<CaseTab, string> = {
  overview: 'Overview',
  offers: 'Offers',
  work: 'Work',
  messages: 'Messages',
  money: 'Money',
  timeline: 'Timeline',
};

function asTab(raw: unknown): CaseTab {
  return CASE_TABS.includes(raw as CaseTab) ? (raw as CaseTab) : 'overview';
}

type CaseLoad =
  | { state: 'loading' }
  | { state: 'failed' }
  | { state: 'none' }
  | { state: 'ok'; data: AdminBountyCase | AdminDeletedBountyCase };

type IconName = keyof typeof MaterialIcons.glyphMap;

interface Transition {
  status: AdminBountyStatus;
  label: string;
  icon: IconName;
  /** Transitions that move money or end the engagement warrant a stronger confirm. */
  destructive?: boolean;
  /**
   * This transition settles escrow as part of the move, so it goes through
   * adminDataClient.approveBountyCancellation() instead of the lifecycle-only
   * updateBountyStatus(). The one exception to the "no money here" rule below,
   * and the copy in confirmStatusChange has to match.
   */
  settlesEscrow?: boolean;
}

/**
 * Complete transition map — every value of bounty_status_enum has an entry.
 *
 * These are deliberately limited to lifecycle/moderation moves that do not
 * themselves settle money. Escrow release, refunds and dispute outcomes stay
 * on their own dedicated screens (Transactions, Withdrawal Recovery, Disputes)
 * where the money-moving flow and its audit trail already live; flipping a
 * bounty row to `completed` here does not release escrow and must not be
 * mistaken for doing so.
 *
 * `settlesEscrow` marks the single deliberate exception: approving a
 * cancellation. That one CANNOT be lifecycle-only -- the poster is debited
 * into escrow when they accept a hunter, so a "cancelled" bounty whose escrow
 * was never returned is stranded money, not a clean lifecycle state. It is
 * routed through a transactional RPC that refunds and cancels together.
 */
const STATUS_TRANSITIONS: Record<AdminBountyStatus, Transition[]> = {
  open: [
    { status: 'in_progress', label: 'Mark in progress', icon: 'play-arrow' },
    { status: 'archived', label: 'Archive', icon: 'archive' },
    { status: 'cancelled', label: 'Cancel', icon: 'cancel', destructive: true },
  ],
  in_progress: [
    { status: 'completed', label: 'Mark completed', icon: 'check', destructive: true },
    { status: 'open', label: 'Reopen', icon: 'refresh' },
    { status: 'cancelled', label: 'Cancel', icon: 'cancel', destructive: true },
    { status: 'archived', label: 'Archive', icon: 'archive' },
  ],
  completed: [{ status: 'archived', label: 'Archive', icon: 'archive' }],
  archived: [{ status: 'open', label: 'Reopen', icon: 'refresh' }],
  cancelled: [
    { status: 'open', label: 'Reopen', icon: 'refresh' },
    { status: 'archived', label: 'Archive', icon: 'archive' },
  ],
  cancellation_requested: [
    { status: 'cancelled', label: 'Approve cancellation', icon: 'check', destructive: true, settlesEscrow: true },
    { status: 'in_progress', label: 'Decline, resume work', icon: 'undo' },
  ],
  deleted: [{ status: 'archived', label: 'Restore as archived', icon: 'restore_from_trash' as IconName }],
};

/** The target statuses admin_set_bounty_status() refuses while money is held. */
const ESCROW_GUARDED_STATUSES: ReadonlySet<AdminBountyStatus> = new Set<AdminBountyStatus>([
  'completed',
  'cancelled',
  'archived',
  'deleted',
  'open',
]);

const VIOLATION_OPTIONS: { label: string; value: ViolationType }[] = [
  { label: 'Spam', value: 'spam' },
  { label: 'Harassment', value: 'harassment' },
  { label: 'Inappropriate Content', value: 'inappropriate_content' },
  { label: 'Fraud / Scam', value: 'fraud' },
  { label: 'Guideline Violation', value: 'guideline_violation' },
  { label: 'Other', value: 'other' },
];

export default function AdminBountyDetailScreen() {
  const router = useRouter();
  const { theme } = useAppTheme();
  const { id, tab: tabParam } = useLocalSearchParams<{ id: string; tab?: string }>();
  const [tab, setTabState] = useState<CaseTab>(asTab(tabParam));

  const [bounty, setBounty] = useState<AdminBounty | null>(null);
  // Financial status is deliberately a separate fetch from the bounty record:
  // `bounties.status` is the MARKETPLACE status and says nothing about whether
  // money moved. Best-effort, so a missing ledger never blanks the screen.
  const [financial, setFinancial] = useState<AdminBountyFinancialSummary | null>(null);
  // admin_bounty_detail() also names both people and says whether their
  // accounts are restricted. 'failed' is kept apart from "not loaded yet".
  const [parties, setParties] = useState<
    Pick<AdminCommandBountyDetail, 'poster' | 'hunter'> | 'failed' | null
  >(null);
  // Reports, warnings and suspicious flags on this job (from the same read).
  const [moderation, setModeration] = useState<AdminCommandBountyDetail['moderation'] | null>(null);
  // admin_bounty_case(): stage, offers, work, money, and deleted-job rebuild.
  const [caseLoad, setCaseLoad] = useState<CaseLoad>({ state: 'loading' });
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const sheet = useAdminSheet();

  // Only the newest load may write state, so a slow response from an earlier
  // focus cannot put a settled hold back on screen.
  const loadSeq = useRef(0);
  const loadedIdRef = useRef<string | null>(null);

  const setTab = useCallback(
    (next: CaseTab) => {
      setTabState(next);
      // Keeps the tab in the URL, so a link or a reload lands on it.
      (router as unknown as { setParams?: (p: Record<string, string>) => void }).setParams?.({ tab: next });
    },
    [router]
  );

  const loadCase = useCallback(
    (isCurrent: () => boolean, silent: boolean) => {
      if (!id) return;
      bountyCaseClient
        .fetchCase(id)
        .then((data) => {
          if (isCurrent()) setCaseLoad(data ? { state: 'ok', data } : { state: 'none' });
        })
        .catch(() => {
          // A failed refresh keeps what is on screen.
          if (isCurrent() && !silent) setCaseLoad({ state: 'failed' });
        });
    },
    [id]
  );

  const loadBounty = useCallback(
    async ({ silent = false }: { silent?: boolean } = {}) => {
      if (!id) {
        setError('No bounty id was provided.');
        setIsLoading(false);
        return;
      }
      const seq = ++loadSeq.current;
      const isCurrent = () => seq === loadSeq.current;
      if (!silent) {
        setIsLoading(true);
        setError(null);
      }
      loadCase(isCurrent, silent);
      try {
        const data = await adminDataClient.fetchAdminBountyById(id);
        if (!isCurrent()) return;
        setBounty(data);
        loadedIdRef.current = data ? id : null;
        if (data) {
          // A silent refresh that fails keeps what is on screen: dropping
          // `financial` would unlock actions on a guess, and the server
          // refuses them anyway while money is held.
          commandCenterClient
            .fetchBountyDetail(id)
            .then((detail) => {
              if (!isCurrent()) return;
              setFinancial(detail?.financial ?? null);
              setParties({ poster: detail?.poster, hunter: detail?.hunter });
              setModeration(detail?.moderation ?? null);
            })
            .catch(() => {
              if (!isCurrent() || silent) return;
              setFinancial(null);
              setParties('failed');
            });
        }
      } catch (err) {
        if (isCurrent() && !silent) {
          setError(err instanceof Error ? err.message : 'Failed to load bounty');
        }
      } finally {
        if (isCurrent()) setIsLoading(false);
      }
    },
    [id, loadCase]
  );

  // Runs on mount and on every return to this screen. It stays mounted in the
  // admin Stack while an admin settles escrow on Disputes or Transactions, so
  // without this the cached escrowHoldReason keeps guarded actions disabled
  // after the server would allow them. Once a record is showing the reload is
  // silent, which keeps the screen and its scroll position in place.
  useFocusEffect(
    useCallback(() => {
      void loadBounty({ silent: loadedIdRef.current === id });
    }, [loadBounty, id])
  );

  const applyStatus = useCallback(
    async (next: AdminBountyStatus, settlesEscrow = false) => {
      if (!bounty || pendingAction != null) return;
      setPendingAction(next);
      try {
        if (settlesEscrow) {
          // Refund + resolve + cancel, in one server-side transaction.
          const result = await adminDataClient.approveBountyCancellation(
            bounty.id,
            'Cancellation approved by support.'
          );
          // The RPC is the authority on the new state; re-read rather than
          // patching a status in locally, so the financial summary below
          // reflects the refund too.
          await loadBounty();
          sheet.notify(
            result.refundApplied && result.refundAmount != null
              ? {
                  tone: 'success',
                  title: 'Cancellation approved',
                  message: `The job is cancelled and $${result.refundAmount.toFixed(2)} was refunded to the poster's wallet.`,
                }
              : {
                  tone: 'warning',
                  title: 'Cancellation approved, nothing refunded',
                  message: 'The job is cancelled. There was no escrow left to refund. Check Transactions if you expected one.',
                }
          );
          return;
        }
        const label =
          STATUS_TRANSITIONS[bounty.status]?.find((t) => t.status === next)?.label ?? next;
        const updated = await adminDataClient.updateBountyStatus(
          bounty.id,
          next,
          `Admin console: ${label} (${bounty.status} -> ${next})`
        );
        setBounty(updated);
        // The stage, offers and timeline follow the new status.
        void loadBounty({ silent: true });
        sheet.notify({
          tone: 'success',
          title: 'Status updated',
          message: `This job is now "${next.replace(/_/g, ' ')}".`,
        });
      } catch (err) {
        // No optimistic write happened, so there is nothing to roll back —
        // the record on screen is still the server's last known state.
        const gone = err instanceof AdminModerationError && err.code === 'BOUNTY_NOT_FOUND';
        sheet.notify({
          tone: 'error',
          title: 'Update failed',
          message: errorMessage(err, 'The status could not be changed.'),
          keepOnNavigate: gone,
        });
        if (gone) {
          router.back();
        }
      } finally {
        setPendingAction(null);
      }
    },
    [bounty, pendingAction, router, loadBounty, sheet]
  );

  /** Who and what a bounty action is about: the job, its poster, its money. */
  const bountyTarget = useCallback(
    (becomes?: { label: string; danger?: boolean }): SheetTargetRow[] => {
      if (!bounty) return [];
      const rows: SheetTargetRow[] = [
        { label: 'Job', value: bounty.title },
        { label: 'Poster', value: bounty.posterUsername ? `@${bounty.posterUsername}` : 'Account deleted' },
        { label: 'Amount', value: bounty.isForHonor ? 'For honor' : formatMoney(bounty.amount) },
        { label: 'Now', value: bounty.status.replace(/_/g, ' ') },
      ];
      if (becomes) {
        rows.push({ label: 'Becomes', value: becomes.label, tone: becomes.danger ? 'danger' : 'default' });
      }
      return rows;
    },
    [bounty]
  );

  const confirmStatusChange = useCallback(
    async (transition: Transition) => {
      if (!bounty) return;
      const nextLabel = transition.status.replace(/_/g, ' ');
      const target = bountyTarget({ label: nextLabel, danger: transition.destructive });
      if (transition.settlesEscrow) {
        // Held money, named. A failed read says so instead of showing $0.
        const held = financial
          ? formatMoney(
              Math.max(
                0,
                Number(financial.escrowAmount ?? 0) -
                  Number(financial.releaseAmount ?? 0) -
                  Number(financial.refundAmount ?? 0)
              )
            )
          : "Couldn't check escrow";
        target.push({ label: 'Refund to poster', value: held, tone: 'warning' });
      }
      const ok = await sheet.confirm({
        title: transition.destructive ? `${transition.label}?` : 'Change status?',
        body: transition.settlesEscrow
          ? "This cancels the job AND refunds the escrow to the poster's wallet. This moves real money and cannot be undone here."
          : transition.destructive
            ? `This changes the job's state to "${nextLabel}". It does not move any money, so it is refused while the job still holds escrow: settle that first through the cancellation approval or the dispute.`
            : `Change this job's status to "${nextLabel}"?`,
        target,
        confirmLabel: transition.label,
        destructive: transition.destructive,
        typedPhrase: transition.settlesEscrow ? 'REFUND' : undefined,
      });
      if (ok) void applyStatus(transition.status, transition.settlesEscrow);
    },
    [bounty, applyStatus, sheet, bountyTarget, financial]
  );

  const executeRemove = useCallback(
    async (violationType: ViolationType, violationLabel: string, warnPoster: boolean) => {
      // `busy` (driven by pendingAction) already disables the trigger button
      // while a removal is in flight; this guard also blocks a stray
      // re-entrant call from firing a second mutation for the same click.
      if (!bounty || pendingAction != null) return;
      setPendingAction('remove');
      try {
        const result = await adminDataClient.removeBountyForViolation(
          bounty.id,
          `Community guideline violation: ${violationLabel}`
        );
        setBounty((prev) => (prev ? { ...prev, status: result.bountyStatus } : prev));

        let warnFailed: string | null = null;
        if (warnPoster) {
          try {
            const warned = await adminDataClient.sendWarning({
              userId: bounty.user_id,
              bountyId: bounty.id,
              violationType,
              message: `Your bounty "${sanitizeMessageText(bounty.title)}" was removed for violating our community guidelines (${violationType.replace(/_/g, ' ')}). Please review our guidelines before posting again.`,
            });
            if (!warned.notified) {
              warnFailed = 'The warning is on their record, but the poster was not notified.';
            }
          } catch (warnErr) {
            // The removal already succeeded — report the partial outcome
            // rather than a blanket failure, so the operator knows the bounty
            // is gone but the poster was not told.
            warnFailed =
              warnErr instanceof Error ? warnErr.message : 'The warning could not be delivered.';
          }
        }

        const alreadyRemoved = result.status === 'already_removed';
        // Reported on the screen the operator goes back to.
        sheet.notify({
          tone: warnFailed ? 'warning' : alreadyRemoved ? 'info' : 'success',
          title: warnFailed ? 'Removed, warning failed' : alreadyRemoved ? 'Already removed' : 'Job removed',
          message: warnFailed
            ? `"${bounty.title}" was removed, but the warning to the poster failed: ${warnFailed}`
            : alreadyRemoved
              ? `"${bounty.title}" was already removed, likely by another admin session. No changes were needed.`
              : warnPoster
                ? `"${bounty.title}" was removed and a warning was sent to the poster.`
                : `"${bounty.title}" was removed.`,
          keepOnNavigate: true,
        });
        router.back();
      } catch (err) {
        // AdminModerationError carries a safe, specific message per failure
        // mode (not admin / bounty gone / DB error); anything else falls back
        // to a generic message rather than leaking raw error text.
        const gone = err instanceof AdminModerationError && err.code === 'BOUNTY_NOT_FOUND';
        sheet.notify({
          tone: 'error',
          title: 'Removal failed',
          message: errorMessage(err, 'The bounty could not be removed.'),
          keepOnNavigate: gone,
        });
        // A genuinely missing bounty means this screen's own record is
        // stale — nothing left here to act on.
        if (gone) {
          router.back();
        }
      } finally {
        setPendingAction(null);
      }
    },
    [bounty, pendingAction, router, sheet]
  );

  const handleRemove = useCallback(async () => {
    if (!bounty) return;
    const becomes = { label: 'Removed (archived, hidden from the marketplace)', danger: true };
    const violation = await sheet.choose<ViolationType>({
      title: 'Remove this job?',
      body: 'Choose the reason for removal.',
      target: bountyTarget(becomes),
      options: VIOLATION_OPTIONS.map(({ label, value }) => ({ label, value })),
    });
    if (violation == null) return;
    const label = VIOLATION_OPTIONS.find((o) => o.value === violation)?.label ?? violation;
    // Three outcomes plus Cancel: the old Android alert could not show all of them.
    const how = await sheet.choose<'warn' | 'only'>({
      title: 'Confirm removal',
      body: `Remove this job for "${label}"? It will be archived and hidden from the marketplace.`,
      target: [...bountyTarget(becomes), { label: 'Reason', value: label }],
      options: [
        { value: 'warn', label: 'Remove and warn the poster', destructive: true },
        { value: 'only', label: 'Remove only', destructive: true },
      ],
    });
    if (how == null) return;
    void executeRemove(violation, label, how === 'warn');
  }, [bounty, executeRemove, sheet, bountyTarget]);

  const caseFile = caseLoad.state === 'ok' ? caseLoad.data : null;

  if (isLoading || (!bounty && !error && caseLoad.state === 'loading')) {
    return (
      <AdminScreen>
        <AdminHeader title="Bounty" showBack backFallback={ROUTES.ADMIN.BOUNTIES} />
        <AdminLoading label="Loading bounty…" />
      </AdminScreen>
    );
  }

  // The row is gone, but its events are not: open it read-only (audit A12).
  if (!error && !bounty && caseFile?.kind === 'deleted') {
    const deletedTab: CaseTab = tab === 'timeline' ? 'timeline' : 'overview';
    return (
      <AdminScreen>
        <AdminHeader
          title="Bounty (deleted)"
          subtitle={caseFile.bounty.title ?? shortId(id)}
          showBack
          backFallback={ROUTES.ADMIN.BOUNTIES}
        />
        <AdminFilterChips
          options={['overview', 'timeline'] as const}
          value={deletedTab}
          onChange={setTab}
          labelFor={(t) => TAB_LABELS[t]}
        />
        <ScrollView contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: 48 }}>
          {deletedTab === 'timeline' ? (
            <TimelineTab bountyId={id} />
          ) : (
            <DeletedBountyView caseFile={caseFile} />
          )}
        </ScrollView>
      </AdminScreen>
    );
  }

  if (error || !bounty) {
    const historyUnknown = !error && caseLoad.state === 'failed';
    return (
      <AdminScreen>
        <AdminHeader title="Bounty" showBack backFallback={ROUTES.ADMIN.BOUNTIES} />
        <AdminError
          title={error ? "Couldn't load this bounty" : 'Bounty not found'}
          message={
            error
              ? 'The bounty record could not be read.'
              : historyUnknown
                ? `No bounty exists with id ${shortId(id)}, and its event history couldn't be checked.`
                : `No bounty and no event history exist for id ${shortId(id)}.`
          }
          detail={error}
          onRetry={error || historyUnknown ? () => void loadBounty() : undefined}
        />
      </AdminScreen>
    );
  }

  const live = caseFile?.kind === 'live' ? caseFile : null;
  const caseForHeader: AdminBountyCase | 'failed' | null =
    live ?? (caseLoad.state === 'failed' || caseLoad.state === 'none' ? 'failed' : null);
  const countLabel = (t: CaseTab): string => {
    if (!live) return TAB_LABELS[t];
    const n =
      t === 'offers' && live.offers !== 'unavailable'
        ? live.offers.length
        : t === 'work' && live.work !== 'unavailable'
          ? live.work.length
          : null;
    return n ? `${TAB_LABELS[t]} · ${n}` : TAB_LABELS[t];
  };

  return (
    <AdminScreen>
      <AdminHeader title="Bounty" subtitle={bounty.title} showBack backFallback={ROUTES.ADMIN.BOUNTIES} />
      <AdminFilterChips options={CASE_TABS} value={tab} onChange={setTab} labelFor={countLabel} />
      <ScrollView contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: 48 }}>
        <CaseHeader caseFile={caseForHeader} footer={<CaseNudgeBar bountyId={bounty.id} />} />

        {tab === 'overview' ? renderOverview() : null}
        {tab === 'offers' ? (live ? <OffersTab caseFile={live} /> : <CaseUnavailable load={caseLoad} />) : null}
        {tab === 'work' ? (live ? <WorkTab caseFile={live} /> : <CaseUnavailable load={caseLoad} />) : null}
        {tab === 'messages' ? <MessagesTab bountyId={bounty.id} /> : null}
        {tab === 'money' ? <MoneyTab
            bountyId={bounty.id}
            caseFile={caseForHeader}
            financial={financial}
            financialFailed={parties === 'failed'}
          /> : null}
        {tab === 'timeline' ? <TimelineTab bountyId={bounty.id} /> : null}
      </ScrollView>
    </AdminScreen>
  );

  function renderOverview() {
    if (!bounty) return null;
    const transitions = STATUS_TRANSITIONS[bounty.status] ?? [];
    const busy = pendingAction != null;
    // `removeBountyForViolation` drives bounties.status to 'archived' or
    // 'deleted' depending on what the live enum permits (see
    // _moderation_takedown_status in the moderation migration) — both mean the
    // same thing for this button's purposes: nothing left to remove.
    const isRemoved = bounty.status === 'archived' || bounty.status === 'deleted';
    const holdReason = financial?.escrowHoldReason;
    const poster = parties === 'failed' ? undefined : parties?.poster;
    const helper = parties === 'failed' ? undefined : parties?.hunter;
    const nameFallback = (role: string) => (bounty.namesUnavailable ? "Couldn't check name" : role);
    const isLockedByHold = (transition: Transition) =>
      holdReason != null && !transition.settlesEscrow && ESCROW_GUARDED_STATUSES.has(transition.status);
    const people = live && live.people !== 'unavailable' ? live.people : null;
    const disputes = live && live.disputes !== 'unavailable' ? live.disputes : null;
    const reviews = live && live.reviewItems !== 'unavailable' ? live.reviewItems : null;
    const pendingCancel =
      live && live.cancellations !== 'unavailable' ? live.cancellations.find((c) => c.status === 'pending') : undefined;

    return (
      <>
        <View style={[styles.statusRow, { marginBottom: theme.spacing.md }]}>
          <AdminStatusBadge status={bounty.status} type="bounty" />
          {bounty.isForHonor ? <AdminBadge label="For honor" tone="info" icon="favorite" /> : null}
          {bounty.isStale ? <AdminBadge label="Stale" tone="warning" icon="schedule" /> : null}
        </View>

        {/* ── Contradictions in the record: described, never repaired (OPS-13) ── */}
        {live && live.integrity.length > 0 ? (
          <CaseNote tone="error" icon="report-problem">
            <Text style={{ fontSize: 13, fontWeight: '700', color: theme.text, marginBottom: 4 }}>Data integrity</Text>
            {live.integrity.map((n) => (
              <Text key={n.code} style={{ fontSize: 13, color: theme.text, lineHeight: 18 }}>
                • {n.note}
              </Text>
            ))}
            <Text style={{ fontSize: 12, color: theme.textSecondary, lineHeight: 17, marginTop: 4 }}>
              Shown as found. Nothing here was changed; check the timeline before acting.
            </Text>
          </CaseNote>
        ) : null}

        {pendingCancel ? (
          <CaseNote icon="cancel">
            {`${pendingCancel.requesterType === 'hunter' ? 'The helper' : pendingCancel.requesterType === 'poster' ? 'The poster' : 'Someone'} asked to cancel ${
              formatAge(-(hoursUntil(pendingCancel.requestedAt) ?? 0)) ?? ''
            } ago: ${pendingCancel.reason ? `“${pendingCancel.reason}”` : 'no reason given'}. See Work.`}
          </CaseNote>
        ) : null}

        <Text style={{ fontSize: 22, fontWeight: '700', color: theme.text }}>{bounty.title}</Text>
        {bounty.description ? (
          <Text
            style={{
              fontSize: 15,
              color: theme.textSecondary,
              lineHeight: 22,
              marginTop: theme.spacing.sm,
              marginBottom: theme.spacing.xl,
            }}
          >
            {bounty.description}
          </Text>
        ) : (
          <Text
            style={{
              fontSize: 14,
              color: theme.textDisabled,
              fontStyle: 'italic',
              marginTop: theme.spacing.sm,
              marginBottom: theme.spacing.xl,
            }}
          >
            No description was provided.
          </Text>
        )}

        {/* ── The record ─────────────────────────────────────────────── */}
        <AdminSection title="Details">
          <AdminPanel>
            <AdminRow
              label="Amount"
              value={bounty.isForHonor ? 'For Honor' : formatMoney(bounty.amount)}
              icon="attach-money"
            />
            {bounty.category ? <AdminRow label="Category" value={bounty.category} icon="label" /> : null}
            {bounty.location ? <AdminRow label="Location" value={bounty.location} icon="location-on" /> : null}
            <AdminRow label="Created" value={formatDateTime(bounty.createdAt)} icon="event" />
            {bounty.deadline ? (
              <AdminRow label="Deadline" value={formatDateTime(bounty.deadline)} icon="alarm" />
            ) : null}
            {bounty.completedAt ? (
              <AdminRow label="Completed" value={formatDateTime(bounty.completedAt)} icon="check-circle" />
            ) : null}
            <AdminRow label="Bounty ID" value={bounty.id} icon="tag" mono last />
          </AdminPanel>
        </AdminSection>

        {/* ── What the poster attached (photos were invisible here: #806) ── */}
        <AdminSection title="Photos & attachments">
          <AdminAttachmentGallery attachments={bounty.attachments ?? null} />
        </AdminSection>

        {/* ── People — now navigable, previously plain-text UUIDs ─────── */}
        <AdminSection title="People">
          <AdminPanel style={{ paddingVertical: 0 }}>
            <AdminLinkRow
              icon="person"
              label={poster?.username ?? bounty.posterUsername ?? nameFallback('Poster')}
              detail={bounty.user_id ? partyDetail('Poster', bounty.user_id, poster) : undefined}
              onPress={() => router.push(ROUTES.ADMIN.USER_DETAIL(bounty.user_id) as never)}
              disabled={!bounty.user_id}
              disabledHint="This bounty has no poster on record"
            />
            <AdminLinkRow
              icon="handyman"
              label={
                bounty.acceptedBy
                  ? (helper?.username ?? bounty.acceptedUsername ?? nameFallback('Helper'))
                  : 'No helper hired'
              }
              detail={bounty.acceptedBy ? partyDetail('Helper', bounty.acceptedBy, helper) : undefined}
              onPress={() => bounty.acceptedBy && router.push(ROUTES.ADMIN.USER_DETAIL(bounty.acceptedBy) as never)}
              disabled={!bounty.acceptedBy}
              disabledHint="Nobody has been hired for this bounty yet"
              last
            />
          </AdminPanel>
          {bounty.acceptedBy && people?.helper ? (
            <View style={[styles.statusRow, { marginBottom: theme.spacing.sm }]}>
              <IdCheckBadge state={people.helper.idCheck} />
            </View>
          ) : null}
          {parties === 'failed' ? (
            <Text style={{ fontSize: 12, color: theme.warning, lineHeight: 18 }}>
              Couldn&apos;t check account status for these people.
            </Text>
          ) : null}
        </AdminSection>

        {/* ── Moderation: shown only when there is something to see ──── */}
        {parties === 'failed' ? (
          <Text style={{ fontSize: 12, color: theme.warning, lineHeight: 18 }}>
            Couldn&apos;t check reports and flags for this job.
          </Text>
        ) : null}
        {moderation &&
        (moderation.reports > 0 || moderation.warnings > 0 || moderation.suspiciousReasons.length > 0) ? (
          <AdminSection title="Moderation">
            <AdminPanel>
              <AdminRow
                label="Reports"
                value={`${moderation.reportsOpen} open of ${moderation.reports}`}
                icon="report"
              />
              <AdminRow label="Warnings issued" value={moderation.warnings} icon="warning" last />
              {moderation.suspiciousReasons.length > 0 ? (
                <View style={styles.statusRow}>
                  {moderation.suspiciousReasons.map((reason) => (
                    <AdminBadge key={reason} label={reason.replace(/_/g, ' ')} tone="warning" icon="flag" />
                  ))}
                </View>
              ) : null}
            </AdminPanel>
          </AdminSection>
        ) : null}

        {/* ── Disputes and review items ─────────────────────────────── */}
        <AdminSection title="Disputes and reviews">
          <AdminPanel style={{ paddingVertical: 0 }}>
            <AdminLinkRow
              icon="gavel"
              label={live?.openDisputeId ? 'Open dispute' : 'Disputes'}
              detail={
                caseLoad.state === 'failed'
                  ? "Couldn't check disputes"
                  : live?.openDisputeId
                    ? `#${live.openDisputeId} is open`
                    : disputes
                      ? disputes.length === 0
                        ? 'Never disputed'
                        : `${disputes.length} closed`
                      : 'Checking…'
              }
              count={disputes?.length}
              onPress={() =>
                live?.openDisputeId
                  ? router.push(ROUTES.ADMIN.DISPUTE_DETAIL(live.openDisputeId) as never)
                  : router.push(ROUTES.ADMIN.DISPUTES as never)
              }
              disabledHint="This bounty has never been disputed"
            />
            {(reviews ?? []).map((q, i) => (
              <AdminLinkRow
                key={q.id}
                icon="fact-check"
                label={`Review: ${(q.reasonCode ?? q.kind).replace(/_/g, ' ')}`}
                detail={`${q.status.replace(/_/g, ' ')} · ${
                  q.dueAt ? `due ${formatDateTime(q.dueAt)}` : 'no due date set'
                } · opened ${formatDateTime(q.openedAt)}`}
                onPress={() => router.push(ROUTES.ADMIN.REVIEW_ACTIONS as never)}
                last={i === (reviews?.length ?? 0) - 1}
              />
            ))}
          </AdminPanel>
          {live && live.reviewItems === 'unavailable' ? (
            <Text style={{ fontSize: 12, color: theme.warning }}>Couldn&apos;t check review items.</Text>
          ) : null}
        </AdminSection>

        {/* ── Lifecycle actions ──────────────────────────────────────── */}
        <AdminSection title="Status actions">
          {transitions.length === 0 ? (
            <AdminPanel>
              <Text style={{ color: theme.textSecondary, fontSize: 14 }}>
                No status changes are available from &quot;{bounty.status.replace(/_/g, ' ')}&quot;.
              </Text>
            </AdminPanel>
          ) : (
            <View style={styles.actions}>
              {transitions.map((transition) => (
                <AdminButton
                  key={transition.status}
                  label={transition.label}
                  icon={transition.icon}
                  variant={transition.destructive ? 'warning' : 'secondary'}
                  loading={pendingAction === transition.status}
                  disabled={(busy && pendingAction !== transition.status) || isLockedByHold(transition)}
                  onPress={() => confirmStatusChange(transition)}
                  style={styles.actionButton}
                />
              ))}
            </View>
          )}
          <Text style={{ fontSize: 12, color: theme.textSecondary, marginTop: theme.spacing.sm, lineHeight: 18 }}>
            Status changes affect the bounty lifecycle only. They never move escrow — use Transactions or
            Disputes to settle money. The timeline records the change as yours.
          </Text>
          {holdReason && transitions.some(isLockedByHold) ? (
            <Text style={{ fontSize: 12, color: theme.warning, marginTop: theme.spacing.sm, lineHeight: 18 }}>
              Money is still held ({escrowHoldReasonLabel(holdReason)}). Status changes that end or reopen this
              bounty stay locked until that money is settled.
            </Text>
          ) : null}
        </AdminSection>

        {/* ── Moderation ─────────────────────────────────────────────── */}
        <AdminSection title="Community guidelines">
          <AdminButton
            label={isRemoved ? 'Already removed' : 'Remove for violation'}
            icon="gavel"
            variant="danger"
            loading={pendingAction === 'remove'}
            disabled={busy || isRemoved}
            onPress={handleRemove}
          />
        </AdminSection>
      </>
    );
  }
}

/** A tab that needs admin_bounty_case when it didn't load. */
function CaseUnavailable({ load }: { load: CaseLoad }) {
  const { theme } = useAppTheme();
  if (load.state === 'loading') return <AdminLoading label="Loading…" />;
  return (
    <AdminPanel>
      <Text style={{ fontSize: 14, color: theme.warning }}>Couldn&apos;t check this part of the job. Pull back and open it again to retry.</Text>
    </AdminPanel>
  );
}

/** "Helper · 1a2b3c4d · suspended · high risk": only what is out of the ordinary. */
function partyDetail(
  role: string,
  id: string,
  party?: { accountStatus?: string; riskLevel?: string }
): string {
  const parts = [role, shortId(id)];
  if (party?.accountStatus && party.accountStatus !== 'active') parts.push(party.accountStatus);
  if (party?.riskLevel && party.riskLevel !== 'low') parts.push(`${party.riskLevel} risk`);
  return parts.join(' · ');
}

/**
 * Strip control characters and clamp the length before a bounty title is
 * embedded in a message delivered to a user.
 */
function sanitizeMessageText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return (text ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

const styles = StyleSheet.create({
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  actionButton: {
    flexGrow: 1,
    flexBasis: '46%',
  },
});
