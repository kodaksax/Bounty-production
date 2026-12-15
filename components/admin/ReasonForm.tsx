// components/admin/ReasonForm.tsx — an inline "why?" field for decisions that
// must carry a reason (SEC-07): resolving a support case, deciding a report,
// removing a block, revoking a warning.
//
// Inline on purpose: the console's confirm sheet has no text field, and
// React Native's Alert.prompt does not exist on Android or web. Same look as
// Today's snooze note.
import { MaterialIcons } from '@expo/vector-icons';
import React, { useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useAppTheme } from '../../hooks/use-app-theme';

export function AdminPillButton({
  icon,
  label,
  onPress,
  disabled,
  tone = 'default',
}: {
  icon: keyof typeof MaterialIcons.glyphMap;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  tone?: 'default' | 'danger' | 'success';
}) {
  const { theme } = useAppTheme();
  const color = tone === 'danger' ? theme.error : tone === 'success' ? theme.success : theme.primary;
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
      style={[styles.pill, { borderColor: theme.border, opacity: disabled ? 0.5 : 1 }]}
    >
      <MaterialIcons name={icon} size={16} color={color} />
      <Text style={{ fontSize: 13, color: theme.text }}>{label}</Text>
    </TouchableOpacity>
  );
}

export interface ReasonFormProps {
  /** Shown above the field, e.g. "Why remove this block?" */
  prompt: string;
  placeholder: string;
  submitLabel: string;
  busyLabel?: string;
  /** Empty text is refused unless this is false. */
  required?: boolean;
  maxLength?: number;
  multiline?: boolean;
  icon?: keyof typeof MaterialIcons.glyphMap;
  tone?: 'default' | 'danger' | 'success';
  /** Throw to keep the form open (the caller shows the error). */
  onSubmit: (text: string) => Promise<void>;
  onCancel: () => void;
}

export function ReasonForm({
  prompt,
  placeholder,
  submitLabel,
  busyLabel,
  required = true,
  maxLength = 500,
  multiline = false,
  icon = 'check',
  tone = 'default',
  onSubmit,
  onCancel,
}: ReasonFormProps) {
  const { theme } = useAppTheme();
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const blocked = saving || (required && !text.trim());

  const submit = async () => {
    if (blocked) return;
    setSaving(true);
    try {
      await onSubmit(text.trim());
      setText('');
    } catch {
      // The caller already said what went wrong; keep what was typed.
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={{ gap: 8, marginTop: 8 }}>
      <Text style={{ fontSize: 12, fontWeight: '600', color: theme.textSecondary }}>{prompt}</Text>
      <TextInput
        value={text}
        onChangeText={setText}
        placeholder={placeholder}
        placeholderTextColor={theme.textSecondary}
        maxLength={maxLength}
        multiline={multiline}
        autoFocus
        accessibilityLabel={prompt}
        style={[
          styles.input,
          multiline ? { minHeight: 88, textAlignVertical: 'top' } : null,
          {
            color: theme.text,
            borderColor: theme.border,
            backgroundColor: theme.surfaceSecondary,
            borderRadius: theme.radius.md,
          },
        ]}
      />
      <View style={styles.row}>
        <AdminPillButton
          icon={icon}
          label={saving ? busyLabel ?? 'Saving…' : submitLabel}
          onPress={submit}
          disabled={blocked}
          tone={tone}
        />
        <AdminPillButton icon="close" label="Cancel" onPress={onCancel} disabled={saving} />
        <Text style={{ fontSize: 11, color: theme.textSecondary, marginLeft: 'auto' }}>
          {required ? 'Required · ' : ''}saved with your name
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 36,
  },
  input: { borderWidth: 1, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14, minHeight: 44 },
});
