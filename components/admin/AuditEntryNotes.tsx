// components/admin/AuditEntryNotes.tsx
//
// Correction notes on an admin_action_log entry (FIN-02 follow-up). The log
// is append-only: a note never edits the entry, it is a new row that points at
// it (admin_add_action_log_note). Shown in the Audit Log detail sheet.
//
// Kept as its own component with its own state so typing does not re-render
// (and remount) the parent's detail modal.
import React, { useMemo, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useAppTheme } from '../../hooks/use-app-theme';
import { auditLogService } from '../../lib/services/audit-log-service';
import type { AppTheme } from '../../lib/themes/types';
import type { AuditLogEntry } from '../../lib/types-admin';

export function AuditEntryNotes({
  entry,
  onSaved,
}: {
  entry: AuditLogEntry;
  /** Called after a note is saved, so the list can reload. */
  onSaved?: () => void;
}) {
  const { theme } = useAppTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: 'error' | 'ok'; text: string } | null>(null);
  const inFlight = useRef(false);

  // Only admin_action_log entries can carry notes, and not notes themselves.
  const canNote = !!entry.sourceId && entry.metadata?.action_type !== 'correction_note';
  if (!canNote) return null;

  const save = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setMessage(null);
    try {
      const result = await auditLogService.addCorrectionNote(entry.sourceId!, draft);
      if (result.success) {
        setDraft('');
        setMessage({ tone: 'ok', text: 'Note added. The original entry is unchanged.' });
        onSaved?.();
      } else {
        setMessage({ tone: 'error', text: result.error });
      }
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  return (
    <View style={styles.section}>
      <Text style={styles.label}>Correction notes</Text>
      {(entry.notes ?? []).length === 0 ? (
        <Text style={styles.muted}>No notes on this entry.</Text>
      ) : (
        (entry.notes ?? []).map((n) => (
          <View key={n.id} style={styles.note}>
            <Text style={styles.noteText}>{n.text}</Text>
            <Text style={styles.muted}>
              {new Date(n.timestamp).toLocaleString()}
              {n.actorId ? ` · by ${n.actorId.slice(0, 8)}` : ''}
            </Text>
          </View>
        ))
      )}
      <TextInput
        style={styles.input}
        value={draft}
        onChangeText={setDraft}
        placeholder="Add a correction (e.g. who actually ran this). The entry itself is never edited."
        placeholderTextColor={theme.textSecondary}
        multiline
        maxLength={2000}
        editable={!saving}
        accessibilityLabel="Correction note"
      />
      <TouchableOpacity
        style={[styles.button, (!draft.trim() || saving) && styles.buttonDisabled]}
        onPress={save}
        disabled={!draft.trim() || saving}
        accessibilityRole="button"
      >
        {saving ? (
          <ActivityIndicator color={theme.onPrimary} />
        ) : (
          <Text style={styles.buttonText}>Add note</Text>
        )}
      </TouchableOpacity>
      {message ? (
        <Text style={[styles.muted, { color: message.tone === 'error' ? theme.error : theme.primaryLight }]}>
          {message.text}
        </Text>
      ) : null}
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    section: { marginTop: 8, marginBottom: 20, gap: 8 },
    label: {
      fontSize: 13,
      fontWeight: '600',
      color: theme.textSecondary,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
    },
    muted: { fontSize: 13, color: theme.textSecondary, lineHeight: 18 },
    note: {
      padding: 12,
      borderRadius: 10,
      backgroundColor: theme.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.border,
      gap: 4,
    },
    noteText: { fontSize: 15, color: theme.text, lineHeight: 21 },
    input: {
      minHeight: 72,
      padding: 12,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: theme.border,
      backgroundColor: theme.surfaceSecondary,
      color: theme.text,
      fontSize: 15,
      textAlignVertical: 'top',
    },
    button: {
      alignSelf: 'flex-start',
      minHeight: 44,
      paddingHorizontal: 18,
      borderRadius: 10,
      backgroundColor: theme.primary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    buttonDisabled: { opacity: 0.5 },
    buttonText: { color: theme.onPrimary, fontSize: 15, fontWeight: '600' },
  });
