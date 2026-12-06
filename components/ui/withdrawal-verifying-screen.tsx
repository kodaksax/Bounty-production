/**
 * Shown when a withdrawal or Instant Cash Out request was sent but its answer
 * never arrived (timeout, dropped connection, a gateway error). It may have
 * gone through, so this is neither the success nor the "Failed" screen.
 *
 * "Check status" re-sends the same request with the same idempotency key:
 * the server answers with the original withdrawal when it exists, so it can
 * never pay out twice. Same layout as WithdrawalResultScreen.
 */
import { MaterialIcons } from '@expo/vector-icons';
import { useMemo } from 'react';
import { StyleSheet, Text, TouchableOpacity, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { getBottomNavContentGap, getBottomNavOccludedHeight } from '../../lib/constants/navigation';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { formatCurrency, withAlpha } from '../../lib/utils';

export interface WithdrawalVerifyingScreenProps {
  method: 'standard' | 'instant';
  amount: number;
  destinationLabel?: string;
  /** Re-sends the same request (same idempotency key). */
  onCheckStatus: () => void;
  onDismiss: () => void;
}

export function WithdrawalVerifyingScreen({
  method,
  amount,
  destinationLabel,
  onCheckStatus,
  onDismiss,
}: WithdrawalVerifyingScreenProps) {
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const footerClearance = getBottomNavOccludedHeight(insets.bottom, width) + getBottomNavContentGap(height);
  const what = method === 'instant' ? 'cash out' : 'withdrawal';

  return (
    <View
      style={[s.container, { paddingTop: insets.top + 24, paddingBottom: footerClearance }]}
      testID="withdrawal-verifying"
    >
      <View style={s.centered} accessibilityRole="alert">
        <View style={s.iconCircle}>
          <MaterialIcons name="schedule" size={44} color={theme.textSecondary} />
        </View>
        <Text style={s.title}>Verifying your {what}</Text>
        <Text style={s.amount}>{formatCurrency(amount)}</Text>
        <Text style={s.message}>
          {`We couldn't confirm whether this ${what}${destinationLabel ? ` to ${destinationLabel}` : ''} went through. Check its status before starting another one. Checking can't send it twice.`}
        </Text>
      </View>

      <View style={s.actions}>
        <TouchableOpacity
          style={s.primaryButton}
          onPress={onCheckStatus}
          accessibilityRole="button"
          accessibilityLabel="Check status"
        >
          <Text style={s.primaryButtonText}>Check status</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={s.secondaryButton}
          onPress={onDismiss}
          accessibilityRole="button"
          accessibilityLabel="Done"
        >
          <Text style={s.secondaryButtonText}>Done</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: t.background, paddingHorizontal: 24, justifyContent: 'space-between' },
    centered: { flex: 1, alignItems: 'center', justifyContent: 'center' },
    iconCircle: {
      width: 88,
      height: 88,
      borderRadius: 44,
      alignItems: 'center',
      justifyContent: 'center',
      marginBottom: 20,
      backgroundColor: withAlpha(t.textSecondary, 0.15),
    },
    title: { fontSize: 20, fontWeight: '700', color: t.text, textAlign: 'center' },
    amount: { fontSize: 34, fontWeight: 'bold', color: t.text, marginTop: 8 },
    message: { fontSize: 14, color: t.textSecondary, textAlign: 'center', marginTop: 12, lineHeight: 20, paddingHorizontal: 8 },
    actions: { paddingBottom: 8 },
    primaryButton: { backgroundColor: t.primary, borderRadius: 12, paddingVertical: 16, alignItems: 'center', marginBottom: 10 },
    primaryButtonText: { fontSize: 16, fontWeight: '700', color: '#ffffff' },
    secondaryButton: { paddingVertical: 12, alignItems: 'center' },
    secondaryButtonText: { fontSize: 15, fontWeight: '600', color: t.textSecondary },
  });
}
