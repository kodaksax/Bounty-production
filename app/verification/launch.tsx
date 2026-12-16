/**
 * Identity Verification — Launch Screen (Step 2 of 4)
 * Creates/resumes a Stripe Identity VerificationSession and presents Stripe's
 * own themed verification sheet (@stripe/stripe-identity-react-native). The
 * actual document/liveness capture UI belongs to Stripe -- this screen only
 * themes it (brand logo) and handles the surrounding retry/offline/routing.
 */

import { MaterialIcons } from '@expo/vector-icons';
import { presentIdentityVerificationSheet } from '@stripe/stripe-identity-react-native';
import { useRouter } from 'expo-router';
import { useRedirectIfVerified } from '../../hooks/use-redirect-if-verified';
import { PROFILE_FALLBACK, useSafeBack } from '../../hooks/useSafeBack';
import { useCallback, useMemo, useState } from 'react';
import { Image, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BrandingLogo } from '../../components/ui/branding-logo';
import { OnboardingProgressDots } from '../../components/onboarding/OnboardingProgressDots';
import { useAuthContext } from '../../hooks/use-auth-context';
import { SPACING } from '../../lib/constants/accessibility';
import { analyticsService } from '../../lib/services/analytics-service';
import { reportError } from '../../lib/services/sentry-service';
import { supabase } from '../../lib/supabase';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { unwrapFunctionsError } from '../../lib/utils/app-error';
import { getNetworkErrorMessage } from '../../lib/utils/network-connectivity';
import { withAlpha } from '../../lib/utils';

// Distinguishes this native Stripe Identity trust-badge flow from the Stripe
// Connect payout onboarding, which emits the same identity_* events with
// source 'stripe_connect_onboarding' (see app/wallet/connect/embedded-onboarding.tsx).
const IDENTITY_SOURCE = 'stripe_identity_verification';

