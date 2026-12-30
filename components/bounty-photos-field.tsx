/**
 * Photos in the edit form (#1354). The same upload as the composer's photo
 * step (app/screens/CreateBounty/quick/StepPhotos.tsx), in the form's shape.
 */
import { MaterialIcons } from '@expo/vector-icons';
import React, { useEffect, useMemo, useRef } from 'react';
import { ActivityIndicator, Alert, Image, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAttachmentUpload } from '../hooks/use-attachment-upload';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';
import type { Attachment } from '../lib/types';
import { sanitizeErrorMessage } from '../lib/utils/error-messages';

interface BountyPhotosFieldProps {
  photos: Attachment[];
  onChange: (next: Attachment[]) => void;
  /** Saving waits for an upload that hasn't finished. */
  onBusyChange: (busy: boolean) => void;
  disabled?: boolean;
}

export function BountyPhotosField({ photos, onChange, onBusyChange, disabled = false }: BountyPhotosFieldProps) {
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);

  // onUploaded fires once per file from a callback captured on an earlier
  // render: append to the running list, not to that render's `photos`, or a
  // multi-select keeps only its last photo (as in StepPhotos).
  const photosRef = useRef(photos);
  photosRef.current = photos;

  const { isUploading, isPicking, filesDone, filesTotal, pickAttachment } = useAttachmentUpload({
    bucket: 'bounty-attachments',
    folder: 'bounties',
    allowedTypes: 'images',
    maxSizeMB: 10,
    allowsMultiple: true,
    onUploaded: (attachment) => {
      const next = [...photosRef.current, attachment];
      photosRef.current = next;
      onChange(next);
    },
    onError: (error) => Alert.alert("Couldn't add that photo", sanitizeErrorMessage(error)),
  });

  const busy = isUploading || isPicking;
  useEffect(() => {
    onBusyChange(busy);
    return () => onBusyChange(false);
  }, [busy, onBusyChange]);

  const locked = disabled || busy;

  return (
    <View style={styles.row}>
      {photos.map((photo, index) => (
        <View key={`${photo.id ?? 'photo'}-${index}`} style={styles.thumbWrapper}>
          <Image source={{ uri: photo.remoteUri || photo.uri }} style={styles.thumb} accessibilityLabel={`Photo ${index + 1}`} />
          <TouchableOpacity
            onPress={() => onChange(photos.filter((_, i) => i !== index))}
            disabled={locked}
            style={styles.remove}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            accessibilityRole="button"
            accessibilityLabel={`Remove photo ${index + 1}`}
          >
            <MaterialIcons name="close" size={14} color="#ffffff" />
          </TouchableOpacity>
        </View>
      ))}
      <TouchableOpacity
        onPress={() => void pickAttachment('photos')}
        disabled={locked}
        style={styles.add}
        accessibilityRole="button"
        accessibilityLabel="Add photos"
        accessibilityState={{ disabled: locked, busy }}
      >
        {busy ? (
          <ActivityIndicator color={theme.primary} />
        ) : (
          <MaterialIcons name="add-a-photo" size={22} color={theme.text} />
        )}
        <Text style={styles.addLabel}>
          {isUploading ? (filesTotal > 1 ? `${filesDone} of ${filesTotal}` : 'Adding…') : 'Add'}
        </Text>
      </TouchableOpacity>
    </View>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    row: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
    thumbWrapper: { width: 84, height: 84 },
    thumb: { width: 84, height: 84, borderRadius: 12, backgroundColor: theme.surfaceSecondary },
    remove: {
      position: 'absolute',
      top: -6,
      right: -6,
      width: 24,
      height: 24,
      borderRadius: 12,
      backgroundColor: 'rgba(34,38,44,0.85)',
      alignItems: 'center',
      justifyContent: 'center',
    },
    add: {
      width: 84,
      height: 84,
      borderRadius: 12,
      borderWidth: 1,
      borderStyle: 'dashed',
      borderColor: theme.border,
      backgroundColor: theme.surfaceSecondary,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
    },
    addLabel: { fontSize: 13, fontWeight: '600', color: theme.text },
  });
}
