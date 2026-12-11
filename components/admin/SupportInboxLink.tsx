// components/admin/SupportInboxLink.tsx — the Support inbox's door on the
// People list (COM-03): "Support inbox · 3 open, oldest 2d". External
// accounts, like the list itself. A failed read says so instead of "0 open".
import { MaterialIcons } from '@expo/vector-icons';
import { useFocusEffect } from 'expo-router';
import React, { useCallback, useState } from 'react';
import { Text, TouchableOpacity } from 'react-native';
import { useAppTheme } from '../../hooks/use-app-theme';
import {
  supportInboxClient,
  supportLinkText,
  type SupportLinkState as State,
} from '../../lib/admin/supportInboxClient';

export function SupportInboxLink({ onPress }: { onPress: () => void }) {
  const { theme } = useAppTheme();
  const [state, setState] = useState<State>({ kind: 'loading' });

  useFocusEffect(
    useCallback(() => {
      let live = true;
      supportInboxClient
        .listCases('open', 'external', 1)
        .then((r) => live && setState({ kind: 'ok', open: r.counts.open + r.counts.inProgress, oldestAt: r.counts.oldestOpenAt }))
        .catch(() => live && setState({ kind: 'error' }));
      return () => {
        live = false;
      };
    }, [])
  );

  const busy = state.kind === 'ok' && state.open > 0;
  return (
    <TouchableOpacity
      onPress={onPress}
      accessibilityRole="link"
      accessibilityLabel={supportLinkText(state)}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        marginHorizontal: theme.spacing.lg,
        marginTop: theme.spacing.sm,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderWidth: 1,
        borderColor: busy ? theme.warning : theme.border,
        borderRadius: theme.radius.md,
        backgroundColor: theme.surface,
      }}
    >
      <MaterialIcons name="support-agent" size={18} color={busy ? theme.warning : theme.primary} />
      <Text style={{ flex: 1, fontSize: 14, color: state.kind === 'error' ? theme.warning : theme.text }}>
        {supportLinkText(state)}
      </Text>
      <MaterialIcons name="chevron-right" size={18} color={theme.textSecondary} />
    </TouchableOpacity>
  );
}
