/**
 * What "Contact support" shows when the support chat is unavailable (PostHog
 * Support switched off, identity secret missing, or the service down).
 *
 * Signed in: the older email form (contact-support edge function, sent to
 * support@ through Resend), with the job attached as before.
 * Signed out: that form needs an account, so a tap-to-email link instead.
 */
import { MaterialIcons } from '@expo/vector-icons';
import { SettingsScreenHeader } from 'components/ui/settings-screen-header';
import React, { useMemo } from 'react';
import { Linking, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAuthContext } from '../../hooks/use-auth-context';
import { SUPPORT_EMAIL } from '../../lib/constants/support';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { ContactSupportScreen } from '../settings/contact-support-screen';

export function SupportFallback({ onBack, bountyId, bountyTitle }: { onBack: () => void; bountyId?: string | null; bountyTitle?: string | null }) {
  const { isLoggedIn } = useAuthContext();
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);

  if (isLoggedIn) return <ContactSupportScreen onBack={onBack} bountyId={bountyId} bountyTitle={bountyTitle} />;

  return (
    <View style={s.screen} testID="support-fallback-guest">
      <SettingsScreenHeader icon="support-agent" title="Bounty support" onBack={onBack} />
      <View style={s.body}>
        <Text style={s.title}>Email the Bounty team</Text>
        <Text style={s.text}>Message support isn’t available right now. Email us and a real person will reply.</Text>
        <TouchableOpacity
          accessibilityRole="link"
          onPress={() => Linking.openURL(`mailto:${SUPPORT_EMAIL}`).catch(() => {})}
          style={s.button}
        >
          <MaterialIcons name="email" size={18} color={theme.onPrimary} />
          <Text style={s.buttonText}>{SUPPORT_EMAIL}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.background },
    body: { padding: 24 },
    title: { color: t.text, fontSize: 18, fontWeight: '700', marginBottom: 8 },
    text: { color: t.textSecondary, fontSize: 16, lineHeight: 22, marginBottom: 20 },
    button: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      backgroundColor: t.primary,
      borderRadius: 14,
      minHeight: 52,
      paddingHorizontal: 16,
    },
    buttonText: { color: t.onPrimary, fontSize: 16, fontWeight: '700' },
  });
}
