// components/admin/AdminMfaRequired.tsx
//
// Shown in place of the admin console when the server requires a two-step
// (authenticator) sign-in for admin tools and this session has not done one.
// See lib/admin/admin-mfa-preflight.ts.
import { MaterialIcons } from '@expo/vector-icons';
import React, { useMemo } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAppTheme } from '../../hooks/use-app-theme';
import type { AppTheme } from '../../lib/themes/types';

interface Props {
  /** The account already has an authenticator: ask for the code. Otherwise: set one up. */
  hasVerifiedFactor: boolean | null;
  onEnterCode: () => void;
  onSetUp: () => void;
  onCheckAgain: () => void;
  onLeave: () => void;
}

export function AdminMfaRequired({ hasVerifiedFactor, onEnterCode, onSetUp, onCheckAgain, onLeave }: Props) {
  const { theme } = useAppTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const insets = useSafeAreaInsets();
  const enrolled = hasVerifiedFactor === true;

  return (
    <View style={[styles.container, { paddingTop: insets.top, paddingBottom: insets.bottom }]} testID="admin-mfa-required">
      <View style={styles.content}>
        <MaterialIcons name="verified-user" size={64} color={theme.primaryLight} />
        <Text style={styles.title} accessibilityRole="header">
          Confirm it is you
        </Text>
        <Text style={styles.body}>
          {enrolled
            ? 'Admin tools need your authenticator code. Enter it to continue.'
            : 'Admin tools now need two-step sign-in. Set up an authenticator app first, then sign in with its code.'}
        </Text>

        <TouchableOpacity
          style={styles.primaryButton}
          onPress={enrolled ? onEnterCode : onSetUp}
          accessibilityRole="button"
          testID={enrolled ? 'admin-mfa-enter-code' : 'admin-mfa-set-up'}
        >
          <Text style={styles.primaryButtonText}>{enrolled ? 'Enter my code' : 'Set up authenticator'}</Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.secondaryButton} onPress={onCheckAgain} accessibilityRole="button" testID="admin-mfa-check-again">
          <Text style={styles.secondaryButtonText}>I have done this, check again</Text>
        </TouchableOpacity>

        <TouchableOpacity onPress={onLeave} accessibilityRole="button" testID="admin-mfa-leave">
          <Text style={styles.leave}>Leave admin tools</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    container: { flex: 1, backgroundColor: theme.background },
    content: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 32, gap: 16 },
    title: { fontSize: 24, fontWeight: '700', color: theme.text, textAlign: 'center' },
    body: { fontSize: 15, color: theme.textSecondary, textAlign: 'center', lineHeight: 22, marginBottom: 8 },
    primaryButton: {
      alignSelf: 'stretch',
      alignItems: 'center',
      backgroundColor: theme.primary,
      paddingVertical: 16,
      paddingHorizontal: 24,
      borderRadius: 12,
    },
    primaryButtonText: { fontSize: 16, fontWeight: '600', color: theme.text },
    secondaryButton: {
      alignSelf: 'stretch',
      alignItems: 'center',
      backgroundColor: theme.surfaceSecondary,
      paddingVertical: 16,
      paddingHorizontal: 24,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: theme.border,
    },
    secondaryButtonText: { fontSize: 16, fontWeight: '600', color: theme.primaryLight },
    leave: { fontSize: 14, color: theme.textSecondary, paddingVertical: 8 },
  });
