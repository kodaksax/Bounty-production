/**
 * A finished call in the job chat: "You called Maria · 4 min",
 * "Missed call from Maria" with Call back. Centered, like the chat's other
 * system lines. Built from call_sessions, never from a message.
 */
import * as React from 'react';
import { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { PosterPalette } from '../../lib/themes/poster-palette';
import { PosterButton } from '../poster/poster-button';

export function CallTimelineCard({
  text,
  missed,
  time,
  onCallBack,
  testID,
}: {
  text: string;
  missed: boolean;
  /** Already formatted, e.g. "3:42 PM". */
  time?: string | null;
  onCallBack?: () => void;
  testID?: string;
}) {
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  const s = useMemo(() => makeStyles(p), [p]);
  return (
    <View style={s.wrap} testID={testID ?? 'call-timeline-card'}>
      <View style={[s.pill, missed ? s.pillMissed : null]} accessible accessibilityLabel={time ? `${text}, ${time}` : text}>
        <MaterialIcons name={missed ? 'phone-missed' : 'call'} size={18} color={missed ? p.et : p.ink2} />
        <Text style={[s.text, missed ? s.textMissed : null]}>{text}</Text>
        {time ? <Text style={s.time}>{time}</Text> : null}
      </View>
      {missed && onCallBack ? (
        <PosterButton kind="text" icon="phone" label="Call back" onPress={onCallBack} testID="call-timeline-call-back" />
      ) : null}
    </View>
  );
}

function makeStyles(p: PosterPalette) {
  return StyleSheet.create({
    wrap: { alignItems: 'center', marginVertical: 8, paddingHorizontal: 16, gap: 2 },
    pill: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      justifyContent: 'center',
      gap: 6,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 16,
      backgroundColor: p.chip,
    },
    pillMissed: { backgroundColor: p.etint },
    text: { color: p.ink, fontSize: 15, fontWeight: '600' },
    textMissed: { color: p.et },
    time: { color: p.ink2, fontSize: 13 },
  });
}
