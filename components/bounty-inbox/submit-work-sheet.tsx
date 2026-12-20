/**
 * Bottom sheet a hunter opens from the "You're hired" / "Changes requested"
 * card to send their work back — the thread's reply move.
 *
 * The same note, photos and send as the job page (useWorkDraft, useSendWork),
 * so what was started in one can be finished in the other.
 */
import { MaterialIcons } from '@expo/vector-icons';
import React, { useMemo, useRef } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { PRIVATE_MEDIA_BUCKET, privateMediaFolder } from 'lib/services/private-media';
import { partialUploadCopy, restoredWorkCopy } from 'lib/utils/work-submission';
import { useAttachmentUpload } from '../../hooks/use-attachment-upload';
import { useSendWork } from '../../hooks/useSendWork';
import { useWorkDraft, type SentBackWork } from '../../hooks/useWorkDraft';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { KeyboardAvoidingScreen } from '../ui/keyboard-avoiding';
import { MediaImage } from '../ui/media-image';
import { withAlpha } from '../../lib/utils';
import { BusyLabel } from '../ui/loading';

interface Props {
  visible: boolean;
  bountyId: string;
  bountyTitle: string;
  hunterId: string | null;
  /** The poster's first name, when known. */
  posterFirst?: string | null;
  hasDispute: boolean;
  /** The version the poster sent back, to start the next one from. */
  sentBack?: SentBackWork | null;
  onClose: () => void;
  onSubmitted: () => void;
}

