import { sanitizeErrorMessage } from '../../lib/utils/error-messages';
import { MaterialIcons } from '@expo/vector-icons';
import { ThemedButton } from 'components/themed/ThemedButton';
import { ThemedInput } from 'components/themed/ThemedInput';
import { SettingsRow } from 'components/ui/settings-row';
import { SettingsScreenHeader } from 'components/ui/settings-screen-header';
import { SettingsSection } from 'components/ui/settings-section';
import { TotpEnrollmentModal } from 'components/ui/totp-enrollment-modal';
import { useAppThemeContext } from 'lib/themes/AppThemeContext';
import { switchColors } from 'lib/themes/switch-colors';
import type { AppTheme } from 'lib/themes/types';
import React, { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Switch, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { CallSettingsSection } from '../calls/call-settings-section';
import { isAuthNetworkError } from '../../lib/auth/auth-network-error';
import { exportAndShareUserData } from '../../lib/services/data-export-service';
import { deviceService, UserDevice } from '../../lib/services/device-service';
import { loadPrivacySettings, savePrivacySettings } from '../../lib/storage/privacy-settings';
import { supabase } from '../../lib/supabase';
import { parseAuthError } from '../../lib/utils/auth-errors';
import { validateNewPassword } from '../../lib/utils/password-validation';
import { showToast } from '../../lib/toast';

interface PrivacySecurityScreenProps { onBack: () => void }

// Password fields are deliberately not part of this state: they live in their
// own component state below and are never written to storage.
interface PrivacyState {
  showProfilePublic: boolean;
  showCompletedBounties: boolean;
  sessions: UserDevice[];
  exporting: boolean;
}

// Use SecureStore for privacy settings as they contain sensitive security preferences
export const PrivacySecurityScreen: React.FC<PrivacySecurityScreenProps> = ({ onBack }) => {
  const { theme } = useAppThemeContext();
  const insets = useSafeAreaInsets();
  const s = useMemo(() => makeStyles(theme), [theme]);

  const [state, setState] = useState<PrivacyState>({
    showProfilePublic: true,
    showCompletedBounties: true,
    sessions: [],
    exporting: false,
  });
  const [passwordCurrent, setPasswordCurrent] = useState('');
  const [passwordNew, setPasswordNew] = useState('');
  const [passwordConfirm, setPasswordConfirm] = useState('');
  const [loading, setLoading] = useState(true);

  // 2FA state managed via Supabase
  const [twoFactorEnabled, setTwoFactorEnabled] = useState(false);
  const [isEnabling2FA, setIsEnabling2FA] = useState(false);
  const [emailVerified, setEmailVerified] = useState(false);
  // Enrollment modal: shows the QR code + manual secret + verification field.
  // We must render the QR before asking for a code; otherwise the user has no
  // way to register the account in their authenticator app.
  const [enrollModalVisible, setEnrollModalVisible] = useState(false);
  const [enrollFactorId, setEnrollFactorId] = useState<string | null>(null);
  const [enrollTotp, setEnrollTotp] = useState<{ secret: string; uri: string; qr_code?: string } | null>(null);
  const [enrollError, setEnrollError] = useState<string | null>(null);
  const [enrollVerifying, setEnrollVerifying] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        // Also removes anything other than the visibility switches that an
        // earlier version stored under this key.
        const stored = await loadPrivacySettings();
        setState(s => ({ ...s, ...stored }));
      } catch (e) {
        console.error('Failed to load privacy settings', e);
      }

      try {
        // Load 2FA status from Supabase
        const { data: { session } } = await supabase.auth.getSession();

        if (session?.user) {
          // Check email verification status
          setEmailVerified(Boolean(session.user.email_confirmed_at));

          // Check if 2FA is enabled via Supabase MFA
          const { data: factors } = await supabase.auth.mfa.listFactors();
          setTwoFactorEnabled((factors?.totp?.length ?? 0) > 0);

          // Load sessions
          const devices = await deviceService.getDevices();
          setState(s => ({ ...s, sessions: devices }));
        }
      } catch (e) {
        console.error('Failed to load privacy settings', e);
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const persist = async (patch: Partial<PrivacyState>) => {
    setState(prev => {
      const next = { ...prev, ...patch };
      // Only the visibility switches are stored; device sessions and the
      // export flag are screen state.
      if ('showProfilePublic' in patch || 'showCompletedBounties' in patch) {
        savePrivacySettings({
          showProfilePublic: next.showProfilePublic,
          showCompletedBounties: next.showCompletedBounties,
        }).catch(err => console.error('persist failed', err));
      }
      return next;
    });
  };

  const changePassword = async () => {
    // Validate strong password using shared utility
    const validationError = validateNewPassword(passwordNew);
    if (validationError) {
      Alert.alert('Weak Password', validationError);
      return;
    }

    if (passwordNew !== passwordConfirm) {
      Alert.alert("Passwords don't match", 'Enter the same new password in both fields.');
      return;
    }

    try {
      setLoading(true);

      // Get current user
      const { data: { user } } = await supabase.auth.getUser();
      if (!user?.email) {
        Alert.alert("Couldn't verify current user", "Please try again.");
        setLoading(false);
        return;
      }

      // Verify current password by attempting to sign in
      const { error: signInError } = await supabase.auth.signInWithPassword({
        email: user.email,
        password: passwordCurrent,
      });

      if (signInError) {
        // Only a rejected password is "incorrect"; a dropped connection or a
        // rate limit says nothing about what was typed.
        if (isAuthNetworkError(signInError)) {
          Alert.alert(
            "Couldn't reach the server",
            'Check your connection and try again. Your password was not changed.'
          );
        } else {
          const parsed = parseAuthError(signInError);
          if (parsed.category === 'invalid_credentials') {
            Alert.alert('Incorrect Password', 'The current password you entered is incorrect.');
          } else if (parsed.category === 'rate_limited') {
            Alert.alert('Too many attempts', parsed.userMessage);
          } else {
            Alert.alert(
              "Couldn't verify your current password",
              'Please try again. Your password was not changed.'
            );
          }
        }
        setLoading(false);
        return;
      }

      // Update password using Supabase
      const { error } = await supabase.auth.updateUser({
        password: passwordNew
      });

      if (error) {
        Alert.alert("Couldn't update your password", sanitizeErrorMessage(error) || 'Please try again.');
        return;
      }

      showToast({ message: 'Your password has been updated successfully.' });
      setPasswordCurrent('');
      setPasswordNew('');
      setPasswordConfirm('');

    } catch (err) {
      console.error('Password change error:', err);
      Alert.alert("Something went wrong", 'An unexpected error occurred. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const revokeSession = async (id: string) => {
    const success = await deviceService.revokeDevice(id);
    if (success) {
      setState(s => ({
        ...s,
        sessions: s.sessions.map(d => d.id === id ? { ...d, is_active: false } : d)
      }));
      Alert.alert('Device Revoked', 'The session has been revoked successfully.');
    } else {
      Alert.alert("Couldn't revoke session", "Please try again.");
    }
  };

  const exportData = async () => {
    if (state.exporting) return;

    try {
      persist({ exporting: true });

      // Get current user ID
      const { data: { user }, error: userError } = await supabase.auth.getUser();

      if (userError || !user) {
        Alert.alert("Couldn't verify user. Please sign in again", "Please try again.");
        persist({ exporting: false });
        return;
      }

      // Export and share the data
      const result = await exportAndShareUserData(user.id);

      if (result.success) {
        Alert.alert(
          'Data Export Complete',
          'Your data has been exported successfully. You can now save or share it.',
          [{ text: 'OK' }]
        );
      } else {
        Alert.alert('Export Failed', result.message);
      }
    } catch (err: unknown) {
      console.error('Data export error:', err);
      Alert.alert("Something went wrong", "We couldn't export your data. Please try again.");
    } finally {
      persist({ exporting: false });
    }
  };

  const handleEnable2FA = async () => {
    // Check prerequisites
    if (!emailVerified) {
      Alert.alert(
        'Email Verification Required',
        'Please verify your email address before enabling two-factor authentication.',
        [{ text: 'OK' }]
      );
      return;
    }

    setIsEnabling2FA(true);

    try {
      // Enroll TOTP factor with Supabase MFA. The response contains the
      // `qr_code` (SVG), `secret`, and `uri` we need to show to the user
      // BEFORE asking for a verification code.
      const { data, error } = await supabase.auth.mfa.enroll({
        factorType: 'totp',
        friendlyName: 'Authenticator App',
      });

      if (error) throw error;

      if (data?.id && data.totp) {
        // `qr_code` is documented in supabase-js v2 enroll responses but the
        // typings have lagged across versions, so read it through a narrow
        // helper type instead of an unchecked cast.
        const totpPayload = data.totp as {
          secret: string;
          uri: string;
          qr_code?: string;
        };
        setEnrollFactorId(data.id);
        setEnrollTotp({
          secret: totpPayload.secret,
          uri: totpPayload.uri,
          qr_code: typeof totpPayload.qr_code === 'string' ? totpPayload.qr_code : undefined,
        });
        setEnrollError(null);
        setEnrollModalVisible(true);
      } else {
        throw new Error('Enrollment did not return a TOTP factor.');
      }
    } catch (error: any) {
      console.error('[privacy-security] Error enabling 2FA:', error);
      Alert.alert("Something went wrong", "We couldn't start two-factor setup. Please try again.");
      setIsEnabling2FA(false);
    }
  };

  /**
   * Verify the first code from the user's authenticator app to activate the
   * pending TOTP factor.  On success the modal closes and 2FA is enabled.
   * On failure the user can retry; on cancel the pending (unverified) factor
   * is unenrolled so it doesn't linger on the account.
   */
  const handleEnrollVerify = async (code: string) => {
    if (!enrollFactorId) return;
    setEnrollVerifying(true);
    setEnrollError(null);
    try {
      const { data, error } = await supabase.auth.mfa.challengeAndVerify({
        factorId: enrollFactorId,
        code,
      });
      if (error) throw error;
      if (data) {
        setTwoFactorEnabled(true);
        setEnrollModalVisible(false);
        setEnrollFactorId(null);
        setEnrollTotp(null);
        showToast({ message: 'Two-factor authentication has been enabled!' });
      }
    } catch (error: any) {
      console.error('[privacy-security] Error verifying 2FA enrollment:', error);
      setEnrollError('Invalid code. Please try again.');
    } finally {
      setEnrollVerifying(false);
      setIsEnabling2FA(false);
    }
  };

  const handleEnrollCancel = async () => {
    const factorId = enrollFactorId;
    setEnrollModalVisible(false);
    setEnrollTotp(null);
    setEnrollFactorId(null);
    setEnrollError(null);
    setIsEnabling2FA(false);

    if (!factorId) return;

    try {
      // Best-effort cleanup: remove the unverified factor so it doesn't
      // remain pending on the user's account.
      await supabase.auth.mfa.unenroll({ factorId });
    } catch (error: any) {
      console.error('[privacy-security] Error cancelling 2FA setup:', error);
    }
  };

  const handleDisable2FA = async () => {
    Alert.alert(
      'Disable Two-Factor Authentication',
      'Are you sure you want to disable 2FA? This will reduce your account security.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Disable',
          style: 'destructive',
          onPress: async () => {
            try {
              const { data: factors } = await supabase.auth.mfa.listFactors();

              if (factors && factors.totp && factors.totp.length > 0) {
                const factorId = factors.totp[0].id;
                const { error } = await supabase.auth.mfa.unenroll({ factorId });

                if (error) throw error;

                setTwoFactorEnabled(false);
                showToast({ message: '2FA has been disabled' });
              }
            } catch (error: any) {
              console.error('[privacy-security] Error disabling 2FA:', error);
              Alert.alert("Couldn't disable 2FA", "Please try again.");
            }
          },
        },
      ]
    );
  };

  const twoFactorDescription = !emailVerified && !twoFactorEnabled
    ? 'Email verification required to enable 2FA.'
    : twoFactorEnabled
      ? 'Enabled — required when signing in on a new device.'
      : 'Require a second factor when signing in on a new device.';

  const switchProps = (value: boolean, onChange: (v: boolean) => void, label: string, disabled = false) => ({
    value,
    onValueChange: onChange,
    disabled,
    ...switchColors(theme),
    accessibilityLabel: label,
  });

  return (
    <View style={s.screen}>
      <TotpEnrollmentModal
        visible={enrollModalVisible}
        totp={enrollTotp}
        isVerifying={enrollVerifying}
        error={enrollError}
        onVerify={handleEnrollVerify}
        onCancel={handleEnrollCancel}
      />
      <SettingsScreenHeader icon="lock" title="Privacy & Security" onBack={onBack} />

      <ScrollView
        contentContainerStyle={[s.scrollContent, { paddingBottom: Math.max(insets.bottom, 24) + 24 }]}
      >
        <SettingsSection title="Password" description="Change your password to keep your account secure.">
          <View style={s.formBlock}>
            <Text style={s.fieldLabel}>Current Password</Text>
            <ThemedInput
              value={passwordCurrent}
              onChangeText={setPasswordCurrent}
              secureTextEntry
              placeholder="••••••"
              accessibilityLabel="Current password"
              containerStyle={s.fieldSpacing}
            />
            <Text style={s.fieldLabel}>New Password</Text>
            <ThemedInput
              value={passwordNew}
              onChangeText={setPasswordNew}
              secureTextEntry
              placeholder="At least 8 characters"
              accessibilityLabel="New password"
              containerStyle={s.fieldSpacing}
            />
            <Text style={s.fieldLabel}>Confirm New Password</Text>
            <ThemedInput
              value={passwordConfirm}
              onChangeText={setPasswordConfirm}
              secureTextEntry
              placeholder="Repeat new password"
              accessibilityLabel="Confirm new password"
              containerStyle={s.fieldSpacing}
            />
            <ThemedButton
              variant="primary"
              label="Update Password"
              loading={loading}
              disabled={loading}
              onPress={changePassword}
            />
          </View>
        </SettingsSection>

        <SettingsSection title="Two-Factor Authentication">
          <SettingsRow
            icon="security"
            label="Authenticator App"
            description={twoFactorDescription}
            right={
              isEnabling2FA ? (
                <ActivityIndicator size="small" color={theme.primary} />
              ) : (
                <Switch {...switchProps(twoFactorEnabled, twoFactorEnabled ? handleDisable2FA : handleEnable2FA, 'Two-factor authentication', isEnabling2FA)} />
              )
            }
          />
        </SettingsSection>

        <SettingsSection title="Profile Visibility">
          <SettingsRow
            icon="visibility"
            label="Public profile"
            description="Let other users view your profile."
            right={<Switch {...switchProps(state.showProfilePublic, v => persist({ showProfilePublic: v }), 'Public profile visible')} />}
          />
          <SettingsRow
            icon="task-alt"
            label="Show completed bounties"
            description="Display your completed bounty history."
            right={<Switch {...switchProps(state.showCompletedBounties, v => persist({ showCompletedBounties: v }), 'Show completed bounties')} />}
          />
        </SettingsSection>

        <CallSettingsSection />

        <SettingsSection title="Session Management" description="Active devices signed in to your account.">
          {state.sessions.map(session => (
            <SettingsRow
              key={session.id}
              icon="devices"
              label={session.is_current ? `${session.device_name} · Current` : session.device_name}
              description={`${session.device_type} • ${new Date(session.last_active).toLocaleDateString()}`}
              right={
                session.is_active ? (
                  <TouchableOpacity
                    onPress={() => revokeSession(session.id)}
                    style={s.revokeButton}
                    accessibilityRole="button"
                    accessibilityLabel={`Revoke ${session.device_name}`}
                  >
                    <Text style={s.revokeButtonText}>Revoke</Text>
                  </TouchableOpacity>
                ) : (
                  <Text style={s.revokedText}>Revoked</Text>
                )
              }
            />
          ))}
        </SettingsSection>

        <SettingsSection
          title="Data Export"
          description="Download a copy of all your personal data in JSON format. Includes profile, bounties, messages, transactions, and more."
        >
          <View style={s.formBlock}>
            <ThemedButton
              variant="primary"
              label="Export My Data"
              loading={state.exporting}
              disabled={state.exporting}
              onPress={exportData}
              leftIcon={<MaterialIcons name="file-download" size={16} color="#ffffff" />}
            />
          </View>
        </SettingsSection>
      </ScrollView>
    </View>
  );
};

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: t.background,
    },
    scrollContent: {
      paddingHorizontal: 16,
      paddingTop: 20,
    },
    formBlock: {
      padding: 16,
    },
    fieldLabel: {
      fontSize: 13,
      color: t.textSecondary,
      marginBottom: 6,
    },
    fieldSpacing: {
      marginBottom: 14,
    },
    revokeButton: {
      backgroundColor: t.surfaceSecondary,
      borderWidth: 1,
      borderColor: t.border,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 8,
      minHeight: 32,
      justifyContent: 'center',
    },
    revokeButtonText: {
      color: t.error,
      fontSize: 12,
      fontWeight: '600',
    },
    revokedText: {
      color: t.textDisabled,
      fontSize: 12,
    },
  });
}
