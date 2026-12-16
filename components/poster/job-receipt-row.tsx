/** "You paid $60 on December 12 · Share receipt", on a finished job (#1241). */
import { MaterialIcons } from '@expo/vector-icons';
import * as React from 'react';
import { useMemo } from 'react';
import { Share, StyleSheet, Text, View } from 'react-native';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { PosterPalette } from '../../lib/themes/poster-palette';
import { showToast } from '../../lib/toast';
import { receiptLine, receiptText, type JobReceipt } from '../../lib/utils/job-receipt';
import { PosterButton } from './poster-button';

export function JobReceiptRow({ receipt }: { receipt: JobReceipt }) {
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  const s = useMemo(() => makeStyles(p), [p]);

  const share = async () => {
    try {
      await Share.share({ title: `Receipt: ${receipt.title}`, message: receiptText(receipt) });
    } catch {
      showToast({ message: "Couldn't open the receipt. Please try again.", tone: 'error' });
    }
  };

  return (
    <View style={s.row} testID="job-receipt">
      <MaterialIcons name="receipt-long" size={22} color={p.gt} />
      <Text style={s.text}>{receiptLine(receipt)}</Text>
      <PosterButton kind="text" label="Share receipt" onPress={() => void share()} testID="job-receipt-share" />
    </View>
  );
}

function makeStyles(p: PosterPalette) {
  return StyleSheet.create({
    // The button drops to its own line at large text sizes.
    row: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      columnGap: 10,
      paddingVertical: 6,
      paddingHorizontal: 14,
      borderRadius: 14,
      backgroundColor: p.card,
    },
    text: { flexGrow: 1, flexShrink: 1, color: p.ink, fontSize: 16, lineHeight: 23 },
  });
}
