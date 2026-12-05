/**
 * "Add your bank so we can send your $X (about 5 minutes)": the one place a
 * helper learns how they get paid. Shown on the Wallet and on the helper's job page
 * once they're chosen, only while they have no working payout account.
 *
 * The words are describePayoutSetup's (lib/wallet/helper-wallet.ts), taken
 * from the account Bounty creates with Stripe. The button opens the existing
 * in-app Stripe onboarding (the same route Withdraw uses).
 */
import { MaterialIcons } from '@expo/vector-icons';
import { type Href, useRouter } from 'expo-router';
import * as React from 'react';
import { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useConnectEligibility } from '../../hooks/use-connect-eligibility';
import { useRefreshOnReturn } from '../../hooks/useRouteFocus';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import { FOCUS, type PosterPalette } from '../../lib/themes/poster-palette';
import { describePayoutSetup, shouldShowPayoutSetup } from '../../lib/wallet/helper-wallet';
import { PosterButton } from '../poster/poster-button';

export const PAYOUT_ONBOARDING_ROUTE = '/wallet/connect/embedded-onboarding';

export function payoutOnboardingHref(connectedAccountExists: boolean | null): Href {
  return {
    pathname: PAYOUT_ONBOARDING_ROUTE,
    params: {
      hasExistingAccount: connectedAccountExists === null ? 'unknown' : connectedAccountExists ? 'true' : 'false',
    },
  } as Href;
}

export function PayoutSetupCard({
  hasStartedAccount,
  amount,
  onPress,
  testID = 'payout-setup-card',
}: {
  hasStartedAccount: boolean;
  /** What the helper has coming and ready ("$65.15"), for the title. */
  amount?: string | null;
  onPress: () => void;
  testID?: string;
}) {
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  const s = useMemo(() => makeStyles(p), [p]);
  const copy = describePayoutSetup(hasStartedAccount, amount);
  return (
    <View style={s.card} testID={testID}>
      <Text style={s.label}>{copy.label}</Text>
      <View style={s.head}>
        <View style={s.icon}>
          <MaterialIcons name="account-balance" size={22} color={p.gt} />
        </View>
        <View style={s.headText}>
          <Text style={s.title} accessibilityRole="header">
            {copy.title}
          </Text>
          <Text style={s.time}>{copy.time}</Text>
        </View>
      </View>
      <Text style={s.body}>{copy.needs}</Text>
      <Text style={s.body}>{copy.who}</Text>
      <PosterButton label={copy.button} kind="secondary" onPress={onPress} testID={`${testID}-button`} />
    </View>
  );
}

/**
 * The card, wired: asks the server whether payouts are on and opens
 * onboarding. Renders nothing while it checks, if the check fails, or once
 * payouts are on.
 */
export function HelperPayoutSetup({ testID, amount }: { testID?: string; amount?: string | null }) {
  const router = useRouter();
  const eligibility = useConnectEligibility();
  useRefreshOnReturn(() => {
    void eligibility.refresh();
  });
  if (!shouldShowPayoutSetup(eligibility)) return null;
  return (
    <PayoutSetupCard
      testID={testID}
      hasStartedAccount={eligibility.connectedAccountExists === true}
      amount={amount}
      onPress={() => router.push(payoutOnboardingHref(eligibility.connectedAccountExists))}
    />
  );
}

function makeStyles(p: PosterPalette) {
  return StyleSheet.create({
    card: {
      backgroundColor: p.card,
      borderColor: p.line,
      borderWidth: 1,
      borderRadius: 18,
      padding: 16,
      gap: 10,
    },
    label: {
      color: p.ink2,
      fontSize: FOCUS.label,
      fontWeight: '800',
      letterSpacing: FOCUS.labelTracking,
      textTransform: 'uppercase',
    },
    head: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    icon: {
      width: 44,
      height: 44,
      borderRadius: 12,
      backgroundColor: p.gtint,
      alignItems: 'center',
      justifyContent: 'center',
    },
    headText: { flex: 1, minWidth: 0 },
    title: { color: p.ink, fontSize: FOCUS.body, fontWeight: '800' },
    time: { color: p.ink2, fontSize: FOCUS.bodySmall, marginTop: 2 },
    body: { color: p.ink, fontSize: FOCUS.bodySmall, lineHeight: FOCUS.bodySmall * 1.4 },
  });
}
