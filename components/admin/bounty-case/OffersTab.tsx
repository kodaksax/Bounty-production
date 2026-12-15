// Offers (OPS-09 / OPS-17): who offered, their ID check, how far away, when,
// whether the poster ever opened it, when it expires and how it ended.
// Read-only: hiring runs through the poster's accept flow, never the console.
import { useRouter } from 'expo-router';
import React from 'react';
import { Text, View } from 'react-native';
import { useAppTheme } from '../../../hooks/use-app-theme';
import {
  OFFER_OUTCOME_LABELS,
  type AdminBountyCase,
  type CaseOffer,
  type OfferOutcome,
} from '../../../lib/admin/bountyCaseClient';
import { ROUTES } from '../../../lib/routes';
import { AdminBadge, AdminLinkRow, AdminPanel, formatDateTime, formatRelative, shortId } from '../AdminUI';
import { CouldntCheck, EmptyNote, IdCheckBadge, formatAge, hoursUntil } from './CaseParts';

function outcomeTone(o: OfferOutcome): React.ComponentProps<typeof AdminBadge>['tone'] {
  switch (o) {
    case 'hired':
      return 'success';
    case 'past_expiry_still_open':
      return 'warning';
    case 'waiting':
      return 'info';
    case 'declined_by_poster':
    case 'accepted_not_hired':
      return 'neutral';
    default:
      return 'cancelled';
  }
}

export function OffersTab({ caseFile }: { caseFile: AdminBountyCase }) {
  const { theme } = useAppTheme();
  const { offers, offerPolicy } = caseFile;
  if (offers === 'unavailable') return <CouldntCheck source="the offers" />;
  if (offers.length === 0) {
    return <EmptyNote text="Nobody has made an offer on this job yet." />;
  }
  const neverOpened = offers.filter((o) => !o.posterInteractedAt).length;
  return (
    <View>
      <Text style={{ fontSize: 13, color: theme.textSecondary, marginBottom: theme.spacing.md, lineHeight: 18 }}>
        {offers.length} offer{offers.length === 1 ? '' : 's'} · {neverOpened} never opened by the poster. Offers close
        {` ${offerPolicy.expiryHours}h`} after they are made, or {offerPolicy.interactedExpiryHours}h after the
        poster last opened them, if the poster doesn&apos;t answer.
      </Text>
      {offers.map((o) => (
        <OfferCard key={o.id} offer={o} />
      ))}
      <Text style={{ fontSize: 12, color: theme.textSecondary, textAlign: 'center', lineHeight: 18 }}>
        Read-only. Choosing an offer hires the helper, and the poster does that in the app.
      </Text>
    </View>
  );
}

function OfferCard({ offer: o }: { offer: CaseOffer }) {
  const { theme } = useAppTheme();
  const router = useRouter();
  const left = hoursUntil(o.expiresAt);
  const expiry =
    o.expiresAt == null
      ? o.status === 'pending'
        ? 'Never expires (made before offers could expire)'
        : null
      : left != null && left > 0
        ? `Expires in ${formatAge(left)} (${formatDateTime(o.expiresAt)})`
        : `Expiry passed ${formatAge(-(left ?? 0))} ago (${formatDateTime(o.expiresAt)})`;
  return (
    <AdminPanel>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12 }}>
        <Text style={{ flex: 1, fontSize: 16, fontWeight: '600', color: theme.text }}>
          {o.helperName ?? (o.helperId ? `Helper ${shortId(o.helperId)}` : 'No helper on this offer')}
        </Text>
        <AdminBadge label={OFFER_OUTCOME_LABELS[o.outcome]} tone={outcomeTone(o.outcome)} />
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: theme.spacing.sm }}>
        <IdCheckBadge state={o.idCheck} />
        {o.distanceMi != null ? (
          <AdminBadge label={`${o.distanceMi} mi away${o.isFar ? ' · far' : ''}`} tone={o.isFar ? 'warning' : 'neutral'} />
        ) : (
          <AdminBadge label="Distance unknown" tone="neutral" />
        )}
        {o.posterInteractedAt ? (
          <AdminBadge label={`Opened ${formatRelative(o.posterInteractedAt)}`} tone="info" icon="visibility" />
        ) : (
          <AdminBadge label="Never opened" tone="warning" icon="visibility-off" />
        )}
        {o.helperAccountStatus && o.helperAccountStatus !== 'active' ? (
          <AdminBadge label={o.helperAccountStatus} tone="error" />
        ) : null}
      </View>
      {o.message ? (
        <Text style={{ fontSize: 14, color: theme.textSecondary, lineHeight: 20, marginTop: theme.spacing.sm }}>
          {o.message}
        </Text>
      ) : null}
      <Text style={{ fontSize: 12, color: theme.textDisabled, marginTop: theme.spacing.md, lineHeight: 18 }}>
        Offered {formatDateTime(o.offeredAt)}
        {o.acceptedAt ? ` · Accepted ${formatDateTime(o.acceptedAt)}` : ''}
        {o.rejectedAt ? ` · Closed ${formatDateTime(o.rejectedAt)}` : ''}
        {expiry ? `\n${expiry}` : ''}
        {o.rejectionSource ? `\nRecorded reason: ${o.rejectionSource}` : ''}
      </Text>
      {o.helperId ? (
        <View style={{ marginTop: theme.spacing.sm }}>
          <AdminLinkRow
            icon="person"
            label="View helper"
            detail={shortId(o.helperId)}
            onPress={() => router.push(ROUTES.ADMIN.USER_DETAIL(o.helperId!) as never)}
            last
          />
        </View>
      ) : null}
    </AdminPanel>
  );
}
