// app/admin/bounty/[id]/index.tsx - Admin Bounty Detail
//
// Fixed here:
//  - The screen was a dead end. "Posted By" and "Accepted By" rendered raw
//    UUIDs as plain text with nowhere to go, and there was no route to the
//    bounty's requests, ledger, completion submission, dispute or chat.
//    Every one of those is now a link.
//  - "Accepted By" read `hunter_id`, a column that does not exist, so it never
//    rendered at all — 44 of 114 production bounties have an `accepted_by`
//    that the console could not show.
//  - The status transition map covered 4 of 7 statuses; opening a cancelled
//    or deleted bounty offered no actions and threw on the missing key.
//  - "Remove + Warn Poster" called sendWarning(), which selected a
//    non-existent `profiles.is_admin` column and therefore threw every time.
//    (Fixed in lib/admin/adminDataClient.ts.)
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
  AdminLinkRow,
  AdminLoading,
  AdminPanel,
  AdminRow,
  AdminScreen,
  AdminSection,
  formatDateTime,
  formatMoney,
  shortId,
  withAlpha,
} from '../../../../components/admin/AdminUI';
import { useAppTheme } from '../../../../hooks/use-app-theme';
import type { ViolationType } from '../../../../lib/admin/adminDataClient';
import { AdminModerationError, adminDataClient } from '../../../../lib/admin/adminDataClient';
import {
  commandCenterClient,
  escrowHoldReasonLabel,
  financialStatusMeta,
  isCompletedButUnverified,
  releaseProofLabel,
} from '../../../../lib/admin/commandCenterClient';
import { ROUTES } from '../../../../lib/routes';
import type {
  AdminBounty,
  AdminBountyFinancialSummary,
  AdminBountyRelations,
  AdminBountyStatus,
  AdminCommandBountyDetail,
} from '../../../../lib/types-admin';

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
  const { id } = useLocalSearchParams<{ id: string }>();

  const [bounty, setBounty] = useState<AdminBounty | null>(null);
  const [relations, setRelations] = useState<AdminBountyRelations | null>(null);
  // Financial status is deliberately a separate fetch from the bounty record:
  // `bounties.status` is the MARKETPLACE status and says nothing about whether
  // money moved. Best-effort, so a missing ledger never blanks the screen.
  const [financial, setFinancial] = useState<AdminBountyFinancialSummary | null>(null);
  // admin_bounty_detail() also names both people and says whether their
  // accounts are restricted. 'failed' is kept apart from "not loaded yet".
  const [parties, setParties] = useState<
    Pick<AdminCommandBountyDetail, 'poster' | 'hunter'> | 'failed' | null
  >(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const sheet = useAdminSheet();

  // Only the newest load may write state, so a slow response from an earlier
  // focus cannot put a settled hold back on screen.
  const loadSeq = useRef(0);
  const loadedIdRef = useRef<string | null>(null);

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
      try {
        const data = await adminDataClient.fetchAdminBountyById(id);
        if (!isCurrent()) return;
        setBounty(data);
        loadedIdRef.current = data ? id : null;
        if (data) {
          // Relation counts are best-effort and must not block the record
          // itself from rendering. A silent refresh that fails keeps what is
          // on screen: dropping `financial` would unlock actions on a guess,
          // and the server refuses them anyway while money is held.
          adminDataClient
            .fetchBountyRelations(id)
            .then((next) => {
              if (isCurrent()) setRelations(next);
            })
            .catch(() => {
              if (isCurrent() && !silent) setRelations(null);
            });
          commandCenterClient
            .fetchBountyDetail(id)
            .then((detail) => {
              if (!isCurrent()) return;
              setFinancial(detail?.financial ?? null);
              setParties({ poster: detail?.poster, hunter: detail?.hunter });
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
    [id]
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

  if (isLoading) {
    return (
      <AdminScreen>
        <AdminHeader title="Bounty" showBack backFallback={ROUTES.ADMIN.BOUNTIES} />
        <AdminLoading label="Loading bounty…" />
      </AdminScreen>
    );
  }

  if (error || !bounty) {
    return (
      <AdminScreen>
        <AdminHeader title="Bounty" showBack backFallback={ROUTES.ADMIN.BOUNTIES} />
        <AdminError
          title={error ? "Couldn't load this bounty" : 'Bounty not found'}
          message={
            error
              ? 'The bounty record could not be read.'
              : `No bounty exists with id ${shortId(id)}. It may have been permanently deleted.`
          }
          detail={error}
          onRetry={error ? () => void loadBounty() : undefined}
        />
      </AdminScreen>
    );
  }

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

  return (
    <AdminScreen>
      <AdminHeader
        title="Bounty"
        subtitle={bounty.title}
        showBack
        backFallback={ROUTES.ADMIN.BOUNTIES}
      />
      <ScrollView contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: 48 }}>
        <View style={[styles.statusRow, { marginBottom: theme.spacing.lg }]}>
          <AdminStatusBadge status={bounty.status} type="bounty" />
          {bounty.isForHonor ? <AdminBadge label="For honor" tone="info" icon="favorite" /> : null}
          {bounty.isStale ? <AdminBadge label="Stale" tone="warning" icon="schedule" /> : null}
        </View>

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
            {bounty.location ? (
              <AdminRow label="Location" value={bounty.location} icon="location-on" />
            ) : null}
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

        {/* ── Financial status, kept apart from the marketplace status ─
            A bounty can be COMPLETED and still have no confirmed payment. The
            badge above is the marketplace's view; this is the money's. */}
        {financial ? (
          <AdminSection title="Financial status">
            <AdminPanel>
              <View style={styles.statusRow}>
                <AdminBadge
                  label={financialStatusMeta(financial.financialStatus).label}
                  tone={financialStatusMeta(financial.financialStatus).tone}
                  icon={financial.releaseVerified ? 'verified' : 'hourglass-empty'}
                />
              </View>
              <Text
                style={{
                  fontSize: 13,
                  color: theme.textSecondary,
                  lineHeight: 18,
                  marginTop: theme.spacing.sm,
                  marginBottom: theme.spacing.md,
                }}
              >
                {financialStatusMeta(financial.financialStatus).explanation}
              </Text>
              {financial.escrowHoldReason ? (
                <AdminRow
                  label="Money held"
                  value={escrowHoldReasonLabel(financial.escrowHoldReason)}
                  icon="lock-outline"
                />
              ) : null}
              <AdminRow label="Escrow taken" value={formatMoney(financial.escrowAmount)} icon="lock" />
              <AdminRow label="Released" value={formatMoney(financial.releaseAmount)} icon="north-east" />
              <AdminRow label="Refunded" value={formatMoney(financial.refundAmount)} icon="undo" />
              {/* FIN-02: admin balance adjustments linked to this bounty, e.g.
                  a clawback after a release. Released above stays the
                  original release; these show what changed afterwards. */}
              {(financial.adjustments ?? []).map((a) => (
                <AdminRow
                  key={a.transactionId}
                  label={`Admin adjustment · ${adjustmentPartyLabel(a.userId, financial)}${
                    a.username ? ` @${a.username}` : ''
                  }`}
                  value={`${a.amount < 0 ? '−' : '+'}${formatMoney(Math.abs(a.amount))}`}
                  icon="tune"
                />
              ))}
              <AdminRow
                label="Release proven"
                value={releaseProofLabel(financial)}
                icon="verified"
                last={financial.helperCashedOut === undefined}
              />
              {financial.helperCashedOut !== undefined ? (
                <AdminRow
                  label="Helper cashed out"
                  value={
                    financial.helperCashedOut
                      ? 'Yes · a payout reached their bank after this release'
                      : 'Not yet'
                  }
                  icon="account-balance"
                  last
                />
              ) : null}
            </AdminPanel>
            {(financial.adjustments ?? []).length > 0 ? (
              <Text
                style={{
                  fontSize: 13,
                  color: theme.textSecondary,
                  lineHeight: 18,
                  marginBottom: theme.spacing.md,
                }}
              >
                {(financial.adjustments ?? [])
                  .map(
                    (a) =>
                      `${a.amount < 0 ? '−' : '+'}${formatMoney(Math.abs(a.amount))} (${adjustmentPartyLabel(
                        a.userId,
                        financial
                      )}): ${a.reason ?? 'no reason recorded'}`
                  )
                  .join('\n')}
              </Text>
            ) : null}
            {isCompletedButUnverified(financial) ? (
              <View
                style={{
                  flexDirection: 'row',
                  gap: 10,
                  padding: theme.spacing.lg,
                  borderRadius: theme.radius.lg,
                  borderWidth: 1,
                  borderColor: withAlpha(theme.warning, 0.35),
                  backgroundColor: withAlpha(theme.warning, 0.1),
                  marginBottom: theme.spacing.md,
                }}
              >
                <MaterialIcons name="warning-amber" size={20} color={theme.warning} />
                <Text style={{ flex: 1, fontSize: 13, color: theme.text, lineHeight: 18 }}>
                  Completed, but the release isn&apos;t proven: no completed wallet release, and no
                  transfer Stripe confirmed and hasn&apos;t reversed.
                </Text>
              </View>
            ) : null}
          </AdminSection>
        ) : null}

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
              onPress={() =>
                bounty.acceptedBy &&
                router.push(ROUTES.ADMIN.USER_DETAIL(bounty.acceptedBy) as never)
              }
              disabled={!bounty.acceptedBy}
              disabledHint="Nobody has been hired for this bounty yet"
              last
            />
          </AdminPanel>
          {parties === 'failed' ? (
            <Text style={{ fontSize: 12, color: theme.warning, lineHeight: 18 }}>
              Couldn&apos;t check account status for these people.
            </Text>
          ) : null}
        </AdminSection>

        {/* ── Related records ────────────────────────────────────────── */}
        <AdminSection title="Related records">
          <AdminPanel style={{ paddingVertical: 0 }}>
            <AdminLinkRow
              icon="how-to-reg"
              label="Offers"
              detail={
                relations
                  ? `${relations.pendingRequestCount} pending of ${relations.requestCount}`
                  : 'Loading…'
              }
              count={relations?.requestCount}
              onPress={() =>
                router.push(`${ROUTES.ADMIN.BOUNTY_REQUESTS(bounty.id)}` as never)
              }
              disabledHint="Nobody has made an offer on this bounty"
            />
            <AdminLinkRow
              icon="receipt-long"
              label="Transactions"
              detail="Escrow, releases and refunds for this bounty"
              count={relations?.transactionCount}
              onPress={() =>
                router.push(`${ROUTES.ADMIN.TRANSACTIONS}?bountyId=${bounty.id}` as never)
              }
              disabledHint="No money has moved for this bounty"
            />
            <AdminLinkRow
              icon="assignment-turned-in"
              label="Completion submissions"
              detail="Proof of work sent by the helper"
              count={relations?.completionSubmissionCount}
              onPress={() =>
                router.push(`${ROUTES.ADMIN.BOUNTY_COMPLETIONS(bounty.id)}` as never)
              }
              disabledHint="Nothing has been submitted for review"
            />
            <AdminLinkRow
              icon="timeline"
              label="Lifecycle timeline"
              detail="Every recorded event, with its provenance"
              onPress={() => router.push(ROUTES.ADMIN.BOUNTY_TIMELINE(bounty.id) as never)}
            />
            <AdminLinkRow
              icon="gavel"
              label="Disputes"
              detail="Open or resolved disputes on this bounty"
              count={relations?.disputeCount}
              onPress={() =>
                relations?.openDisputeId
                  ? router.push(ROUTES.ADMIN.DISPUTE_DETAIL(relations.openDisputeId) as never)
                  : router.push(ROUTES.ADMIN.DISPUTES as never)
              }
              disabledHint="This bounty has never been disputed"
              last
            />
          </AdminPanel>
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
          <Text
            style={{
              fontSize: 12,
              color: theme.textSecondary,
              marginTop: theme.spacing.sm,
              lineHeight: 18,
            }}
          >
            Status changes affect the bounty lifecycle only. They never move escrow — use
            Transactions or Disputes to settle money.
          </Text>
          {holdReason && transitions.some(isLockedByHold) ? (
            <Text
              style={{
                fontSize: 12,
                color: theme.warning,
                marginTop: theme.spacing.sm,
                lineHeight: 18,
              }}
            >
              Money is still held ({escrowHoldReasonLabel(holdReason)}). Status changes that end or
              reopen this bounty stay locked until that money is settled.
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
      </ScrollView>
    </AdminScreen>
  );
}

/** Who an admin adjustment went to, in the app's words. */
function adjustmentPartyLabel(
  userId: string | undefined,
  financial: Pick<AdminBountyFinancialSummary, 'posterId' | 'hunterId'>
): string {
  if (userId && userId === financial.posterId) return 'poster';
  if (userId && userId === financial.hunterId) return 'helper';
  return 'other user';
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
