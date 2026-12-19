// Work: what the helper sent (proof parsed by normalizeProofItems, OPS-03) and
// any request to cancel, with its reason. Read-only: approving work releases
// money through the poster's completion flow.
import { MaterialIcons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React, { useCallback } from 'react';
import { Linking, Text, TouchableOpacity, View } from 'react-native';
import { useAppTheme } from '../../../hooks/use-app-theme';
import type { AdminBountyCase, CaseCancellation, CaseSubmission } from '../../../lib/admin/bountyCaseClient';
import { ROUTES } from '../../../lib/routes';
import { mediaLink } from '../../../lib/services/private-media';
import { AdminBadge, AdminLinkRow, AdminPanel, AdminSection, formatDateTime, formatMoney, shortId } from '../AdminUI';
import { CouldntCheck, EmptyNote, SmallLabel } from './CaseParts';

function submissionTone(status: string): React.ComponentProps<typeof AdminBadge>['tone'] {
  switch (status) {
    case 'approved':
    case 'accepted':
      return 'success';
    case 'rejected':
      return 'error';
    case 'revision_requested':
      return 'warning';
    case 'pending':
    case 'submitted':
      return 'info';
    default:
      return 'neutral';
  }
}

const SUBMISSION_LABELS: Record<string, string> = {
  pending: 'Waiting for the poster',
  approved: 'Approved',
  rejected: 'Rejected',
  revision_requested: 'Change requested',
};

export function WorkTab({ caseFile }: { caseFile: AdminBountyCase }) {
  const { work, cancellations } = caseFile;
  return (
    <View>
      <AdminSection title="Requests to cancel">
        {cancellations === 'unavailable' ? (
          <CouldntCheck source="requests to cancel" />
        ) : cancellations.length === 0 ? (
          <EmptyNote text="Nobody has asked to cancel this job." />
        ) : (
          cancellations.map((c) => <CancellationCard key={c.id} c={c} />)
        )}
      </AdminSection>
      <AdminSection title="Work sent">
        {work === 'unavailable' ? (
          <CouldntCheck source="the work the helper sent" />
        ) : work.length === 0 ? (
          <EmptyNote text="The helper has not sent their work for this job yet." />
        ) : (
          work.map((s) => <SubmissionCard key={s.id} s={s} />)
        )}
      </AdminSection>
    </View>
  );
}

function CancellationCard({ c }: { c: CaseCancellation }) {
  const { theme } = useAppTheme();
  const who = c.requesterType === 'hunter' ? 'The helper' : c.requesterType === 'poster' ? 'The poster' : 'Someone';
  return (
    <AdminPanel>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12 }}>
        <Text style={{ flex: 1, fontSize: 15, fontWeight: '600', color: theme.text }}>
          {who}
          {c.requesterName ? ` (@${c.requesterName})` : ''} asked to cancel
        </Text>
        <AdminBadge label={c.status} tone={c.status === 'pending' ? 'warning' : 'neutral'} />
      </View>
      <Text style={{ fontSize: 14, color: c.reason ? theme.text : theme.textDisabled, marginTop: 6, lineHeight: 20 }}>
        {c.reason ? `“${c.reason}”` : 'No reason was given.'}
      </Text>
      <Text style={{ fontSize: 12, color: theme.textDisabled, marginTop: theme.spacing.sm, lineHeight: 18 }}>
        Asked {formatDateTime(c.requestedAt)}
        {c.refundAmount != null ? ` · Refund offered ${formatMoney(c.refundAmount)}` : ''}
        {c.refundPercentage != null ? ` (${c.refundPercentage}%)` : ''}
        {c.resolvedAt ? ` · Settled ${formatDateTime(c.resolvedAt)}` : ''}
      </Text>
      {c.responseMessage ? (
        <Text style={{ fontSize: 13, color: theme.textSecondary, marginTop: 6, lineHeight: 18 }}>
          Answer: {c.responseMessage}
        </Text>
      ) : null}
    </AdminPanel>
  );
}

