// Money: read-only. Where the money is, what was taken as the fee, what is
// still held and why. No refund or settle action lives here; those stay on
// their own audited flows (cancellation approval, disputes).
import { useRouter } from 'expo-router';
import React from 'react';
import { Text, View } from 'react-native';
import { useAppTheme } from '../../../hooks/use-app-theme';
import { PAYMENT_TYPE_LABELS, type AdminBountyCase } from '../../../lib/admin/bountyCaseClient';
import {
  escrowHoldReasonLabel,
  financialStatusMeta,
  isCompletedButUnverified,
  releaseProofLabel,
} from '../../../lib/admin/commandCenterClient';
import { ROUTES } from '../../../lib/routes';
import type { AdminBountyFinancialSummary } from '../../../lib/types-admin';
import { AdminBadge, AdminLinkRow, AdminPanel, AdminRow, AdminSection, formatDateTime, formatMoney } from '../AdminUI';
import { CaseNote, CouldntCheck } from './CaseParts';

export function MoneyTab({
  bountyId,
  caseFile,
  financial,
  financialFailed = false,
}: {
  bountyId: string;
  caseFile: AdminBountyCase | 'failed' | null;
  /** admin_bounty_detail's summary: carries the admin adjustments (FIN-02). */
  financial: AdminBountyFinancialSummary | null;
  /** True when that read failed, so release proof is unknown rather than "No". */
  financialFailed?: boolean;
}) {
  const { theme } = useAppTheme();
  const router = useRouter();
  const money = caseFile && caseFile !== 'failed' ? caseFile.money : caseFile === 'failed' ? 'unavailable' : null;

  return (
    <View>
      <AdminSection title="Where the money is">
        {money === 'unavailable' ? (
          <CouldntCheck source="the money for this job" />
        ) : !money ? (
          <AdminPanel>
            <Text style={{ fontSize: 14, color: theme.textSecondary }}>Checking the money…</Text>
          </AdminPanel>
        ) : (
          <>
            <AdminPanel>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                <AdminBadge
                  label={financialStatusMeta(money.financialStatus).label}
                  tone={financialStatusMeta(money.financialStatus).tone}
                  icon={financial?.releaseVerified ? 'verified' : 'hourglass-empty'}
                />
                {caseFile && caseFile !== 'failed' ? (
                  <AdminBadge label={PAYMENT_TYPE_LABELS[caseFile.paymentType]} tone="info" />
                ) : null}
              </View>
              <Text style={{ fontSize: 13, color: theme.textSecondary, lineHeight: 18, marginVertical: theme.spacing.sm }}>
                {financialStatusMeta(money.financialStatus).explanation}
              </Text>
              {money.holdReason ? (
                <AdminRow label="Held now" value={`${formatMoney(money.held)} · ${escrowHoldReasonLabel(money.holdReason)}`} icon="lock-outline" />
              ) : (
                <AdminRow label="Held now" value="Nothing held" icon="lock-open" />
              )}
              <AdminRow label="Taken from the poster" value={formatMoney(money.escrow)} icon="lock" />
              <AdminRow label="Released to the helper" value={formatMoney(money.released)} icon="north-east" />
              <AdminRow label="Bounty fee" value={formatMoney(money.fee)} icon="percent" />
              <AdminRow label="Refunded to the poster" value={formatMoney(money.refunded)} icon="undo" />
              {money.adjustmentCount > 0 ? (
                <AdminRow
                  label={`Admin adjustments (${money.adjustmentCount})`}
                  value={`${money.adjustmentAmount < 0 ? '−' : '+'}${formatMoney(Math.abs(money.adjustmentAmount))}`}
                  icon="tune"
                />
              ) : null}
              <AdminRow label="Pending ledger rows" value={money.pendingLedgerCount} icon="hourglass-empty" />
              <AdminRow
                label="Stripe webhook events"
                value={`${money.webhookEvents} (payments and transfers)`}
                icon="bolt"
              />
              {/* FIN-05: proof comes from fn_bounty_release_proof(), never from
                  a funding webhook. Unknown is not "No". */}
              <AdminRow
                label="Release proven"
                value={
                  financial ? releaseProofLabel(financial) : financialFailed ? "Couldn't check" : 'Checking…'
                }
                icon="verified"
                last={financial?.helperCashedOut === undefined}
              />
              {financial?.helperCashedOut !== undefined ? (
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
            {(financial?.adjustments ?? []).map((a) => (
              <Text key={a.transactionId} style={{ fontSize: 13, color: theme.textSecondary, lineHeight: 18, marginBottom: 4 }}>
                {`${a.amount < 0 ? '−' : '+'}${formatMoney(Math.abs(a.amount))} (${adjustmentPartyLabel(
                  a.userId,
                  financial
                )}${a.username ? ` @${a.username}` : ''}): ${a.reason ?? 'no reason recorded'}`}
              </Text>
            ))}
            {financial && isCompletedButUnverified(financial) ? (
              <CaseNote icon="warning-amber">
                Completed, but the release isn&apos;t proven: no completed wallet release, and no transfer Stripe
                confirmed and hasn&apos;t reversed.
              </CaseNote>
            ) : null}
          </>
        )}
      </AdminSection>

      {money && money !== 'unavailable' && money.v2Payments.length > 0 ? (
        <AdminSection title="Card payments">
          <AdminPanel style={{ paddingVertical: 0 }}>
            {money.v2Payments.map((p, i) => (
              <AdminRow
                key={`${p.createdAt}-${i}`}
                label={`${formatMoney(p.amount)} · ${p.status.replace(/_/g, ' ')}`}
                value={[
                  formatDateTime(p.createdAt),
                  p.charged ? 'charged' : 'not charged',
                  p.transferred
                    ? p.status === 'failed'
                      ? 'transfer reversed or failed'
                      : 'sent to helper'
                    : null,
                  p.refunded ? 'refunded' : null,
                  p.fee != null ? `fee ${formatMoney(p.fee)}` : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
                last={i === money.v2Payments.length - 1}
              />
            ))}
          </AdminPanel>
        </AdminSection>
      ) : null}

      <AdminSection title="Ledger">
        <AdminPanel style={{ paddingVertical: 0 }}>
          <AdminLinkRow
            icon="receipt-long"
            label="Transactions"
            detail="Every wallet row for this job"
            count={money && money !== 'unavailable' ? money.transactionCount : undefined}
            onPress={() => router.push(`${ROUTES.ADMIN.TRANSACTIONS}?bountyId=${bountyId}` as never)}
            disabledHint="No wallet rows for this job"
            last
          />
        </AdminPanel>
        <Text style={{ fontSize: 12, color: theme.textSecondary, marginTop: theme.spacing.sm, lineHeight: 18 }}>
          Read-only. Refunds and releases happen through the cancellation approval or the dispute, never from
          this page.
        </Text>
      </AdminSection>
    </View>
  );
}

function adjustmentPartyLabel(
  userId: string | undefined,
  financial: Pick<AdminBountyFinancialSummary, 'posterId' | 'hunterId'> | null
): string {
  if (userId && userId === financial?.posterId) return 'poster';
  if (userId && userId === financial?.hunterId) return 'helper';
  return 'other user';
}
