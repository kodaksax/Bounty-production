import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import React, { useMemo, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { calculateHunterEarnings, effectiveFeePercent } from '../../lib/constants/fees';
import { formatJobAmount } from '../../lib/my-jobs/format';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import { formatCents, type TakeHome } from '../../lib/utils/hunter-stage-copy';
import { LiveText } from '../ui/live-motion';
import { makeDetailStyles } from './styles';

/**
 * The number a helper decides on: "You get $27.60", with "of $30 · 8% fee"
 * under it. A tap opens the three-row split and how the money reaches them.
 *
 * The split is calculateHunterEarnings' (the fee the server deducts) and the
 * words are describeTakeHome's, the same as the public page and offer sheet.
 * `takeHome` is null on the poster's own job and on honor jobs.
 */
export function RewardSummary({
  amount,
  isForHonor,
  takeHome,
  showHowPaid,
}: {
  amount: number;
  isForHonor: boolean;
  takeHome: TakeHome | null;
  /** False until every read the sentence depends on (the poster's name) has returned. */
  showHowPaid: boolean;
}) {
  const { theme } = useAppThemeContext();
  const d = useMemo(() => makeDetailStyles(theme), [theme]);
  const [open, setOpen] = useState(false);

  if (isForHonor) {
    return (
      <View style={styles.wrap}>
        <Text style={[d.title, { color: theme.primaryLight }]}>♥ For Honor</Text>
        <Text style={d.meta}>Unpaid, so there’s no fee.</Text>
      </View>
    );
  }

  if (!takeHome) {
    return (
      <View style={[styles.wrap, styles.baseline]}>
        <LiveText style={d.amount}>{formatJobAmount(amount)}</LiveText>
        <Text style={d.body}>reward</Text>
      </View>
    );
  }

  const split = calculateHunterEarnings(amount);
  const net = formatCents(split.net);
  const fee = `${effectiveFeePercent(split.gross, split.fee)}%`;
  const price = formatJobAmount(amount);

  return (
    <View style={styles.wrap}>
      <TouchableOpacity
        onPress={() => setOpen((v) => !v)}
        accessibilityRole="button"
        accessibilityLabel={`You get ${net} of ${price}, after Bounty's ${fee} fee`}
        accessibilityHint="Shows how you get paid"
        accessibilityState={{ expanded: open }}
        testID="detail-take-home-toggle"
      >
        <View style={styles.baseline}>
          <Text style={d.strong}>You get</Text>
          <LiveText style={d.amount} testID="detail-take-home-net">
            {net}
          </LiveText>
        </View>
        <View style={[d.row, styles.feeLine]}>
          <LiveText style={d.meta}>{`of ${price} · ${fee} fee`}</LiveText>
          <MaterialIcons name="info-outline" size={17} color={theme.textSecondary} />
        </View>
      </TouchableOpacity>
      {open && (
        <View style={styles.breakdown} testID="detail-take-home">
          <View testID="detail-take-home-rows">
            {takeHome.rows.map((row) => (
              <View key={row.label} style={styles.splitRow} accessible>
                <Text style={[d.meta, styles.splitText, { color: theme.text }, row.strong && styles.strong]}>
                  {row.label}
                </Text>
                <Text style={[d.meta, styles.splitValue, { color: theme.text }, row.strong && styles.strong]}>
                  {row.value}
                </Text>
              </View>
            ))}
          </View>
          {showHowPaid && !!takeHome.howPaid && (
            <Text style={[d.meta, styles.howPaid]} testID="detail-take-home-how-paid">
              {takeHome.howPaid}
            </Text>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { marginTop: 8 },
  baseline: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 7 },
  feeLine: { gap: 5 },
  breakdown: { paddingTop: 10 },
  splitRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12, paddingVertical: 3 },
  splitText: { flexShrink: 1 },
  splitValue: { fontVariant: ['tabular-nums'] },
  strong: { fontWeight: '700' },
  howPaid: { marginTop: 6 },
});
