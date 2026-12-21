/**
 * Verify the phone number Bounty calls use. Two steps: the number, then the
 * code texted to it. Uses the app's own phone verification
 * (lib/services/phone-verification-service.ts, Supabase Auth), so the number
 * that ends up verified is the account's phone everywhere in Bounty.
 * Content only, so it can sit inside the call sheet (one sheet, no modal
 * stacked on a modal).
 */
import * as React from 'react';
import { useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { PosterPalette } from '../../lib/themes/poster-palette';
import { numberSharingLine } from '../../lib/calls/call-copy';
import { trackPhoneVerification, type PhoneVerificationSource } from '../../lib/calls/call-analytics';
import { sendPhoneOTP, verifyPhoneOTP } from '../../lib/services/phone-verification-service';
import { PosterButton } from '../poster/poster-button';

const CODE_LENGTH = 6;

export function AddPhoneForm({
  source,
  otherName,
  onVerified,
  onCancel,
}: {
  /** Where the form is open, for usage analytics only. */
  source: PhoneVerificationSource;
  /** First name of the person they're about to call, for the sharing line. */
  otherName?: string | null;
  onVerified: () => void;
  onCancel: () => void;
}) {
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  const s = useMemo(() => makeStyles(p), [p]);
  const [step, setStep] = useState<'phone' | 'code'>('phone');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const codeRef = useRef<TextInput>(null);
  const digits = phone.replace(/\D/g, '');

  const send = async () => {
    if (busy) return;
    if (digits.length < 10) {
      setError("That doesn't look like a phone number. Check it and try again.");
      return;
    }
    setBusy(true);
    setError(null);
    const res = await sendPhoneOTP(phone);
    setBusy(false);
    trackPhoneVerification(source, res.success ? 'code_requested' : 'code_request_failed', res.error);
    if (!res.success) {
      setError(res.message || 'Something went wrong. Please try again.');
      return;
    }
    setCode('');
    setStep('code');
    setTimeout(() => codeRef.current?.focus(), 250);
  };

  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await verifyPhoneOTP(phone, code);
    setBusy(false);
    trackPhoneVerification(source, res.success ? 'verified' : 'code_rejected', res.error);
    if (!res.success) {
      setError(res.message || "That code isn't right. Check the text message and try again.");
      return;
    }
    onVerified();
  };

  return (
    <View style={s.wrap} testID="add-phone-form">
      {step === 'phone' ? (
        <>
          <Text style={s.body}>{numberSharingLine(otherName)}</Text>
          <Text style={s.label} nativeID="add-phone-label">
            Your mobile number
          </Text>
          <TextInput
            value={phone}
            onChangeText={(v) => {
              setPhone(v);
              if (error) setError(null);
            }}
            placeholder="(555) 555-0123"
            placeholderTextColor={p.ink2}
            keyboardType="phone-pad"
            textContentType="telephoneNumber"
            autoComplete="tel"
            maxLength={20}
            style={s.input}
            accessibilityLabel="Your mobile number"
            accessibilityLabelledBy="add-phone-label"
            editable={!busy}
            returnKeyType="send"
            onSubmitEditing={() => void send()}
            testID="add-phone-number"
          />
          <Text style={s.muted}>{"We'll text you a code to check it's your phone."}</Text>
        </>
      ) : (
        <>
          <Text style={s.body}>{`We texted a code to ${phone.trim()}. Type it here.`}</Text>
          <Text style={s.label} nativeID="add-phone-code-label">
            Code from the text
          </Text>
          <TextInput
            ref={codeRef}
            value={code}
            onChangeText={(v) => {
              setCode(v.replace(/\D/g, ''));
              if (error) setError(null);
            }}
            placeholder="123456"
            placeholderTextColor={p.ink2}
            keyboardType="number-pad"
            textContentType="oneTimeCode"
            autoComplete="sms-otp"
            maxLength={CODE_LENGTH}
            style={[s.input, s.code]}
            accessibilityLabel="Code from the text message"
            accessibilityLabelledBy="add-phone-code-label"
            editable={!busy}
            returnKeyType="done"
            onSubmitEditing={() => void confirm()}
            testID="add-phone-code"
          />
        </>
      )}

      {error ? (
        <Text style={s.error} accessibilityRole="alert" testID="add-phone-error">
          {error}
        </Text>
      ) : null}

      <View style={s.actions}>
        {step === 'phone' ? (
          <>
            <PosterButton
              label="Text me a code"
              icon="sms"
              onPress={() => void send()}
              loading={busy}
              loadingLabel="Sending the code"
              disabled={digits.length < 10}
              testID="add-phone-send"
            />
            <PosterButton kind="text" label="Not now" onPress={onCancel} disabled={busy} testID="add-phone-cancel" />
          </>
        ) : (
          <>
            <PosterButton
              label="Confirm"
              icon="check"
              onPress={() => void confirm()}
              loading={busy}
              loadingLabel="Checking the code"
              disabled={code.length !== CODE_LENGTH}
              testID="add-phone-confirm"
            />
            <PosterButton kind="text" label="Send a new code" onPress={() => void send()} disabled={busy} testID="add-phone-resend" />
            <PosterButton
              kind="text"
              label="Use a different number"
              onPress={() => {
                setStep('phone');
                setError(null);
              }}
              disabled={busy}
            />
          </>
        )}
      </View>
    </View>
  );
}

function makeStyles(p: PosterPalette) {
  return StyleSheet.create({
    wrap: { gap: 10 },
    body: { color: p.ink, fontSize: 17, lineHeight: 24 },
    label: { color: p.ink, fontSize: 15, fontWeight: '700', marginTop: 4 },
    muted: { color: p.ink2, fontSize: 15, lineHeight: 22 },
    input: {
      minHeight: 56,
      borderWidth: 1,
      borderColor: p.outline,
      borderRadius: 12,
      paddingHorizontal: 14,
      color: p.ink,
      backgroundColor: p.card,
      fontSize: 20,
    },
    code: { letterSpacing: 6, fontSize: 24 },
    error: { color: p.et, fontSize: 15, lineHeight: 22 },
    actions: { gap: 8, marginTop: 4 },
  });
}
