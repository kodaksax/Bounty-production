/**
 * "Add details" (#1049): a sheet where the poster adds to the job description
 * after the terms are locked. What they write goes under the description as
 * "Added <date>: …". Nothing already there changes. See
 * lib/services/bounty-add-details.ts for the rule.
 */
import * as React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { PosterPalette } from '../../lib/themes/poster-palette';
import { MAX_ADDED_DETAILS_LENGTH, checkAddedDetails } from '../../lib/services/bounty-add-details';
import { describeBountyUpdateError } from '../../lib/services/bounty-update-error';
import { PosterSheet } from './overlays';
import { PosterButton } from './poster-button';

export function AddDetailsSheet({
  visible,
  currentDescription,
  hired,
  onClose,
  onSave,
}: {
  visible: boolean;
  /** What is there now, for the length check. The save re-reads it. */
  currentDescription: string | null | undefined;
  /** Someone is hired: the note talks about them, not about applicants. */
  hired: boolean;
  onClose: () => void;
  /** Saves the addition. A thrown error's message is shown in the sheet. */
  onSave: (text: string) => Promise<void>;
}) {
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  const s = useMemo(() => makeStyles(p), [p]);
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A fresh sheet each time it opens.
  useEffect(() => {
    if (visible) {
      setText('');
      setError(null);
      setSaving(false);
    }
  }, [visible]);

  const save = async () => {
    if (saving) return;
    const problem = checkAddedDetails(currentDescription, text);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave(text.trim());
    } catch (e) {
      setError(describeBountyUpdateError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <PosterSheet visible={visible} title="Add details" onClose={onClose} testID="add-details-sheet">
      <Text style={s.body}>
        {hired
          ? 'Add anything your helper should know. It goes under the job description with today\'s date.'
          : 'Add anything that helps people understand the job. It goes under the job description with today\'s date.'}
      </Text>
      <Text style={s.muted}>{"The price, place and time stay the same. What you wrote before doesn't change."}</Text>
      <TextInput
        value={text}
        onChangeText={(v) => {
          setText(v);
          if (error) setError(null);
        }}
        placeholder="For example: the trailer is 14 feet long, and the stump is about 36 inches across."
        placeholderTextColor={p.ink2}
        multiline
        maxLength={MAX_ADDED_DETAILS_LENGTH}
        style={s.input}
        accessibilityLabel="Details to add"
        editable={!saving}
        testID="add-details-input"
      />
      <Text style={s.count}>{`${text.trim().length}/${MAX_ADDED_DETAILS_LENGTH}`}</Text>
      {error ? (
        <Text style={s.error} accessibilityRole="alert" testID="add-details-error">
          {error}
        </Text>
      ) : null}
      <View style={s.actions}>
        <PosterButton
          label="Add to job"
          icon="post-add"
          onPress={() => void save()}
          loading={saving}
          loadingLabel="Adding details"
          disabled={!text.trim()}
          testID="add-details-save"
        />
        <PosterButton kind="text" label="Cancel" onPress={onClose} disabled={saving} />
      </View>
    </PosterSheet>
  );
}

function makeStyles(p: PosterPalette) {
  return StyleSheet.create({
    body: { color: p.ink, fontSize: 17, lineHeight: 24 },
    muted: { color: p.ink2, fontSize: 15, lineHeight: 22 },
    input: {
      minHeight: 120,
      borderWidth: 1,
      borderColor: p.outline,
      borderRadius: 12,
      padding: 12,
      color: p.ink,
      backgroundColor: p.card,
      fontSize: 17,
      lineHeight: 24,
      textAlignVertical: 'top',
    },
    count: { color: p.ink2, fontSize: 13, textAlign: 'right' },
    error: { color: p.et, fontSize: 15, lineHeight: 22 },
    actions: { gap: 8 },
  });
}
