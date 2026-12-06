import { MaterialIcons } from '@expo/vector-icons';
import React from 'react';
import { Text, View } from 'react-native';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';

interface ValidationMessageProps {
  message: string;
  type?: 'error' | 'warning' | 'info';
}

export function ValidationMessage({ message, type = 'error' }: ValidationMessageProps) {
  const { theme } = useAppThemeContext();
  const iconName = type === 'error' ? 'error' : type === 'warning' ? 'warning' : 'info';
  // Theme pairs, not Tailwind red/yellow/blue-400: those were ~2.7:1 on the
  // cream page, below AA for the message that explains what went wrong.
  const iconColor = type === 'error' ? theme.error : type === 'warning' ? theme.warning : theme.info;
  const textColor = type === 'error' ? theme.errorText : type === 'warning' ? theme.warningText : theme.infoText;

  return (
    <View className="flex-row items-start mt-2">
      <MaterialIcons name={iconName} size={16} color={iconColor} style={{ marginRight: 6, marginTop: 2 }} />
      <Text className="text-sm flex-1" style={{ color: textColor }}>
        {message}
      </Text>
    </View>
  );
}

export default ValidationMessage;
