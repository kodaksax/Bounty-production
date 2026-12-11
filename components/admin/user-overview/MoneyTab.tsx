// User page › Money. Read-only. The one shortcut opens Payout recovery's
// existing balance-adjustment form with this account filled in; the amount,
// kind and reason are typed there, and Apply shows the account, its balance
// now and the typed-amount confirm before anything moves. No refunds here.
import { useRouter } from 'expo-router';
import React from 'react';
import { Text } from 'react-native';
import { useAppTheme } from '../../../hooks/use-app-theme';
import type { UserOverview } from '../../../lib/admin/userOverviewClient';
import { ROUTES } from '../../../lib/routes';
import { AdminLinkRow, AdminPanel, AdminRow, AdminSection, formatMoney } from '../AdminUI';
import { CaseNote, EmptyNote, Line, ListPanel, when, WithSection } from './parts';

const TX_WORD: Record<string, string> = {
  deposit: 'Added money',
  escrow: 'Paid into a job',
  release: 'Paid for a job',
  refund: 'Refund',
  withdrawal: 'Cash out',
  adjustment: 'Admin adjustment',
};

export function MoneyTab({ overview, userId }: { overview: UserOverview; userId: string }) {
  const router = useRouter();
  const { theme } = useAppTheme();
  const earned = overview.earnings.ok ? overview.earnings.data.total : undefined;

  return (
    <WithSection section={overview.money} source="their balance and transactions">
      {(m) => (
        <>
          {m.balanceFrozen ? (
            <CaseNote tone="info" icon="ac-unit">
              Their balance is frozen: they can&apos;t cash out until it is unfrozen.
            </CaseNote>
          ) : null}
          <AdminSection title="Balance">
            <AdminPanel>
              <AdminRow label="Balance" value={formatMoney(m.balance)} icon="account-balance-wallet" />
              <AdminRow
                label="Can be cashed out"
                value={m.withdrawableBalance == null ? '—' : formatMoney(m.withdrawableBalance)}
                icon="savings"
              />
              <AdminRow label="On hold" value={formatMoney(m.balanceOnHold)} icon="lock" />
              <AdminRow label="Paid into jobs" value={formatMoney(m.spent)} icon="trending-down" />
              <AdminRow
                label="Earned (after fee)"
                value={earned === undefined ? "Couldn't check" : earned == null ? '—' : formatMoney(earned)}
                icon="trending-up"
              />
              <AdminRow label="Admin adjustments" value={String(m.adjustments)} icon="tune" last />
            </AdminPanel>
          </AdminSection>

          <AdminSection title="Latest transactions">
            {m.recent.length === 0 ? (
              <EmptyNote text="No transactions." />
            ) : (
              <ListPanel>
                {m.recent.map((t, i) => (
                  <Line
                    key={t.id}
                    title={TX_WORD[t.type] ?? t.type}
                    sub={`${t.status} · ${when(t.createdAt)}${t.platformFee != null ? ` · fee ${formatMoney(t.platformFee)}` : ''}`}
                    right={formatMoney(t.amount)}
                    onPress={t.bountyId ? () => router.push(`${ROUTES.ADMIN.BOUNTY_DETAIL(t.bountyId!)}?tab=money` as never) : undefined}
                    last={i === m.recent.length - 1}
                  />
                ))}
              </ListPanel>
            )}
            <AdminPanel style={{ paddingVertical: 0, marginTop: theme.spacing.sm }}>
              <AdminLinkRow
                icon="receipt-long"
                label="All their transactions"
                count={m.transactionCount}
                onPress={() => router.push(`${ROUTES.ADMIN.TRANSACTIONS}?userId=${userId}` as never)}
              />
              <AdminLinkRow
                icon="tune"
                label="Adjust balance…"
                detail="Opens Payout recovery with this account filled in. You type the amount and reason and see a preview before anything changes."
                onPress={() => router.push(`${ROUTES.ADMIN.WITHDRAWAL_RECOVERY}?adjustUserId=${userId}` as never)}
                last
              />
            </AdminPanel>
            <Text style={{ fontSize: 12, color: theme.textSecondary, lineHeight: 18 }}>
              This tab only reads. Refunds aren&apos;t made from the console.
            </Text>
          </AdminSection>
        </>
      )}
    </WithSection>
  );
}
