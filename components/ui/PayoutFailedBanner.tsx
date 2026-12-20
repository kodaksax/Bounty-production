/**
 * PayoutFailedBanner
 *
 * Shown at the top of the Wallet screen when the hunter's most recent payout
 * has failed (profiles.payout_failed_at is set). Guides the user to update
 * their bank account details in the Stripe Express Dashboard and then polls
 * verify-onboarding to clear the flag once payouts are re-enabled.
 */

import { MaterialIcons } from '@expo/vector-icons';
import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAuthContext } from '../../hooks/use-auth-context';
import { config } from '../../lib/config';
import { API_BASE_URL } from '../../lib/config/api';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { openUrlInBrowser } from '../../lib/utils/browser';
import { useWallet } from '../../lib/wallet-context';
import { withAlpha } from '../../lib/utils';

// Human-friendly messages for well-known Stripe failure codes. Exported so
// withdrawal-result-screen.tsx can reuse the same on-brand copy for
// standard-withdrawal and Instant Cash Out failures, not just this banner.
// https://stripe.com/docs/api/payouts/object#payout_object-failure_code
export const FAILURE_CODE_MESSAGES: Record<string, string> = {
  account_closed: 'Your bank account has been closed. Please add a new one.',
  account_frozen: 'Your bank account is frozen. Please contact your bank.',
  bank_account_restricted:
    'Your bank account has restrictions that prevent payouts. Please contact your bank.',
  bank_ownership_changed: 'The bank account ownership has changed. Please reconnect your account.',
  could_not_process:
    'Your bank was unable to process the payout. Please try again or update your details.',
  debit_not_authorized:
    'Debits are not authorized for this account. Please check your bank settings.',
  declined: 'Your bank declined the payout. Please contact your bank for details.',
  incorrect_account_holder_name:
    'The account holder name does not match. Please update your details.',
  incorrect_account_holder_address:
    'The account holder address does not match. Please update your details.',
  incorrect_account_holder_tax_id:
    'The tax ID associated with your account is incorrect. Please update your details.',
  // Nothing retries a failed payout: the withdrawal is refunded and the user
  // has to start a new one.
  insufficient_funds:
    "The payout didn't go through, so the money is back in your balance. Check your bank details, then withdraw again.",
  invalid_account_number: 'The bank account number is invalid. Please update your details.',
  invalid_currency: 'The currency is not supported for your bank account.',
  no_account: 'The bank account could not be found. Please re-enter your details.',
  unsupported_card: 'Payouts to this card type are not supported.',
};

export function getFailureMessage(failureCode: string | null, fallback?: string): string {
  if (failureCode && FAILURE_CODE_MESSAGES[failureCode]) {
    return FAILURE_CODE_MESSAGES[failureCode];
  }
  if (fallback) return fallback;
  if (failureCode) return `Payout failed (${failureCode}). Please update your payment details.`;
  return 'Your most recent payout could not be processed. Please update your payment details.';
}

