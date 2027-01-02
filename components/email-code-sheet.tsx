/**
 * "Confirm your email" code entry, shown once to a new email account before
 * its first post or offer (lib/services/email-code-gate.ts). Mounted once at
 * the app root; anything can open it with openEmailCodeSheet().
 *
 * Opening it sends the code straight away, so the person only has to type it.
 */
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  EMAIL_CODE_PATTERN,
  emailCodeRejectedMessage,
  emailCodeWaitMessage,
} from '../lib/auth/email-code-sign-in';
import {
  closeEmailCodeSheet,
  confirmEmailWithCode,
  getEmailCodeGateState,
  refreshEmailCodeRequired,
  resetEmailCodeGate,
  sendEmailConfirmationCode,
  subscribeEmailCodeGate,
} from '../lib/services/email-code-gate';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';
import { useAuth } from '../providers/auth-provider';
import { AppModal } from './ui/app-modal';

export const EMAIL_CODE_COPY = {
  title: 'Confirm your email',
  sent: (email: string) => `We sent a 6-digit code to ${email}. Enter it to post jobs and make offers.`,
  sending: (email: string) => `Sending a code to ${email}…`,
  noEmail: 'We could not find the email on your account. Sign out and back in, then try again.',
  sendFailed: "We couldn't send the code. Check your connection and try again.",
  confirmFailed: "We couldn't confirm your email. Try again in a moment.",
  confirm: 'Confirm',
  resend: 'Send a new code',
  resent: 'New code sent.',
  notNow: 'Not now',
  placeholder: '6-digit code',
};

export function EmailCodeSheetHost() {
  const gate = useSyncExternalStore(subscribeEmailCodeGate, getEmailCodeGateState, getEmailCodeGateState);
  const { session } = useAuth();
  const email = session?.user?.email ?? '';
  const userId = session?.user?.id ?? null;

  // Ask the server once per signed-in account; forget on sign-out.
  useEffect(() => {
    if (userId) void refreshEmailCodeRequired();
    else resetEmailCodeGate();
  }, [userId]);

  return <EmailCodeSheet visible={gate.sheetOpen} email={email} onClose={closeEmailCodeSheet} />;
}

interface EmailCodeSheetProps {
  visible: boolean;
  email: string;
  onClose: () => void;
}

export function EmailCodeSheet({ visible, email, onClose }: EmailCodeSheetProps) {
  const { theme } = useAppThemeContext();
  const styles = React.useMemo(() => makeStyles(theme), [theme]);
  const [code, setCode] = useState('');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [resent, setResent] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sentForOpenRef = useRef(false);

  const send = useCallback(
    async (isResend: boolean) => {
      if (!email || sending) return;
      setSending(true);
      setError(null);
      setResent(false);
      try {
        await sendEmailConfirmationCode(email, isResend);
        setSent(true);
        if (isResend) setResent(true);
      } catch (e) {
        setError(emailCodeWaitMessage(e) ?? EMAIL_CODE_COPY.sendFailed);
        // A wait message means a code already went out.
        if (emailCodeWaitMessage(e)) setSent(true);
      } finally {
        setSending(false);
      }
    },
    [email, sending]
  );

  // Send once each time the sheet opens.
  useEffect(() => {
    if (!visible) {
      sentForOpenRef.current = false;
      setCode('');
      setSent(false);
      setResent(false);
      setError(null);
      return;
    }
    if (!sentForOpenRef.current && email) {
      sentForOpenRef.current = true;
      void send(false);
    }
  }, [visible, email, send]);

  const canConfirm = EMAIL_CODE_PATTERN.test(code.trim()) && !confirming;

  const confirm = async () => {
    if (!canConfirm) return;
    setConfirming(true);
    setError(null);
    try {
      await confirmEmailWithCode(email, code.trim());
    } catch (e) {
      setError(emailCodeRejectedMessage(e) ?? EMAIL_CODE_COPY.confirmFailed);
    } finally {
      setConfirming(false);
    }
  };

  return (
    <AppModal visible={visible} onRequestClose={onClose} variant="dialog">
      <View style={styles.card} testID="email-code-sheet">
        <Text style={styles.title} accessibilityRole="header">
          {EMAIL_CODE_COPY.title}
        </Text>
        <Text style={styles.body}>
          {!email ? EMAIL_CODE_COPY.noEmail : sending && !sent ? EMAIL_CODE_COPY.sending(email) : EMAIL_CODE_COPY.sent(email)}
        </Text>
        {email ? (
          <>
            <TextInput
              testID="email-code-input"
              value={code}
              onChangeText={(t) => setCode(t.replace(/\D/g, '').slice(0, 10))}
              placeholder={EMAIL_CODE_COPY.placeholder}
              placeholderTextColor={theme.textSecondary}
              keyboardType="number-pad"
              textContentType="oneTimeCode"
              autoComplete="one-time-code"
              maxLength={10}
              style={styles.input}
              accessibilityLabel={EMAIL_CODE_COPY.placeholder}
              onSubmitEditing={confirm}
            />
            {error ? (
              <Text style={styles.error} accessibilityRole="alert">
                {error}
              </Text>
            ) : resent ? (
              <Text style={styles.note}>{EMAIL_CODE_COPY.resent}</Text>
            ) : null}
            <TouchableOpacity
              accessibilityRole="button"
              testID="email-code-confirm"
              onPress={confirm}
              disabled={!canConfirm}
              style={[styles.primary, !canConfirm && styles.primaryDisabled]}
            >
              {confirming ? (
                <ActivityIndicator color={theme.onPrimary} />
              ) : (
                <Text style={styles.primaryText}>{EMAIL_CODE_COPY.confirm}</Text>
              )}
            </TouchableOpacity>
            <TouchableOpacity
              accessibilityRole="button"
              testID="email-code-resend"
              onPress={() => send(true)}
              disabled={sending}
              style={styles.secondary}
            >
              <Text style={styles.secondaryText}>{EMAIL_CODE_COPY.resend}</Text>
            </TouchableOpacity>
          </>
        ) : null}
        <TouchableOpacity accessibilityRole="button" onPress={onClose} style={styles.secondary} testID="email-code-not-now">
          <Text style={styles.secondaryMuted}>{EMAIL_CODE_COPY.notNow}</Text>
        </TouchableOpacity>
      </View>
    </AppModal>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    card: {
      backgroundColor: theme.surface,
      borderRadius: 16,
      padding: 20,
      marginHorizontal: 24,
      gap: 12,
    },
    title: { color: theme.text, fontSize: 20, fontWeight: '700' },
    body: { color: theme.textSecondary, fontSize: 15, lineHeight: 21 },
    input: {
      borderWidth: 1,
      borderColor: theme.border,
      borderRadius: 10,
      paddingVertical: 12,
      paddingHorizontal: 14,
      fontSize: 22,
      letterSpacing: 6,
      color: theme.text,
      backgroundColor: theme.background,
      textAlign: 'center',
    },
    error: { color: theme.errorText, fontSize: 14 },
    note: { color: theme.textSecondary, fontSize: 14 },
    primary: {
      backgroundColor: theme.primary,
      borderRadius: 10,
      paddingVertical: 14,
      alignItems: 'center',
    },
    primaryDisabled: { opacity: 0.5 },
    primaryText: { color: theme.onPrimary, fontSize: 16, fontWeight: '600' },
    secondary: { paddingVertical: 8, alignItems: 'center' },
    secondaryText: { color: theme.primary, fontSize: 15, fontWeight: '600' },
    secondaryMuted: { color: theme.textSecondary, fontSize: 15 },
  });
}
