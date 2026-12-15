// A job whose row is gone (hard-deleted), rebuilt read-only from what
// bounty_events still holds, instead of "Bounty not found" (audit A12).
// Offers, work and chat were removed with the row; money rows keep their
// amounts but lose the link to this job.
import { useRouter } from 'expo-router';
import React from 'react';
import { View } from 'react-native';
import { actorKindLabel, type AdminDeletedBountyCase } from '../../../lib/admin/bountyCaseClient';
import { ROUTES } from '../../../lib/routes';
import { AdminLinkRow, AdminPanel, AdminRow, AdminSection, formatDateTime, formatMoney, shortId } from '../AdminUI';
import { CaseNote } from './CaseParts';

export function DeletedBountyView({ caseFile }: { caseFile: AdminDeletedBountyCase }) {
  const router = useRouter();
  const { bounty: b, deletion } = caseFile;
  const who = deletion
    ? deletion.byPoster
      ? 'by the poster'
      : (actorKindLabel(deletion.actorKind) ?? 'actor not recorded')
    : null;
  return (
    <View>
      <CaseNote tone="info" icon="delete-outline">
        {`This job was permanently deleted${deletion ? ` on ${formatDateTime(deletion.at)}` : ''}${
          who ? `, ${who}` : ''
        }. What follows is rebuilt from its event history and is read-only. Offers, work and chat were removed with it.`}
      </CaseNote>
      <AdminSection title="What we still know">
        <AdminPanel>
          <AdminRow label="Title" value={b.title ?? 'Not recorded'} icon="title" />
          <AdminRow label="Amount" value={b.isForHonor ? 'For honor' : formatMoney(b.amount)} icon="attach-money" />
          {b.category ? <AdminRow label="Category" value={b.category} icon="label" /> : null}
          <AdminRow label="Posted" value={formatDateTime(b.createdAt)} icon="event" />
          <AdminRow label="Last status" value={b.lastStatus?.replace(/_/g, ' ') ?? 'Not recorded'} icon="flag" />
          <AdminRow label="Offers made" value={caseFile.offerCount} icon="how-to-reg" />
          <AdminRow label="Events on record" value={caseFile.eventCount} icon="timeline" />
          {b.isTest ? <AdminRow label="Test job" value="Yes" icon="science" /> : null}
          <AdminRow label="Bounty ID" value={b.id} icon="tag" mono last />
        </AdminPanel>
      </AdminSection>
      <AdminSection title="People">
        <AdminPanel style={{ paddingVertical: 0 }}>
          <AdminLinkRow
            icon="person"
            label={caseFile.posterName ?? (b.posterId ? `Poster ${shortId(b.posterId)}` : 'Poster not recorded')}
            detail={b.posterId ? `Poster · ${shortId(b.posterId)}` : undefined}
            onPress={() => b.posterId && router.push(ROUTES.ADMIN.USER_DETAIL(b.posterId) as never)}
            disabled={!b.posterId}
            disabledHint="No poster is on record"
          />
          <AdminLinkRow
            icon="handyman"
            label={b.acceptedBy ? `Helper ${shortId(b.acceptedBy)}` : 'No helper hired'}
            onPress={() => b.acceptedBy && router.push(ROUTES.ADMIN.USER_DETAIL(b.acceptedBy) as never)}
            disabled={!b.acceptedBy}
            disabledHint="Nobody was hired"
            last
          />
        </AdminPanel>
      </AdminSection>
    </View>
  );
}
