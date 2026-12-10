// The 15-minute reconciliation check and its findings (FIN-09).
// See lib/admin/reconciliationFindingsClient.ts for what each action does.
//
// - The status line shows how many items the last run compared; GREEN over 0
//   items reads "Not checked".
// - Money findings: "Needs someone" (not acknowledged) and "Acknowledged,
//   still open". Listing problems (geocode, no nearby helpers) are their own
//   list and never count as money.
// - Acknowledge keeps a finding open; Resolve closes it and needs a note.
// - A list that can't be read says "Couldn't check …", never "nothing".
import { MaterialIcons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { useAppTheme } from '../../hooks/use-app-theme';
import {
  acknowledgeFinding,
  describeReport,
  fetchReconciliationStatus,
  findingTitle,
  listReconciliationFindings,
  resolveFinding,
  type ReconciliationFinding,
  type ReconciliationStatus,
} from '../../lib/admin/reconciliationFindingsClient';
import { AdminBadge, AdminButton, AdminErrorBanner, AdminPanel, AdminSection, formatDateTime, shortId } from './AdminUI';

type Load<T> = { data: T | null; error: string | null };
const empty = <T,>(): Load<T> => ({ data: null, error: null });

async function attempt<T>(fn: () => Promise<T>): Promise<Load<T>> {
  try {
    return { data: await fn(), error: null };
  } catch (e) {
    return { data: null, error: e instanceof Error ? e.message : String(e) };
  }
}

/** `reloadKey` changes when the parent screen is pulled to refresh. */
export function ReconciliationFindingsSection({ reloadKey }: { reloadKey: number }) {
  const { theme } = useAppTheme();
  const [status, setStatus] = useState<Load<ReconciliationStatus>>(empty);
  const [money, setMoney] = useState<Load<ReconciliationFinding[]>>(empty);
  const [listing, setListing] = useState<Load<ReconciliationFinding[]>>(empty);
  const [resolved, setResolved] = useState<Load<ReconciliationFinding[]>>(empty);

  const load = useCallback(async () => {
    const [s, m, l, r] = await Promise.all([
      attempt(fetchReconciliationStatus),
      attempt(() => listReconciliationFindings('money', 'open', 200)),
      attempt(() => listReconciliationFindings('listing', 'open', 100)),
      attempt(() => listReconciliationFindings('money', 'resolved', 15)),
    ]);
    setStatus(s);
    setMoney(m);
    setListing(l);
    setResolved(r);
  }, []);

  useEffect(() => {
    load();
  }, [load, reloadKey]);

  const report = describeReport(status.data?.lastReport ?? null);
  const toneColor =
    report.tone === 'success' ? theme.success : report.tone === 'warning' ? theme.warning : report.tone === 'error' ? theme.error : theme.textSecondary;

  const needsSomeone = (money.data ?? []).filter((f) => !f.acknowledgedAt && f.severity !== 'info');
  const acknowledged = (money.data ?? []).filter((f) => f.acknowledgedAt);
  const knownBacklog = (money.data ?? []).filter((f) => !f.acknowledgedAt && f.severity === 'info');

  return (
    <>
      <AdminSection title="15-minute check">
        {status.error ? (
          <AdminErrorBanner message={`Couldn't check the reconciliation report: ${status.error}`} onRetry={load} />
        ) : status.data ? (
          <AdminPanel style={{ gap: theme.spacing.xs }}>
            <View style={styles.inline}>
              <MaterialIcons
                name={report.tone === 'success' ? 'check-circle' : report.tone === 'warning' ? 'help-outline' : 'error-outline'}
                size={20}
                color={toneColor}
              />
              <Text style={{ fontSize: 15, fontWeight: '700', color: theme.text, flex: 1 }}>{report.label}</Text>
            </View>
            <Text style={{ fontSize: 13, color: theme.textSecondary }}>{report.detail}</Text>
          </AdminPanel>
        ) : null}
      </AdminSection>

      <AdminSection
        title={`Money: needs someone${money.data ? ` (${needsSomeone.length})` : ''}`}
        subtitle="Withdrawal findings close by themselves once the withdrawal is paid out in Stripe."
      >
        {money.error ? <AdminErrorBanner message={`Couldn't check money findings: ${money.error}`} onRetry={load} /> : null}
        {money.data && needsSomeone.length === 0 ? <Quiet text="Nothing waiting for someone." /> : null}
        {needsSomeone.map((f) => (
          <FindingCard key={f.id} finding={f} onChanged={load} />
        ))}
      </AdminSection>

      {acknowledged.length > 0 ? (
        <AdminSection title={`Money: acknowledged, still open (${acknowledged.length})`}>
          {acknowledged.map((f) => (
            <FindingCard key={f.id} finding={f} onChanged={load} />
          ))}
        </AdminSection>
      ) : null}

      {knownBacklog.length > 0 ? (
        <AdminSection title={`Money: known backlog (${knownBacklog.length})`} subtitle="Info-level: already decided, kept visible.">
          {knownBacklog.map((f) => (
            <FindingCard key={f.id} finding={f} onChanged={load} />
          ))}
        </AdminSection>
      ) : null}

      <AdminSection
        title={`Listing problems${listing.data ? ` (${listing.data.length})` : ''}`}
        subtitle="Bounties we can't match to nearby helpers. Not money."
      >
        {listing.error ? <AdminErrorBanner message={`Couldn't check listing problems: ${listing.error}`} onRetry={load} /> : null}
        {listing.data && listing.data.length === 0 ? <Quiet text="No listing problems." /> : null}
        {(listing.data ?? []).map((f) => (
          <FindingCard key={f.id} finding={f} onChanged={load} />
        ))}
      </AdminSection>

      <AdminSection title="Recently resolved">
        {resolved.error ? <AdminErrorBanner message={`Couldn't check resolved findings: ${resolved.error}`} onRetry={load} /> : null}
        {resolved.data && resolved.data.length === 0 ? <Quiet text="None yet." /> : null}
        {(resolved.data ?? []).map((f) => (
          <AdminPanel key={f.id} style={{ gap: 2 }}>
            <Text style={{ fontSize: 13, fontWeight: '700', color: theme.text }}>{findingTitle(f.findingType)}</Text>
            <Text style={{ fontSize: 12, color: theme.textSecondary }}>
              {f.autoResolvedAt ? 'Closed automatically' : 'Resolved by an admin'} · {formatDateTime(f.resolvedAt)}
            </Text>
            {f.resolution ? (
              <Text style={{ fontSize: 12, color: theme.textSecondary }} numberOfLines={3}>
                {f.resolution}
              </Text>
            ) : null}
          </AdminPanel>
        ))}
      </AdminSection>
    </>
  );
}

function Quiet({ text }: { text: string }) {
  const { theme } = useAppTheme();
  return (
    <AdminPanel>
      <Text style={{ color: theme.textSecondary, fontSize: 14 }}>{text}</Text>
    </AdminPanel>
  );
}

function FindingCard({ finding, onChanged }: { finding: ReconciliationFinding; onChanged: () => void }) {
  const { theme } = useAppTheme();
  const [resolving, setResolving] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<'ack' | 'resolve' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (kind: 'ack' | 'resolve', action: () => Promise<unknown>) => {
    setBusy(kind);
    setError(null);
    try {
      await action();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const tone = finding.severity === 'critical' ? 'error' : finding.severity === 'warning' ? 'warning' : 'neutral';
  const tx = (finding.details.transactionId ?? finding.details.transaction_id) as string | undefined;
  const payout = finding.details.payoutId as string | undefined;
  const bounty = (finding.details.bountyId ?? finding.details.bounty_id) as string | undefined;

  return (
    <AdminPanel style={{ gap: theme.spacing.sm }}>
      <View style={styles.inline}>
        <Text style={{ fontSize: 15, fontWeight: '700', color: theme.text, flex: 1 }}>{findingTitle(finding.findingType)}</Text>
        <AdminBadge label={finding.severity} tone={tone} />
      </View>
      <Text style={{ fontSize: 11, color: theme.textDisabled }} accessibilityLabel={`Database type ${finding.findingType}`}>
        {finding.findingType}
        {tx ? ` · withdrawal ${shortId(tx)}` : ''}
        {payout ? ` · ${payout}` : ''}
        {bounty ? ` · bounty ${shortId(bounty)}` : ''}
        {finding.userId ? ` · user ${shortId(finding.userId)}` : ''}
      </Text>
      <Text style={{ fontSize: 11, color: theme.textSecondary }}>
        First seen {formatDateTime(finding.firstSeenAt)} · last seen {formatDateTime(finding.lastSeenAt)}
        {finding.occurrenceCount > 1 ? ` · seen ${finding.occurrenceCount}×` : ''}
        {finding.acknowledgedAt ? ` · acknowledged ${formatDateTime(finding.acknowledgedAt)}` : ''}
      </Text>
      {finding.acknowledgeNote ? (
        <Text style={{ fontSize: 12, color: theme.textSecondary }}>Note: {finding.acknowledgeNote}</Text>
      ) : null}
      {typeof finding.details.note === 'string' ? (
        <Text style={{ fontSize: 12, color: theme.textSecondary }} numberOfLines={3}>
          {finding.details.note}
        </Text>
      ) : null}

      {error ? <Text style={{ fontSize: 12, color: theme.error }}>{error}</Text> : null}

      {resolving ? (
        <View style={{ gap: theme.spacing.sm }}>
          <TextInput
            value={note}
            onChangeText={setNote}
            placeholder="What was done? (required)"
            placeholderTextColor={theme.textDisabled}
            multiline
            accessibilityLabel="Resolution note"
            style={{
              minHeight: 64,
              borderWidth: 1,
              borderColor: theme.border,
              borderRadius: theme.radius.md,
              padding: theme.spacing.md,
              color: theme.text,
              fontSize: 14,
              textAlignVertical: 'top',
            }}
          />
          <View style={styles.buttons}>
            <AdminButton label="Cancel" variant="secondary" onPress={() => setResolving(false)} style={styles.button} />
            <AdminButton
              label="Resolve"
              disabled={note.trim().length === 0}
              loading={busy === 'resolve'}
              onPress={() => run('resolve', () => resolveFinding(finding.id, note.trim()))}
              style={styles.button}
            />
          </View>
        </View>
      ) : (
        <View style={styles.buttons}>
          {finding.acknowledgedAt ? null : (
            <AdminButton
              label="Acknowledge"
              variant="secondary"
              loading={busy === 'ack'}
              onPress={() => run('ack', () => acknowledgeFinding(finding.id))}
              accessibilityLabel={`Acknowledge ${findingTitle(finding.findingType)}; it stays open`}
              style={styles.button}
            />
          )}
          <AdminButton label="Resolve…" onPress={() => setResolving(true)} style={styles.button} />
        </View>
      )}
    </AdminPanel>
  );
}

const styles = StyleSheet.create({
  inline: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  buttons: { flexDirection: 'row', gap: 8 },
  button: { flex: 1 },
});
