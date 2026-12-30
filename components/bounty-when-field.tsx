/**
 * "When" in the edit form (#1354): the composer's timing choices as chips.
 * What each one stores is lib/utils/edit-schedule.ts.
 */
import DateTimePicker, { type DateTimePickerEvent } from '@react-native-community/datetimepicker';
import React, { useMemo, useState } from 'react';
import { Platform, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';
import { withAlpha } from '../lib/utils';
import {
  scheduleForChoice,
  scheduleForDate,
  whenChoiceOf,
  type EditSchedule,
  type WhenChoice,
} from '../lib/utils/edit-schedule';
import { isDraftSchedulePast } from '../lib/utils/schedule-utils';

interface BountyWhenFieldProps {
  value: EditSchedule;
  onChange: (next: EditSchedule) => void;
  disabled?: boolean;
}

const CHOICES: { key: WhenChoice; label: string }[] = [
  { key: 'asap', label: 'ASAP' },
  { key: 'today', label: 'Today' },
  { key: 'tomorrow', label: 'Tomorrow' },
  { key: 'flexible', label: "I'm flexible" },
  { key: 'custom', label: 'Pick a date' },
];

/** "Sat, Jan 3", or "Sat, Jan 3 – Sun, Jan 4" for more than one day. */
function dateLabel({ startDate, endDate }: EditSchedule): string | null {
  if (!startDate) return null;
  const day = (iso: string) =>
    new Date(iso).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const first = day(startDate);
  const last = endDate ? day(endDate) : first;
  return first === last ? first : `${first} – ${last}`;
}

export function BountyWhenField({ value, onChange, disabled = false }: BountyWhenFieldProps) {
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const [calendarOpen, setCalendarOpen] = useState(false);

  const selected = whenChoiceOf(value);
  const past = isDraftSchedulePast(value);
  const customLabel = selected === 'custom' ? dateLabel(value) : null;
  const pickerDate = selected && value.startDate ? new Date(value.startDate) : new Date();
  // The calendar has no web version (the library renders nothing there).
  const choices = Platform.OS === 'web' ? CHOICES.filter((c) => c.key !== 'custom' || selected === 'custom') : CHOICES;

  const choose = (choice: WhenChoice) => {
    if (choice !== 'custom') {
      setCalendarOpen(false);
      onChange(scheduleForChoice(choice));
      return;
    }
    setCalendarOpen(true);
    // The iPhone wheel reports only a change, so leaving it on the date it
    // opens on would choose nothing. Android's dialog has its own OK.
    if (Platform.OS === 'ios' && selected !== 'custom') onChange(scheduleForDate(pickerDate));
  };

  const handlePicked = (event: DateTimePickerEvent, date?: Date) => {
    if (Platform.OS === 'android') setCalendarOpen(false);
    // A cancelled Android calendar still passes a date.
    if (!date || event.type === 'dismissed') return;
    onChange(scheduleForDate(date));
  };

  return (
    <View>
      {past ? (
        <Text style={styles.past}>
          The time you set has passed, so hunters can&apos;t see this job in the feed. Pick a new one.
        </Text>
      ) : null}
      <View style={styles.chips} accessibilityRole="radiogroup">
        {choices.map((choice) => {
          const active = selected === choice.key;
          return (
            <TouchableOpacity
              key={choice.key}
              onPress={() => choose(choice.key)}
              disabled={disabled}
              activeOpacity={0.85}
              style={[styles.chip, active && styles.chipActive]}
              accessibilityRole="radio"
              accessibilityLabel={choice.key === 'custom' && customLabel ? `Date: ${customLabel}` : choice.label}
              accessibilityState={{ checked: active, disabled }}
              testID={`edit-when-${choice.key}`}
            >
              <Text style={[styles.chipLabel, active && styles.chipLabelActive]}>
                {choice.key === 'custom' && customLabel ? customLabel : choice.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>
      {calendarOpen && Platform.OS === 'android' ? (
        <DateTimePicker value={pickerDate} mode="date" minimumDate={new Date()} onChange={handlePicked} />
      ) : null}
      {calendarOpen && Platform.OS === 'ios' ? (
        <DateTimePicker
          value={pickerDate}
          mode="date"
          display="spinner"
          minimumDate={new Date()}
          onChange={handlePicked}
          textColor={theme.text}
          themeVariant={theme.isDark ? 'dark' : 'light'}
          disabled={disabled}
        />
      ) : null}
    </View>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    past: { marginBottom: 10, fontSize: 14, lineHeight: 20, color: theme.warningText },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    chip: {
      minHeight: 44,
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderRadius: 22,
      borderWidth: 1,
      borderColor: theme.border,
      backgroundColor: theme.surfaceSecondary,
      justifyContent: 'center',
    },
    chipActive: {
      borderColor: theme.primary,
      backgroundColor: withAlpha(theme.primary, theme.isDark ? 0.22 : 0.12),
    },
    chipLabel: { fontSize: 15, fontWeight: '600', color: theme.text },
    chipLabelActive: { color: theme.primaryLight },
  });
}