export function PayoutFailedBanner() {
  const { payoutFailed, payoutFailureCode, refreshFromApi, clearPayoutFailure } = useWallet();
  const { session } = useAuthContext();
  const [isFixing, setIsFixing] = useState(false);
  const [fixError, setFixError] = useState<string | null>(null);
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);

  const handleFixPaymentDetails = useCallback(async () => {
    if (!session?.access_token) return;

    setIsFixing(true);
    setFixError(null);

    try {
      // Open the Stripe Express Dashboard. An `account_update` account link
      // can't be used here: Stripe rejects that type for Express accounts.
      const response = await fetch(`${API_BASE_URL}/connect/login-link`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
          ...(config.supabase.anonKey ? { apikey: config.supabase.anonKey } : {}),
        },
      });

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(
          (errData as { error?: string }).error || 'Could not open your payout dashboard. Please try again.'
        );
      }

      const { url } = await response.json();
      if (!url) throw new Error('No URL returned from server');

      // Open the Stripe Express Dashboard in an in-app browser.
      // If the user cancels or the browser fails to open, surface the error and
      // do NOT proceed to verify-onboarding — there's nothing to verify yet.
      const browserResult = await openUrlInBrowser(url);
      if (!browserResult.success) {
        setFixError(browserResult.error || 'Could not open the browser. Please try again.');
        return;
      }

      // After the browser closes, re-verify onboarding. If payouts are now
      // enabled the server will clear payout_failed_at and the next balance
      // refresh will hide this banner.
      const verifyResponse = await fetch(`${API_BASE_URL}/connect/verify-onboarding`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
          ...(config.supabase.anonKey ? { apikey: config.supabase.anonKey } : {}),
        },
      });

      if (!verifyResponse.ok) {
        const verifyErr = await verifyResponse.json().catch(() => ({}));
        throw new Error(
          (verifyErr as { error?: string }).error || 'Failed to verify your account status.'
        );
      }

      const verifyData = await verifyResponse.json();

      // If onboarding verification indicates payouts are enabled, proactively
      // clear the wallet payout failure state. This helps when `refreshFromApi`
      // fails transiently (network error) so the banner does not persist after
      // the user successfully updates their payment details.
      if (verifyData.payoutsEnabled) {
        try {
          clearPayoutFailure();
        } catch {
          // swallow - non-critical UI update
        }
      }

      // Refresh wallet balance so the context picks up the cleared flag (authoritative)
      await refreshFromApi(session.access_token);

      // If payouts still aren't enabled after the update session, show guidance
      if (!verifyData.payoutsEnabled) {
        setFixError(
          'Your payment details were saved, but payouts are not yet enabled. Please ensure all required information is complete in Stripe.'
        );
      }
    } catch (err: unknown) {
      console.error('[PayoutFailedBanner] Fix payment details error:', err);
      setFixError(
        (err instanceof Error ? err.message : null) || 'Something went wrong. Please try again.'
      );
    } finally {
      setIsFixing(false);
    }
  }, [session, refreshFromApi]);

  if (!payoutFailed) return null;

  return (
    <View style={s.container}>
      <View style={s.content}>
        <View style={s.iconContainer}>
          <MaterialIcons name="error-outline" size={24} color={theme.errorText} />
        </View>
        <View style={s.textContainer}>
          <Text style={s.title}>Payout Failed</Text>
          <Text style={s.subtitle}>{getFailureMessage(payoutFailureCode)}</Text>
          {fixError ? <Text style={s.errorText}>{fixError}</Text> : null}
          <TouchableOpacity
            onPress={handleFixPaymentDetails}
            disabled={isFixing}
            style={s.fixButton}
            accessibilityRole="button"
            accessibilityLabel="Fix payment details"
            accessibilityHint="Opens Stripe to update your bank account details"
          >
            {isFixing ? (
              <ActivityIndicator size="small" color={theme.errorText} />
            ) : (
              <Text style={s.fixButtonText}>Fix Payment Details →</Text>
            )}
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

function makeStyles(t: AppTheme) { return StyleSheet.create({
  container: {
    flexDirection: 'row',
    backgroundColor: withAlpha(t.error, 0.12),
    borderLeftWidth: 4,
    borderLeftColor: t.error,
    paddingVertical: 12,
    paddingHorizontal: 16,
    marginHorizontal: 16,
    marginBottom: 8,
    borderRadius: 8,
    alignItems: 'flex-start',
  },
  content: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  iconContainer: {
    marginRight: 12,
    marginTop: 2,
  },
  textContainer: {
    flex: 1,
  },
  title: {
    fontSize: 15,
    fontWeight: '600',
    color: t.text,
    marginBottom: 4,
  },
  subtitle: {
    fontSize: 13,
    color: t.textSecondary,
    lineHeight: 18,
    marginBottom: 8,
  },
  errorText: {
    fontSize: 12,
    color: t.errorText,
    marginBottom: 6,
  },
  fixButton: {
    alignSelf: 'flex-start',
    paddingVertical: 4,
  },
  fixButtonText: {
    fontSize: 13,
    color: t.errorText,
    fontWeight: '600',
  },
}); }
