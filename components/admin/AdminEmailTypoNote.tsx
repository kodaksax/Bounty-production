import React from 'react';
import { Text } from 'react-native';
import { useAppTheme } from '../../hooks/use-app-theme';
import { suggestEmailCorrection } from '../../lib/utils/auth-validation';

/**
 * Flags an address that looks mistyped (user@gmial.com), so support can see why
 * someone never gets a code or an email (#1272). Renders nothing otherwise.
 */
export function AdminEmailTypoNote({ email }: { email?: string | null }) {
  const { theme } = useAppTheme();
  const suggestion = email ? suggestEmailCorrection(email) : null;
  if (!suggestion) return null;
  return (
    <Text style={{ fontSize: 13, color: theme.warningText, marginTop: 2 }}>
      Possible typo. Did they mean {suggestion}?
    </Text>
  );
}
