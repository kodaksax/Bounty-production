import { MaterialIcons } from '@expo/vector-icons';
import React, { useEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { BountyRequirementsInput, CapabilityCatalog } from '../lib/capabilities';
import { capabilityService } from '../lib/services/capability-service';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import { makeDetailStyles } from './bounty-detail/styles';

/**
 * Read existing declarations even when editing is disabled for rollout.
 * The heading says whose expectations these are; what that does and doesn't
 * mean is one tap away.
 */
export function BountyRequirementsSummary({ value }: { value?: BountyRequirementsInput | null }) {
  const { theme } = useAppThemeContext();
  const d = useMemo(() => makeDetailStyles(theme), [theme]);
  const [catalog, setCatalog] = useState<CapabilityCatalog | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let active = true;
    setCatalog(null);
    if (value) capabilityService.catalog(value.taxonomy_version).then(next => { if (active) setCatalog(next); }).catch(() => {});
    return () => { active = false; };
  }, [value]);
  if (!value) return null;
  return (
    <View style={[d.divided, styles.wrap]}>
      <TouchableOpacity
        style={[d.row, styles.heading]}
        onPress={() => setOpen(v => !v)}
        accessibilityRole="button"
        accessibilityHint="Explains what these mean"
        accessibilityState={{ expanded: open }}
        testID="requirements-info"
      >
        <Text style={[d.strong, styles.title]}>What the poster asks for</Text>
        <MaterialIcons name="info-outline" size={18} color={theme.textSecondary} />
      </TouchableOpacity>
      {open && (
        <Text style={[d.meta, styles.note]}>
          Poster expectations only, not verified qualifications. Applications are not automatically screened against these yet.
        </Text>
      )}
      <Text style={d.body}>{catalog?.tasks.find(task => task.id === value.task_id)?.label || value.task_id}</Text>
      {value.terms.map(term => (
        <Text key={term.term_id} style={d.body}>
          {term.importance === 'required' ? 'Required' : 'Preferred'}: {catalog?.terms.find(item => item.id === term.term_id)?.label || term.term_id}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { marginTop: 12, paddingTop: 4 },
  heading: { gap: 6, minHeight: 44 },
  title: { flexShrink: 1 },
  note: { marginBottom: 8 },
});
