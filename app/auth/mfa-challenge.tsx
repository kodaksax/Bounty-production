/**
 * MFA Challenge Screen
 *
 * Shown after successful password sign-in when the user has TOTP 2FA enabled
 * and needs to provide a verification code to reach AAL2 (Assurance Level 2).
 *
 * Uses a proper TextInput instead of Alert.prompt so it works on both iOS and Android.
 */

import { MaterialIcons } from '@expo/vector-icons';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AnimatedScreen } from '../../components/ui/animated-screen';
import { useTwoFactorAuth } from '../../hooks/use-two-factor-auth';
import { clearAllSessionData } from '../../lib/auth-session-storage';
import { signOutOnThisDevice } from '../../lib/auth/sign-out';
import useScreenBackground from '../../lib/hooks/useScreenBackground';
import { ROUTES } from '../../lib/routes';
import { safeManageRedirect } from '../../lib/navigation/manage-route';
import { PROJECT_STORAGE_KEY } from '../../lib/supabase';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import { markInitialNavigationDone } from '../initial-navigation/initialNavigation';
import { withAlpha } from '../../lib/utils';

export default function MfaChallengeScreen() {
  useScreenBackground('#097959ff');
  const router = useRouter();
  const { redirect_to: redirectToParam } = useLocalSearchParams<{ redirect_to?: string | string[] }>();
  const postLoginTarget = safeManageRedirect(redirectToParam);
  const navigateToApp = () => {
    router.replace(
      (postLoginTarget
        ? { pathname: '/', params: { redirect_to: postLoginTarget } }
        : { pathname: ROUTES.TABS.BOUNTY_APP, params: { tab: 'bounty' } }) as Href
    );
  };
  const insets = useSafeAreaInsets();
  const { challengeAndVerify, isLoading: authLoading, isMfaChallengeRequired, isEnrolled } = useTwoFactorAuth();
  const { theme } = useAppThemeContext();

  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const inputRef = useRef<TextInput>(null);

  // Guard: once the hook finishes loading, redirect away if the challenge is no longer
  // needed (already at AAL2, no enrolled factor, or no active session).
  useEffect(() => {
    if (authLoading) return;

    if (!isMfaChallengeRequired && !isEnrolled) {
      // No session or no factor – redirect to sign-in
      router.replace(ROUTES.AUTH.SIGN_IN);
      try { markInitialNavigationDone(); } catch { /* ignore */ }
      return;
    }

    if (!isMfaChallengeRequired && isEnrolled) {
      // Already satisfied AAL2 – go to app
      navigateToApp();
      try { markInitialNavigationDone(); } catch { /* ignore */ }
    }
  // Only run when loading state changes to avoid redirect loops
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading]);

  const handleVerify = async () => {
    const trimmed = code.trim();
    if (trimmed.length !== 6 || !/^\d{6}$/.test(trimmed)) {
      setError('Please enter a valid 6-digit code.');
      return;
    }

    setError(null);
    setIsVerifying(true);

    try {
      const result = await challengeAndVerify(trimmed);
      if (!result.success) {
        setError(result.error ?? 'Invalid code. Please try again.');
        setCode('');
        inputRef.current?.focus();
        return;
      }

      // MFA verified — navigate to the main app
      navigateToApp();
      try { markInitialNavigationDone(); } catch { /* ignore */ }
    } finally {
      setIsVerifying(false);
    }
  };

  const handleCancelSignIn = async () => {
    // Sign out so the existing (pre-MFA) session cannot be used to bypass
    // MFA. Scoped to this device only (`scope: 'local'`) — the SDK default
    // (`scope: 'global'`) would also revoke this user's already
    // MFA-verified sessions on their other devices.
    //
    // signOut() with a live network call is how the pre-MFA session's
    // refresh token actually gets revoked server-side; but the SDK swallows
    // a failed revocation into a returned `{ error }` rather than a thrown
    // rejection (see GoTrueClient._signOut), and on that path it also skips
    // clearing local storage — so a network error here would silently leave
    // the un-revoked session sitting on disk. Unconditionally wiping local
    // session storage afterward, regardless of whether the network call
    // succeeded, is what actually guarantees this device can't reuse that
    // session — the server-side revocation alone is not enough to rely on.
    //
    // signOutOnThisDevice() marks the sign-out as the user's own (no "Session
    // expired" prompt) and, when revocation fails, still removes the session
    // locally so the rest of the app sees SIGNED_OUT. Never throws.
    await signOutOnThisDevice({ scope: 'local' });
    await Promise.all([
      clearAllSessionData(PROJECT_STORAGE_KEY).catch(() => undefined),
      SecureStore.deleteItemAsync('sb-access-token').catch(() => undefined),
      SecureStore.deleteItemAsync('sb-refresh-token').catch(() => undefined),
    ]).catch(() => undefined);
    router.replace(ROUTES.AUTH.SIGN_IN);
    try { markInitialNavigationDone(); } catch { /* ignore */ }
  };

  const isLoading = authLoading || isVerifying;

  return (
    <AnimatedScreen animationType="fade" duration={300}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={{ flex: 1 }}
      >
        <View
          className="flex-1 px-6"
          style={{ backgroundColor: theme.background, paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 }}
        >
          {/* Cancel sign-in — signs out so the session cannot bypass MFA */}
          <TouchableOpacity
            onPress={handleCancelSignIn}
            className="mb-8 self-start p-2"
            accessibilityLabel="Cancel sign-in"
            accessibilityRole="button"
          >
            <MaterialIcons name="arrow-back" size={24} color={theme.text} />
          </TouchableOpacity>

          {/* Icon */}
          <View className="items-center mb-8">
            <View className="bg-[#008E2A] rounded-full p-5 mb-4">
              <MaterialIcons name="security" size={40} color="#fff" />
            </View>
            <Text className="text-2xl font-bold text-center" style={{ color: theme.text }}>
              Two-Factor Authentication
            </Text>
            <Text className="text-center mt-2 text-sm leading-5" style={{ color: theme.text }}>
              Enter the 6-digit code from your authenticator app to continue.
            </Text>
          </View>

          {/* Code input */}
          <View className="mb-4">
            <Text className="text-sm mb-2" style={{ color: theme.text }}>Verification Code</Text>
            <TextInput
              ref={inputRef}
              value={code}
              onChangeText={text => {
                setCode(text.replace(/\D/g, '').slice(0, 6));
                if (error) setError(null);
              }}
              placeholder="000000"
              placeholderTextColor={theme.isDark ? 'rgba(255,255,255,0.3)' : 'rgba(0,0,0,0.3)'}
              keyboardType="number-pad"
              maxLength={6}
              autoFocus
              editable={!isLoading}
              onSubmitEditing={handleVerify}
              style={{
                color: theme.text,
                backgroundColor: theme.isDark ? withAlpha(theme.text, 0.1) : theme.surfaceSecondary,
                borderRadius: 8,
                paddingHorizontal: 16,
                paddingVertical: 16,
                textAlign: 'center',
                fontSize: 24,
                letterSpacing: 8,
                fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
                borderWidth: error ? 1 : 0,
                borderColor: error ? theme.error : 'transparent',
              }}
              accessibilityLabel="Enter your 2FA verification code"
              accessibilityHint="6-digit code from your authenticator app"
            />
            {error && (
              <Text className="text-xs text-red-400 mt-2 text-center">{error}</Text>
            )}
          </View>

          {/* Verify button */}
          <TouchableOpacity
            onPress={handleVerify}
            disabled={isLoading || code.length !== 6}
            className={`w-full rounded-lg py-4 items-center flex-row justify-center ${
              code.length === 6 && !isLoading ? 'bg-[#008E2A]' : 'bg-[#008E2A]/40'
            }`}
            accessibilityRole="button"
            accessibilityLabel="Verify code"
            accessibilityState={{ disabled: isLoading || code.length !== 6 }}
          >
            {isVerifying ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text className="font-semibold text-base" style={{ color: theme.onPrimary }}>Verify</Text>
            )}
          </TouchableOpacity>

          {/* Help text */}
          <Text className="text-xs text-center mt-6 leading-4" style={{ color: theme.textSecondary }}>
            Open Google Authenticator, Authy, or another TOTP app to find your code.
            Codes refresh every 30 seconds.
          </Text>
        </View>
      </KeyboardAvoidingView>
    </AnimatedScreen>
  );
}