function SubmissionCard({ s }: { s: CaseSubmission }) {
  const { theme } = useAppTheme();
  const router = useRouter();
  const openProof = useCallback(async (url?: string) => {
    if (!url) return;
    try {
      // Proof is private: ask for a link that opens now (the stored one lasts a week).
      const link = await mediaLink(url).catch(() => url);
      if (await Linking.canOpenURL(link)) await Linking.openURL(link);
    } catch {
      /* An unopenable proof address is not worth interrupting the operator over. */
    }
  }, []);
  return (
    <AdminPanel>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12 }}>
        <Text style={{ flex: 1, fontSize: 16, fontWeight: '600', color: theme.text }}>
          {s.helperName ?? (s.helperId ? `Helper ${shortId(s.helperId)}` : 'Helper unknown')}
        </Text>
        <AdminBadge label={SUBMISSION_LABELS[s.status] ?? s.status} tone={submissionTone(s.status)} />
      </View>
      <Text style={{ fontSize: 12, color: theme.textDisabled, marginTop: 4, lineHeight: 18 }}>
        Sent {formatDateTime(s.submittedAt)}
        {s.reviewedAt ? ` · Answered ${formatDateTime(s.reviewedAt)}` : ' · Not answered yet'}
        {s.revisionCount > 0 ? ` · ${s.revisionCount} change${s.revisionCount === 1 ? '' : 's'} asked` : ''}
        {s.reviewEscalatedAt ? ` · Handed to us ${formatDateTime(s.reviewEscalatedAt)}` : ''}
      </Text>
      {s.message ? (
        <Text style={{ fontSize: 14, color: theme.text, lineHeight: 20, marginTop: theme.spacing.md }}>{s.message}</Text>
      ) : null}
      <SmallLabel>{`Proof (${s.proofItems.length})`}</SmallLabel>
      {s.proofItems.length === 0 ? (
        <Text style={{ fontSize: 13, color: theme.textDisabled, fontStyle: 'italic', marginTop: 4 }}>
          No photos or files were sent with this work.
        </Text>
      ) : (
        s.proofItems.map((proof, index) => (
          <TouchableOpacity
            key={`${s.id}-proof-${index}`}
            onPress={() => openProof(proof.url)}
            disabled={!proof.url}
            accessibilityRole={proof.url ? 'link' : 'text'}
            accessibilityLabel={proof.notUploaded ? `${proof.label}, not uploaded` : proof.label}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: theme.spacing.sm, opacity: proof.url ? 1 : 0.6 }}
          >
            <MaterialIcons
              name={proof.url ? 'attachment' : 'insert-drive-file'}
              size={16}
              color={proof.url ? theme.primary : theme.textDisabled}
            />
            <Text style={{ flex: 1, fontSize: 13, color: proof.url ? theme.primary : theme.textSecondary }} numberOfLines={1}>
              {proof.label}
            </Text>
            {proof.notUploaded ? <Text style={{ fontSize: 12, color: theme.warning }}>not uploaded</Text> : null}
          </TouchableOpacity>
        ))
      )}
      {s.posterFeedback ? (
        <View
          style={{
            marginTop: theme.spacing.lg,
            padding: theme.spacing.md,
            borderRadius: theme.radius.md,
            backgroundColor: theme.surfaceSecondary,
          }}
        >
          <Text style={{ fontSize: 12, fontWeight: '700', color: theme.textSecondary }}>WHAT THE POSTER SAID</Text>
          <Text style={{ fontSize: 14, color: theme.text, marginTop: 4, lineHeight: 20 }}>{s.posterFeedback}</Text>
        </View>
      ) : null}
      {s.helperId ? (
        <View style={{ marginTop: theme.spacing.sm }}>
          <AdminLinkRow
            icon="person"
            label="View helper"
            detail={shortId(s.helperId)}
            onPress={() => router.push(ROUTES.ADMIN.USER_DETAIL(s.helperId!) as never)}
            last
          />
        </View>
      ) : null}
    </AdminPanel>
  );
}