export function SubmitWorkSheet({
  visible,
  bountyId,
  bountyTitle,
  hunterId,
  posterFirst,
  hasDispute,
  sentBack,
  onClose,
  onSubmitted,
}: Props) {
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const insets = useSafeAreaInsets();
  // Kept on the device until it is sent: closing the sheet, or the phone
  // closing the app, loses nothing.
  const draft = useWorkDraft({ bountyId, hunterId, active: visible, loadSentBack: () => sentBack ?? null });
  const { message, setMessage, proofItems: proofs, setProofItems: setProofs } = draft;
  // Upload failures from the pick in progress (see addProof).
  const uploadFailuresRef = useRef(0);

  // requireRemote: a photo that only reached this device's cache is a failed
  // upload, never proof the poster can't open.
  const { pickAttachment, isUploading, isPicking } = useAttachmentUpload({
    // Often taken inside somebody's home: only the poster may open it.
    bucket: PRIVATE_MEDIA_BUCKET,
    folder: privateMediaFolder('proofs', bountyId, hunterId),
    maxSizeMB: 20,
    allowsMultiple: true,
    requireRemote: true,
    onError: () => {
      uploadFailuresRef.current += 1;
    },
  });

  // Held while the work is sending, so its result isn't lost behind a closed sheet.
  const requestClose = () => {
    if (sending) return;
    onClose();
  };

  const addProof = async () => {
    uploadFailuresRef.current = 0;
    try {
      const uploaded = await pickAttachment();
      const failed = uploadFailuresRef.current;
      // Nothing uploaded: the upload hook has already said why.
      if (!uploaded) return;
      const list = Array.isArray(uploaded) ? uploaded : [uploaded];
      setProofs(prev => [
        ...prev,
        ...list.map(u => ({
          id: u.id,
          type: u.mimeType?.startsWith('image/') ? ('image' as const) : ('file' as const),
          name: u.name,
          size: u.size,
          url: u.remoteUri,
          uri: u.uri,
          mimeType: u.mimeType,
        })),
      ]);
      // Some made it and some didn't: one message for the ones that didn't.
      if (failed > 0) {
        const copy = partialUploadCopy(failed);
        Alert.alert(copy.title, copy.message);
      }
    } catch {
      Alert.alert('Upload failed', 'Could not add proof. Please try again.');
    } finally {
      uploadFailuresRef.current = 0;
    }
  };

  const busyUploading = isUploading || isPicking;
  const { send, sending } = useSendWork({
    bountyId,
    hunterId,
    posterFirst,
    message,
    proofItems: proofs,
    uploading: busyUploading,
    reportOpen: hasDispute,
    addPhoto: () => void addProof(),
    removePhotos: items => setProofs(prev => prev.filter(p => !items.includes(p))),
    onSent: () => {
      void draft.clear();
      onClose();
      onSubmitted();
    },
    // The chat underneath shows what the job has become.
    afterRefused: onClose,
    inModal: true,
    screen: 'submit-work-sheet',
  });

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={requestClose}>
      <View style={s.backdrop} pointerEvents="none" />
      <KeyboardAvoidingScreen style={s.sheetWrap} offset={0}>
        <Pressable accessibilityRole="button" style={{ flex: 1 }} onPress={requestClose} accessibilityLabel="Close" />
        <View style={[s.sheet, { paddingBottom: Math.max(insets.bottom, 16) }]}>
          <View style={s.grabber} />
          <View style={s.headerRow}>
            <View style={s.headerIcon}>
              <MaterialIcons name="upload" size={20} color="#fff" />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={s.title}>{sentBack ? 'Send it again' : 'Send your work'}</Text>
              <Text style={s.subtitle} numberOfLines={1}>
                {bountyTitle}
              </Text>
            </View>
            <TouchableOpacity onPress={requestClose} disabled={sending} accessibilityRole="button" accessibilityLabel="Close">
              <MaterialIcons name="close" size={24} color={theme.textSecondary} />
            </TouchableOpacity>
          </View>

          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 14 }}>
            <View>
              {draft.restored ? (
                <Text style={s.kept} testID="work-draft-kept">
                  {restoredWorkCopy(!!message.trim(), proofs.length)}
                </Text>
              ) : null}
              <Text style={s.fieldLabel}>What did you do?</Text>
              <TextInput
                style={s.input}
                value={message}
                onChangeText={setMessage}
                placeholder="Describe your completed work…"
                placeholderTextColor={theme.textDisabled}
                multiline
                maxLength={1000}
                textAlignVertical="top"
                accessibilityLabel="Completion message"
              />
            </View>

            <View>
              <Text style={s.fieldLabel}>Proof</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10 }}>
                {proofs.map(p => (
                  <View key={p.id} style={s.proofTile}>
                    {p.type === 'image' && (p.url || p.uri) ? (
                      <MediaImage uri={p.uri || p.url} style={s.proofImage} contentFit="cover" />
                    ) : (
                      <View style={s.proofFile}>
                        <MaterialIcons name="insert-drive-file" size={26} color={theme.textSecondary} />
                        <Text style={s.proofName} numberOfLines={2}>
                          {p.name}
                        </Text>
                      </View>
                    )}
                    <TouchableOpacity
                      style={s.proofRemove}
                      onPress={() => setProofs(prev => prev.filter(x => x.id !== p.id))}
                      accessibilityRole="button"
                      accessibilityLabel={`Remove ${p.name}`}
                    >
                      <MaterialIcons name="close" size={14} color="#fff" />
                    </TouchableOpacity>
                  </View>
                ))}
                <TouchableOpacity
                  style={s.addTile}
                  onPress={addProof}
                  disabled={busyUploading}
                  accessibilityRole="button"
                  accessibilityLabel="Add proof"
                >
                  {busyUploading ? (
                    <ActivityIndicator color={theme.primary} />
                  ) : (
                    <>
                      <MaterialIcons name="add-photo-alternate" size={26} color={theme.primary} />
                      <Text style={s.addTileText}>Add</Text>
                    </>
                  )}
                </TouchableOpacity>
              </ScrollView>
            </View>

            <TouchableOpacity
              style={[s.submitBtn, (sending || hasDispute || busyUploading) && { opacity: 0.5 }]}
              onPress={send}
              disabled={sending || hasDispute || busyUploading}
              accessibilityRole="button"
              accessibilityLabel="Send for review"
            >
              {sending ? (
                <BusyLabel label="Sending…" color="#fff" textStyle={s.submitText} />
              ) : (
                <>
                  <Text style={s.submitText}>{hasDispute ? 'Locked (dispute open)' : busyUploading ? 'Uploading photo…' : 'Send for review'}</Text>
                  <MaterialIcons name={hasDispute ? 'lock' : 'send'} size={18} color="#fff" />
                </>
              )}
            </TouchableOpacity>
          </ScrollView>
        </View>
      </KeyboardAvoidingScreen>
    </Modal>
  );
}

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    backdrop: {
      ...StyleSheet.absoluteFillObject,
      backgroundColor: 'rgba(0,0,0,0.45)',
    },
    sheetWrap: {
      flex: 1,
      justifyContent: 'flex-end',
    },
    sheet: {
      backgroundColor: t.surface,
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      paddingHorizontal: 18,
      paddingTop: 10,
      maxHeight: '88%',
      borderWidth: 1,
      borderColor: t.border,
    },
    grabber: {
      alignSelf: 'center',
      width: 40,
      height: 5,
      borderRadius: 3,
      backgroundColor: t.border,
      marginBottom: 12,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      marginBottom: 16,
    },
    headerIcon: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: t.primary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    title: { color: t.text, fontSize: 18, fontWeight: '800' },
    subtitle: { color: t.textSecondary, fontSize: 13, marginTop: 2 },
    kept: { color: t.textSecondary, fontSize: 14, marginBottom: 10 },
    fieldLabel: {
      color: t.textSecondary,
      fontSize: 12,
      fontWeight: '700',
      textTransform: 'uppercase',
      letterSpacing: 0.6,
      marginBottom: 6,
    },
    input: {
      minHeight: 110,
      maxHeight: 200,
      borderRadius: 16,
      padding: 12,
      fontSize: 15,
      color: t.text,
      backgroundColor: t.surfaceSecondary,
      borderWidth: 1,
      borderColor: t.border,
    },
    proofTile: {
      width: 84,
      height: 84,
      borderRadius: 12,
      overflow: 'hidden',
      backgroundColor: t.surfaceSecondary,
      borderWidth: 1,
      borderColor: t.border,
    },
    proofImage: { width: '100%', height: '100%' },
    proofFile: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 6, gap: 4 },
    proofName: { color: t.textSecondary, fontSize: 12, textAlign: 'center' },
    proofRemove: {
      position: 'absolute',
      top: 4,
      right: 4,
      width: 20,
      height: 20,
      borderRadius: 10,
      backgroundColor: 'rgba(0,0,0,0.6)',
      alignItems: 'center',
      justifyContent: 'center',
    },
    addTile: {
      width: 84,
      height: 84,
      borderRadius: 12,
      borderWidth: 1.5,
      borderStyle: 'dashed',
      borderColor: t.primary,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 2,
    },
    addTileText: { color: t.primaryLight, fontSize: 12, fontWeight: '700' },
    submitBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      minHeight: 56,
      borderRadius: t.radius.xl,
      backgroundColor: t.primary,
      borderWidth: 1,
      borderColor: withAlpha(t.primary, 0.6),
      ...t.shadows.brand,
      marginTop: 4,
      marginBottom: 6,
    },
    submitText: { color: '#fff', fontSize: 16, fontWeight: '800' },
  });
}
