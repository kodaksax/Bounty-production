// Timeline: every recorded event, oldest first, with its provenance chip
// (AdminEventRow) and, for status changes, who really made it (OPS-07: the
// status trigger now records actor_kind; older rows have none and say so).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { useAppTheme } from '../../../hooks/use-app-theme';
import { actorKindLabel } from '../../../lib/admin/bountyCaseClient';
import { commandCenterClient } from '../../../lib/admin/commandCenterClient';
import type { AdminLedgerEvent } from '../../../lib/types-admin';
import { AdminEventRow } from '../AdminEventRow';
import { AdminEmpty, AdminError, AdminLoading, AdminPanel } from '../AdminUI';

const STATUS_EVENTS = /^bounty\.(status_changed|cancelled|completed|in_progress|hard_deleted)$/;

export function TimelineTab({ bountyId }: { bountyId: string }) {
  const { theme } = useAppTheme();
  const [events, setEvents] = useState<AdminLedgerEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setError(null);
    try {
      const rows = await commandCenterClient.fetchBountyTimeline(bountyId);
      if (mine === seq.current) setEvents(rows);
    } catch (err) {
      if (mine === seq.current) setError(err instanceof Error ? err.message : 'The read failed');
    }
  }, [bountyId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (error && !events) {
    return (
      <AdminError
        title="Couldn't check the timeline"
        message="The event ledger for this job could not be read."
        detail={error}
        onRetry={() => void load()}
      />
    );
  }
  if (!events) return <AdminLoading label="Reading the event ledger…" />;
  if (events.length === 0) {
    return (
      <AdminEmpty
        icon="timeline"
        title="No events recorded"
        description="Nothing has been written to the event ledger for this job."
      />
    );
  }

  return (
    <View>
      <AdminPanel style={{ paddingVertical: 0 }}>
        {events.map((event, index) => {
          const who = STATUS_EVENTS.test(event.eventType)
            ? (actorKindLabel(event.metadata?.actor_kind) ?? 'actor not recorded (before 11 Dec 2026)')
            : null;
          return (
            <View key={event.id}>
              <AdminEventRow event={event} showBounty={false} last={index === events.length - 1 && !who} />
              {who ? (
                <Text
                  style={{
                    fontSize: 12,
                    color: theme.textSecondary,
                    paddingLeft: 40,
                    paddingBottom: theme.spacing.sm,
                    marginTop: -4,
                  }}
                >
                  Status change {who}
                  {event.metadata?.actor_via ? ` (${String(event.metadata.actor_via)})` : ''}
                </Text>
              ) : null}
            </View>
          );
        })}
      </AdminPanel>
      <Text style={{ fontSize: 12, color: theme.textSecondary, marginTop: theme.spacing.sm, lineHeight: 18 }}>
        {events.length} event{events.length === 1 ? '' : 's'}, oldest first.
      </Text>
    </View>
  );
}
