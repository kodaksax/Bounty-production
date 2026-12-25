import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import React, { useMemo } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { AttachmentMeta } from '../../lib/services/database.types';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import { LiveText } from '../ui/live-motion';
import { makeDetailStyles } from './styles';

export interface DetailRow {
  label: string;
  value: string;
  note?: string;
  urgent?: boolean;
}

/** Label beside value; the value drops below its label when text is large. */
export function DetailRows({ rows }: { rows: DetailRow[] }) {
  const { theme } = useAppThemeContext();
  const d = useMemo(() => makeDetailStyles(theme), [theme]);
  if (rows.length === 0) return null;
  return (
    <View style={[d.divided, styles.list]}>
      {rows.map((row) => (
        <View key={row.label} style={styles.row}>
          <Text style={[d.body, styles.label, { color: theme.textSecondary }]}>{row.label}</Text>
          <View style={styles.value}>
            <LiveText style={[d.body, row.urgent && { color: theme.warningText, fontWeight: '600' }]}>
              {row.value}
            </LiveText>
            {!!row.note && <Text style={d.meta}>{row.note}</Text>}
          </View>
        </View>
      ))}
    </View>
  );
}

/** Files that aren't photos (photos are in the carousel). */
export function FileRows({ files, onOpen }: { files: AttachmentMeta[]; onOpen: (file: AttachmentMeta) => void }) {
  const { theme } = useAppThemeContext();
  const d = useMemo(() => makeDetailStyles(theme), [theme]);
  return (
    <View style={styles.files}>
      {files.map((file) => (
        <TouchableOpacity
          key={file.id}
          style={[d.row, d.divided, styles.file]}
          onPress={() => onOpen(file)}
          accessibilityRole="button"
        >
          <MaterialIcons name="description" size={22} color={theme.textSecondary} />
          <View style={d.flex}>
            <Text style={d.strong}>{file.name}</Text>
            <Text style={d.meta}>
              {file.size ? `${(file.size / (1024 * 1024)).toFixed(1)} MB` : 'Unknown size'}
            </Text>
          </View>
          <MaterialIcons name="chevron-right" size={22} color={theme.textSecondary} />
        </TouchableOpacity>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { marginTop: 16, paddingTop: 8 },
  row: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 12, paddingVertical: 6 },
  label: { minWidth: 88 },
  value: { flexGrow: 1, flexShrink: 1, flexBasis: 150 },
  files: { marginTop: 12 },
  file: { gap: 12, minHeight: 60, paddingVertical: 8 },
});
