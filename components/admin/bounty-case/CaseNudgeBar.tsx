// The case file's nudge row (OPS-03): one button per person on the job, the
// last nudge to each and what happened to it. Reads admin_nudge_options, so a
// button is only live when a reminder fits the job right now; the reason is
// shown when none does. A failed read says so instead of hiding the buttons.
import React, { useCallback, useEffect, useState } from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import { useAppTheme } from '../../../hooks/use-app-theme';
import { nudgeClient, type NudgeOptions } from '../../../lib/admin/nudgeClient';
import { LastNudgeLine, NudgeButton, useNudgeFlow } from '../Nudge';

type Load = { state: 'loading' } | { state: 'failed' } | { state: 'ok'; data: NudgeOptions };

export function CaseNudgeBar({ bountyId }: { bountyId: string }) {
  const { theme } = useAppTheme();
  const nudge = useNudgeFlow();
  const [load, setLoad] = useState<Load>({ state: 'loading' });

  const fetchOptions = useCallback(async () => {
    try {
      setLoad({ state: 'ok', data: await nudgeClient.fetchOptions(bountyId) });
    } catch {
      setLoad({ state: 'failed' });
    }
  }, [bountyId]);

  useEffect(() => {
    void fetchOptions();
  }, [fetchOptions]);

  const muted = { fontSize: 12, color: theme.textSecondary, lineHeight: 17 } as const;

  if (load.state === 'loading') return <Text style={muted}>Checking reminders…</Text>;
  if (load.state === 'failed') {
    return (
      <TouchableOpacity onPress={() => void fetchOptions()} accessibilityRole="button">
        <Text style={[muted, { color: theme.warning }]}>Couldn&apos;t check reminders for this job. Tap to retry.</Text>
      </TouchableOpacity>
    );
  }

  const { people, options, recent } = load.data;
  if (people.length === 0) return <Text style={muted}>Nobody on this job can be nudged.</Text>;

  return (
    <View style={{ gap: 6, marginTop: 8 }}>
      {people.map((p) => {
        const last = recent.find((r) => r.userId === p.userId) ?? null;
        const fits = options.some((o) => o.userId === p.userId && o.eligible);
        return (
          <View key={p.userId} style={{ gap: 4 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <NudgeButton
                role={p.role}
                last={last}
                disabled={!fits}
                onPress={async () => {
                  const sent = await nudge({
                    bountyId,
                    userId: p.userId,
                    role: p.role,
                    note: 'From the case file',
                  });
                  if (sent) await fetchOptions();
                }}
              />
              {!fits ? (
                <Text style={[muted, { flexShrink: 1 }]}>No reminder fits the {p.role} right now.</Text>
              ) : null}
            </View>
            {last ? <LastNudgeLine record={last} /> : null}
          </View>
        );
      })}
    </View>
  );
}
