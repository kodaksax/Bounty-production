// The case file's header: where the job is (the app's stage), who it is
// waiting on and since when, the money state and how it is paid (OPS-09).
import React, { type ReactNode } from 'react';
import { Text, View } from 'react-native';
import { useAppTheme } from '../../../hooks/use-app-theme';
import {
  CLASS_LABELS,
  PAYMENT_TYPE_LABELS,
  stageLabel,
  waitingOnLabel,
  type AdminBountyCase,
} from '../../../lib/admin/bountyCaseClient';
import { escrowHoldReasonLabel, financialStatusMeta } from '../../../lib/admin/commandCenterClient';
import { AdminBadge, formatDateTime, formatMoney, withAlpha } from '../AdminUI';
import { formatAge } from './CaseParts';

/** `footer` sits inside the header box: the case file puts the nudge row there. */
export function CaseHeader({
  caseFile,
  footer,
}: {
  caseFile: AdminBountyCase | 'failed' | null;
  footer?: ReactNode;
}) {
  const { theme } = useAppTheme();

  if (caseFile === null) {
    return (
      <View style={{ marginBottom: theme.spacing.lg }}>
        <Text style={{ fontSize: 13, color: theme.textSecondary }}>Checking where this job is…</Text>
        {footer}
      </View>
    );
  }
  if (caseFile === 'failed') {
    return (
      <View style={{ marginBottom: theme.spacing.lg }}>
        <Text style={{ fontSize: 13, color: theme.warning }}>
          Couldn&apos;t check the stage, offers or money for this job.
        </Text>
        {footer}
      </View>
    );
  }

  const { stage, money } = caseFile;
  const age = formatAge(stage.hours);
  const tone =
    stage.waitingOn === 'admin'
      ? theme.error
      : stage.waitingOn === 'poster' || stage.waitingOn === 'helper'
        ? theme.warning
        : theme.primary;

  return (
    <View
      style={{
        borderRadius: theme.radius.lg,
        borderWidth: 1,
        borderColor: withAlpha(tone, 0.4),
        backgroundColor: withAlpha(tone, 0.08),
        padding: theme.spacing.lg,
        marginBottom: theme.spacing.lg,
        gap: 6,
      }}
      accessibilityLabel={`${stageLabel(stage.key)}. ${waitingOnLabel(stage.waitingOn)}${age ? ` for ${age}` : ''}.`}
    >
      <Text style={{ fontSize: 11, color: theme.textSecondary, letterSpacing: 0.4 }}>STAGE</Text>
      <Text style={{ fontSize: 20, fontWeight: '700', color: theme.text }}>{stageLabel(stage.key)}</Text>
      <Text style={{ fontSize: 14, color: tone, fontWeight: '600' }}>
        {waitingOnLabel(stage.waitingOn)}
        {stage.waitingOn !== 'nobody' && age ? ` · ${age}` : ''}
      </Text>
      {stage.since ? (
        <Text style={{ fontSize: 12, color: theme.textSecondary }}>Since {formatDateTime(stage.since)}</Text>
      ) : null}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
        <AdminBadge
          label={PAYMENT_TYPE_LABELS[caseFile.paymentType]}
          tone="info"
          icon={caseFile.paymentType === 'honor' ? 'favorite' : 'payments'}
        />
        {money === 'unavailable' ? (
          <AdminBadge label="Couldn't check money" tone="warning" icon="help-outline" />
        ) : money ? (
          <>
            <AdminBadge
              label={financialStatusMeta(money.financialStatus).label}
              tone={financialStatusMeta(money.financialStatus).tone}
            />
            {money.holdReason ? (
              <AdminBadge
                label={`${formatMoney(money.held)} held · ${escrowHoldReasonLabel(money.holdReason)}`}
                tone="warning"
                icon="lock-outline"
              />
            ) : null}
            {money.fee > 0 ? <AdminBadge label={`Fee ${formatMoney(money.fee)}`} tone="neutral" /> : null}
          </>
        ) : null}
        <AdminBadge
          label={CLASS_LABELS[caseFile.bountyClass]}
          tone={caseFile.bountyClass === 'external' ? 'brand' : 'neutral'}
        />
      </View>
      {footer}
    </View>
  );
}
