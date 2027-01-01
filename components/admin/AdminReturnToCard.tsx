// "Return to card" on the admin user page: money the user added and never
// spent, sent back to the card that paid it. Users can't do this themselves;
// the app and the website send them to support.
import React, { useCallback, useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { useAppTheme } from '../../hooks/use-app-theme';
import { describeCardRefund, fetchRefundableToCard, returnToCard } from '../../lib/admin/cardRefundClient';
import { AdminButton, AdminPanel, AdminRow, formatMoney } from './AdminUI';
import { errorMessage, useAdminSheet } from './ConfirmSheet';

const REASONS = ['User asked support for it back', 'Added by mistake', 'Closing their account', 'Other'];

export function AdminReturnToCard({
  userId,
  username,
  onReturned,
}: {
  userId: string;
  username: string;
  /** The wallet may have changed: reload the user. */
  onReturned: () => void;
}) {
  const { theme } = useAppTheme();
  const sheet = useAdminSheet();
  const [amount, setAmount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      setAmount(await fetchRefundableToCard(userId));
    } catch (err) {
      setAmount(null);
      setError(errorMessage(err, "Couldn't check."));
    }
  }, [userId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handlePress = useCallback(async () => {
    if (!amount) return;
    const target = [
      { label: 'Account', value: `@${username}` },
      { label: 'Id', value: userId, mono: true },
      { label: 'Back to card', value: formatMoney(amount) },
    ];
    const reason = await sheet.choose<string>({
      title: 'Return to card',
      body: 'Choose the reason. It is saved in the admin log.',
      target,
      options: REASONS.map((r) => ({ label: r, value: r })),
    });
    if (reason == null) return;
    const ok = await sheet.confirm({
      title: `Return ${formatMoney(amount)}?`,
      body: 'It leaves their wallet now and goes to the card that paid. This can’t be undone here.',
      target: [...target, { label: 'Reason', value: reason }],
      confirmLabel: 'Return to card',
      destructive: true,
    });
    if (!ok) return;
    setSending(true);
    try {
      sheet.notify(describeCardRefund(await returnToCard(userId, amount, reason)));
    } catch (err) {
      sheet.notify({
        tone: 'error',
        title: 'Return to card not confirmed',
        message: errorMessage(err, 'The money could not be returned.'),
      });
    } finally {
      setSending(false);
      // Re-read either way: after an unconfirmed result the old amount is stale.
      await load();
      onReturned();
    }
  }, [amount, load, onReturned, sheet, userId, username]);

  return (
    <View style={{ marginTop: theme.spacing.md }}>
      <AdminPanel>
        <AdminRow
          label="Unspent added money"
          value={amount == null ? '—' : formatMoney(amount)}
          icon="credit-card"
          last
        />
      </AdminPanel>
      {error ? (
        <Text style={{ fontSize: 12, color: theme.textSecondary, lineHeight: 18 }}>
          {`Couldn't check unspent money. ${error}`}
        </Text>
      ) : null}
      {amount ? (
        <AdminButton
          label="Return to card"
          icon="undo"
          variant="secondary"
          loading={sending}
          disabled={sending}
          onPress={handlePress}
        />
      ) : null}
    </View>
  );
}
