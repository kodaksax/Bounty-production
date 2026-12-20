/**
 * Under an empty feed: will they hear when work turns up, and if not, the one
 * thing missing (#1199). A quiet feed used to offer only "search wider" or
 * "post one yourself", with no reason to come back.
 *
 * It promises nothing it can't keep: no line at all until the answer is known
 * (hooks/useNearbyAlerts.ts).
 */
import { MaterialIcons } from '@expo/vector-icons';
import * as React from 'react';
import { useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useNearbyAlerts, type NearbyAlerts } from '../hooks/useNearbyAlerts';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { PosterPalette } from '../lib/themes/poster-palette';
import { showToast } from '../lib/toast';
import { PosterButton } from './poster/poster-button';
import { ZipLocationModal } from './zip-location-modal';

const WORDS: Record<NonNullable<NearbyAlerts>, { text: string; action: string | null }> = {
  on: { text: "We'll tell you when someone near you posts a bounty.", action: null },
  needs_area: { text: 'Tell us where you are, and we can let you know when someone nearby posts a bounty.', action: 'Add my ZIP code' },
  needs_push: { text: 'We can tell you when someone near you posts a bounty.', action: 'Turn on notifications' },
  push_blocked: {
    text: 'Notifications are off for Bounty on this phone, so you would miss new bounties near you.',
    action: 'Open settings',
  },
};

export function NearbyAlertsNote({ userId }: { userId: string | null | undefined }) {
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme.poster), [theme.poster]);
  const { alerts, check, turnOn } = useNearbyAlerts(userId);
  const [askingZip, setAskingZip] = useState(false);
  if (!alerts || !userId) return null;
  const { text, action } = WORDS[alerts];

  const act = async () => {
    if (alerts === 'needs_area') {
      setAskingZip(true);
      return;
    }
    try {
      await turnOn();
    } catch {
      showToast({ message: "Couldn't open that. You can turn on notifications in your phone's settings.", tone: 'error' });
    }
  };

  return (
    <View style={s.note} testID="nearby-alerts">
      <View style={s.line}>
        <MaterialIcons name={alerts === 'on' ? 'notifications-active' : 'notifications-none'} size={22} color={theme.poster.gt} />
        <Text style={s.text}>{text}</Text>
      </View>
      {action ? <PosterButton kind="secondary" label={action} onPress={() => void act()} testID="nearby-alerts-action" /> : null}
      <ZipLocationModal
        visible={askingZip}
        userId={userId}
        reason="alerts"
        onCancel={() => setAskingZip(false)}
        onSaved={() => {
          setAskingZip(false);
          void check();
        }}
      />
    </View>
  );
}

function makeStyles(p: PosterPalette) {
  return StyleSheet.create({
    note: { width: '100%', gap: 12, marginTop: 20, padding: 16, borderRadius: 18, backgroundColor: p.card },
    line: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
    text: { flex: 1, color: p.ink, fontSize: 16, lineHeight: 23 },
  });
}
