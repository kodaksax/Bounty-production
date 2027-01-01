/**
 * Email Verification Banner
 * Displays a banner prompting users to verify their email
 */

import { MaterialIcons } from '@expo/vector-icons';
import React, { useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { resendVerification } from '../../lib/services/auth-service';
import { openEmailCodeSheet } from '../../lib/services/email-code-gate';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { withAlpha } from '../../lib/utils';

interface EmailVerificationBannerProps {
  email?: string;
  onDismiss?: () => void;
  /** A new email account that confirms with an emailed code (email-code-gate), not a link. */
  needsEmailCode?: boolean;
}

export const EMAIL_CODE_BANNER_COPY = {
  title: 'Confirm your email to post jobs',
  subtitle: 'We email you a 6-digit code. It takes a minute, and you only do it once.',
  action: 'Get a code',
};

export function EmailVerificationBanner({ email, onDismiss, needsEmailCode = false }: EmailVerificationBannerProps) {
  const { theme } = useAppThemeContext();
  const styles = React.useMemo(() => makeStyles(theme), [theme]);
  const [isResending, setIsResending] = useState(false);
  const [resendSuccess, setResendSuccess] = useState(false);
  const [resendFailed, setResendFailed] = useState(false);
  const [isDismissed, setIsDismissed] = useState(false);

  const handleResend = async () => {
    if (!email || isResending) return;

    setIsResending(true);
    setResendFailed(false);
    const result = await resendVerification(email);
    setIsResending(false);

    if (result.success) {
      setResendSuccess(true);
      setTimeout(() => setResendSuccess(false), 3000);
    } else {
      // The link stays available to try again; the reason is logged by
      // resendVerification, not shown.
      setResendFailed(true);
    }
  };

  const handleDismiss = () => {
    setIsDismissed(true);
    onDismiss?.();
  };

  if (isDismissed) return null;

  if (needsEmailCode) {
    return (
      <View style={styles.container} testID="email-code-banner">
        <View style={styles.content}>
          <View style={styles.iconContainer}>
            <MaterialIcons name="mark-email-unread" size={24} color={theme.warningText} />
          </View>
          <View style={styles.textContainer}>
            <Text style={styles.title}>{EMAIL_CODE_BANNER_COPY.title}</Text>
            <Text style={styles.subtitle}>{EMAIL_CODE_BANNER_COPY.subtitle}</Text>
            <TouchableOpacity accessibilityRole="button" onPress={() => openEmailCodeSheet()} style={styles.resendButton}>
              <Text style={styles.resendText}>{EMAIL_CODE_BANNER_COPY.action}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <View style={styles.content}>
        <View style={styles.iconContainer}>
          <MaterialIcons name="mark-email-unread" size={24} color={theme.warningText} />
        </View>
        <View style={styles.textContainer}>
          <Text style={styles.title}>Verify your email to unlock full access</Text>
          <Text style={styles.subtitle}>
            Check your inbox for the verification link. You cannot post bounties or withdraw funds until verified.
          </Text>
          {resendSuccess ? (
            <Text style={styles.successText}>✓ Verification email sent!</Text>
          ) : (
            <>
              {resendFailed && (
                <Text style={styles.errorText} accessibilityRole="alert">
                  We couldn&apos;t send the email. Check your connection and try again in a minute.
                </Text>
              )}
              <TouchableOpacity accessibilityRole="button"
                onPress={handleResend}
                disabled={isResending}
                style={styles.resendButton}
              >
                {isResending ? (
                  <ActivityIndicator size="small" color={theme.warningText} />
                ) : (
                  <Text style={styles.resendText}>Resend verification email</Text>
                )}
              </TouchableOpacity>
            </>
          )}
        </View>
      </View>
      <TouchableOpacity accessibilityRole="button" 
        onPress={handleDismiss} 
        style={styles.dismissButton}
        accessibilityLabel="Dismiss banner"
      >
        <MaterialIcons name="close" size={20} color={withAlpha(theme.text, 0.6)} />
      </TouchableOpacity>
    </View>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
  container: {
    flexDirection: 'row',
    backgroundColor: withAlpha(theme.warning, 0.15),
    borderLeftWidth: 4,
    borderLeftColor: theme.warning,
    paddingVertical: 12,
    paddingHorizontal: 16,
    marginHorizontal: 16,
    marginVertical: 8,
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
    color: theme.text,
    marginBottom: 4,
  },
  subtitle: {
    fontSize: 13,
    color: withAlpha(theme.text, 0.8),
    lineHeight: 18,
    marginBottom: 8,
  },
  resendButton: {
    alignSelf: 'flex-start',
    paddingVertical: 4,
  },
  resendText: {
    fontSize: 13,
    color: theme.warningText,
    fontWeight: '600',
    textDecorationLine: 'underline',
  },
  successText: {
    fontSize: 13,
    color: theme.primaryLight,
    fontWeight: '600',
  },
  errorText: {
    fontSize: 13,
    color: theme.errorText,
    lineHeight: 18,
    marginBottom: 4,
  },
  dismissButton: {
    padding: 4,
    marginLeft: 8,
  },
});
}