export default function VerificationLaunchScreen() {
  const router = useRouter();
  // Also a push-notification landing screen — see useSafeBack.
  const goBack = useSafeBack(PROFILE_FALLBACK);
  const insets = useSafeAreaInsets();
  const { session } = useAuthContext();
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  useRedirectIfVerified();

  const [starting, setStarting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // The sheet was closed before it was finished: not an error, nothing was submitted.
  const [closedEarly, setClosedEarly] = useState(false);

  // Fetches a session/ephemeral-key from identity-create-session. If an
  // in-flight session already exists for this user, the edge function
  // reuses it instead of creating a duplicate -- this is what lets re-entry
  // resume rather than restart.
  const optionsProvider = useCallback(async () => {
    const accessToken = session?.access_token;
    const { data, error } = await supabase.functions.invoke('identity-create-session', {
      headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
    });
    if (error && ((await unwrapFunctionsError(error)) as { status?: number })?.status === 409) {
      throw Object.assign(new Error('Identity is already verified'), { code: 'already_verified' });
    }
    if (error || !data?.sessionId || !data?.ephemeralKeySecret) {
      throw new Error(error?.message ?? 'Failed to start verification');
    }
    return {
      sessionId: data.sessionId as string,
      ephemeralKeySecret: data.ephemeralKeySecret as string,
      brandLogo: Image.resolveAssetSource(require('../../assets/images/bounty-logo2.png')),
    };
  }, [session?.access_token]);

  const handleStart = useCallback(async () => {
    setErrorMessage(null);
    setClosedEarly(false);
    setStarting(true);
    // Marks the entry point of the funnel. Paired with identity_submitted (sheet
    // finished) and the terminal identity_onboarding_outcome in pending.tsx, so a
    // flow that dies inside present() is visible as a start with no submission.
    void analyticsService.trackEvent('identity_onboarding_started', { source: IDENTITY_SOURCE });
    try {
      const result = await presentIdentityVerificationSheet(await optionsProvider());
      // The sheet's own result says whether anything was submitted. It is not
      // the verification outcome -- Stripe's webhook is, via identity-status
      // on pending.tsx -- but a sheet the user closed, or one that failed
      // before submitting, has nothing to review. Sending those to pending.tsx
      // read the session's untouched requires_input as a rejection ("Let's
      // try that again") for someone who never submitted.
      if (result?.status === 'FlowCanceled') {
        void analyticsService.trackEvent('identity_onboarding_outcome', {
          source: IDENTITY_SOURCE,
          outcome: 'cancelled',
        });
        setClosedEarly(true);
        return;
      }
      if (result?.status === 'FlowFailed') {
        throw Object.assign(new Error('Identity verification sheet failed'), {
          code: result.error?.stripeErrorCode ?? result.error?.code,
        });
      }
      void analyticsService.trackEvent('identity_submitted', { source: IDENTITY_SOURCE });
      router.replace('/verification/pending');
    } catch (err) {
      // Not a failure to start: the verification is already done.
      if ((err as { code?: string })?.code === 'already_verified') {
        router.replace('/verification/verified');
        return;
      }
      // A JS-reachable failure (session/ephemeral-key fetch, or a sheet error
      // surfaced to JS). A hard native crash never reaches here -- the start/
      // submitted gap is what exposes that case. Report both so neither is silent.
      void analyticsService.trackEvent('identity_onboarding_outcome', {
        source: IDENTITY_SOURCE,
        outcome: 'verify_error',
      });
      reportError(err);
      setErrorMessage(getNetworkErrorMessage(err));
    } finally {
      setStarting(false);
    }
  }, [optionsProvider, router]);

  const isBusy = starting;

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <ScrollView contentContainerStyle={[styles.scrollContent, { paddingBottom: insets.bottom + 100 }]}>
        <View style={styles.header}>
          <TouchableOpacity
            onPress={goBack}
            style={styles.backButton}
            accessibilityRole="button"
            accessibilityLabel="Go back"
          >
            <MaterialIcons name="arrow-back" size={24} color={theme.textSecondary} accessibilityElementsHidden />
          </TouchableOpacity>
          <BrandingLogo size="small" />
          <View style={{ width: 40 }} />
        </View>

        <OnboardingProgressDots total={4} activeIndex={1} style={styles.progressDots} />

        <View style={styles.content}>
          <View style={styles.iconCircle}>
            <MaterialIcons name="camera-alt" size={48} color={theme.primary} accessibilityElementsHidden />
          </View>
          <Text style={styles.title} accessibilityRole="header">
            Ready when you are
          </Text>
          <Text style={styles.subtitle}>
            You&apos;ll need a government-issued ID (driver&apos;s license, passport, or national ID) and
            good lighting for a quick selfie video.
          </Text>
        </View>

        <View style={styles.tipsList}>
          <View style={styles.tipRow}>
            <MaterialIcons name="wb-sunny" size={18} color={theme.warningText} accessibilityElementsHidden />
            <Text style={styles.tipText}>Find a well-lit spot without glare on your ID</Text>
          </View>
          <View style={styles.tipRow}>
            <MaterialIcons name="crop-free" size={18} color={theme.primary} accessibilityElementsHidden />
            <Text style={styles.tipText}>Hold your device steady — it captures automatically</Text>
          </View>
          <View style={styles.tipRow}>
            <MaterialIcons name="face" size={18} color={theme.primary} accessibilityElementsHidden />
            <Text style={styles.tipText}>Be ready to smile and turn your head for the selfie check</Text>
          </View>
        </View>

        {closedEarly && !errorMessage && (
          <Text style={styles.closedEarlyText} accessibilityLiveRegion="polite">
            Verification wasn&apos;t finished, so nothing was submitted. Start again when you&apos;re ready.
          </Text>
        )}

        {errorMessage && (
          <View style={styles.errorBox}>
            <MaterialIcons name="error-outline" size={18} color={theme.errorText} accessibilityElementsHidden />
            <Text style={styles.errorText}>{errorMessage}</Text>
          </View>
        )}

        <TouchableOpacity
          style={[styles.primaryButton, isBusy && styles.buttonDisabled]}
          onPress={handleStart}
          disabled={isBusy}
          accessibilityRole="button"
          accessibilityLabel={isBusy ? 'Starting verification' : 'Start verification'}
          accessibilityState={{ disabled: isBusy }}
        >
          <Text style={styles.primaryButtonText}>
            {isBusy ? 'Starting…' : errorMessage ? 'Try again' : 'Start verification'}
          </Text>
          {!isBusy && <MaterialIcons name="arrow-forward" size={20} color={theme.onPrimary} accessibilityElementsHidden />}
        </TouchableOpacity>
      </ScrollView>
    </View>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: theme.background },
    scrollContent: { flexGrow: 1, paddingHorizontal: SPACING.SCREEN_HORIZONTAL },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginTop: SPACING.COMPACT_GAP,
      marginBottom: SPACING.ELEMENT_GAP,
    },
    backButton: { padding: SPACING.COMPACT_GAP },
    progressDots: { marginBottom: SPACING.SECTION_GAP },
    content: { alignItems: 'center', marginBottom: 24 },
    iconCircle: {
      width: 80,
      height: 80,
      borderRadius: 40,
      backgroundColor: theme.surfaceSecondary,
      justifyContent: 'center',
      alignItems: 'center',
      borderWidth: 2,
      borderColor: theme.border,
    },
    title: {
      fontSize: 26,
      fontWeight: 'bold',
      color: theme.text,
      marginTop: SPACING.SCREEN_HORIZONTAL,
      marginBottom: SPACING.COMPACT_GAP,
      textAlign: 'center',
    },
    subtitle: {
      fontSize: 15,
      color: theme.textSecondary,
      textAlign: 'center',
      lineHeight: 22,
      paddingHorizontal: SPACING.SCREEN_HORIZONTAL,
    },
    tipsList: { gap: SPACING.ELEMENT_GAP, marginBottom: SPACING.SECTION_GAP },
    tipRow: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: theme.surface,
      borderRadius: 12,
      padding: SPACING.CARD_PADDING,
      borderWidth: 1,
      borderColor: theme.border,
      gap: 10,
    },
    tipText: { flex: 1, fontSize: 13.5, color: theme.text },
    errorBox: {
      flexDirection: 'row',
      backgroundColor: withAlpha(theme.error, 0.1),
      borderRadius: 12,
      padding: SPACING.CARD_PADDING,
      marginBottom: SPACING.ELEMENT_GAP,
      gap: 10,
      alignItems: 'flex-start',
    },
    errorText: { flex: 1, fontSize: 13, color: theme.errorText, lineHeight: 18 },
    closedEarlyText: {
      fontSize: 13.5,
      color: theme.textSecondary,
      lineHeight: 19,
      textAlign: 'center',
      marginBottom: SPACING.ELEMENT_GAP,
    },
    primaryButton: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.primary,
      paddingVertical: SPACING.CARD_PADDING,
      borderRadius: 999,
      marginBottom: SPACING.SCREEN_HORIZONTAL,
      gap: SPACING.COMPACT_GAP,
    },
    buttonDisabled: { opacity: 0.5 },
    primaryButtonText: { color: theme.onPrimary, fontSize: 18, fontWeight: 'bold' },
  });
}
