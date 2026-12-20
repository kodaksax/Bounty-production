/**
 * The job's street address, for the helper on their way to it (#1172): tap it
 * to open it in a maps app, or copy it. It was plain text that couldn't be
 * tapped, selected or copied, so it had to be typed into a maps app by hand.
 *
 * Only for the exact address. A "City, ST" label isn't somewhere to go.
 */
import { MaterialIcons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import * as React from 'react';
import { useMemo } from 'react';
import { Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import { FOCUS, type PosterPalette } from '../../lib/themes/poster-palette';
import { showToast } from '../../lib/toast';
import { openInMaps } from '../../lib/utils/open-in-maps';

interface JobAddressProps {
  /** The whole line, apartment and all: what is shown and copied. */
  address: string;
  /** The street address alone. An apartment number can send a map search astray. */
  street?: string | null;
}

export function JobAddress({ address, street }: JobAddressProps) {
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  const s = useMemo(() => makeStyles(p), [p]);

  const open = async () => {
    if (!(await openInMaps(street?.trim() || address))) {
      showToast({ message: "Couldn't open a maps app. You can copy the address instead.", tone: 'error' });
    }
  };

  const copy = async () => {
    try {
      await Clipboard.setStringAsync(address);
      showToast({ message: 'Address copied', tone: 'success' });
    } catch {
      showToast({ message: "Couldn't copy the address. Please try again.", tone: 'error' });
    }
  };

  return (
    <View style={s.row} testID="job-address">
      <MaterialIcons name="location-on" size={20} color={p.gt} style={s.pin} />
      <Pressable
        onPress={() => void open()}
        onLongPress={() => void copy()}
        style={({ pressed }) => [s.address, pressed && s.pressed]}
        accessibilityRole="link"
        accessibilityLabel={address}
        accessibilityHint="Opens it in your maps app"
        testID="job-address-open"
      >
        <Text style={s.text}>{address}</Text>
        <Text style={s.link}>Open in Maps</Text>
      </Pressable>
      <TouchableOpacity
        onPress={() => void copy()}
        style={s.copy}
        accessibilityRole="button"
        accessibilityLabel="Copy the address"
        testID="job-address-copy"
      >
        <MaterialIcons name="content-copy" size={18} color={p.gt} />
        <Text style={s.link}>Copy</Text>
      </TouchableOpacity>
    </View>
  );
}

function makeStyles(p: PosterPalette) {
  return StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, width: '100%' },
    // Level with the first line of the address.
    pin: { marginTop: 12 },
    address: { flex: 1, minHeight: FOCUS.minTouch, justifyContent: 'center', paddingVertical: 10, gap: 2 },
    pressed: { opacity: 0.7 },
    text: { color: p.ink, fontSize: 16, lineHeight: 23 },
    link: { color: p.gt, fontSize: 15, fontWeight: '700' },
    copy: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: FOCUS.minTouch, paddingHorizontal: 8 },
  });
}
