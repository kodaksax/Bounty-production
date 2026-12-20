/**
 * Bottom sheet a hunter opens from the "You're hired" / "Changes requested"
 * card to send their work back — the thread's reply move.
 *
 * Same backend sequence the old Work-in-progress → Review & Verify panels ran,
 * just in one step: markReady (if not already ready) then submitCompletion,
 * with the same duplicate-submission and open-dispute guards.
 */
import { MaterialIcons } from '@expo/vector-icons';
import React, { useEffect, useMemo, useRef, useState } from 'react';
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
import { completionService } from 'lib/services/completion-service';
import { reportError } from 'lib/services/monitoring';
import { PRIVATE_MEDIA_BUCKET, privateMediaFolder } from 'lib/services/private-media';
import { normalizeError } from 'lib/utils/app-error';
import {
  describeSubmissionRefusal,
  notUploadedProofCopy,
  partialUploadCopy,
  proofItemsNotUploaded,
} from 'lib/utils/work-submission';
import { useAttachmentUpload } from '../../hooks/use-attachment-upload';
import { useSingleFlight } from '../../hooks/useSingleFlight';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { KeyboardAvoidingScreen } from '../ui/keyboard-avoiding';
import { MediaImage } from '../ui/media-image';
import { withAlpha } from '../../lib/utils';
import { BusyLabel } from '../ui/loading';

type ProofItem = {
  id: string;
  type: 'image' | 'file';
  name: string;
  size?: number;
  uri?: string;
  remoteUri?: string;
  mimeType?: string;
};

interface Props {
  visible: boolean;
  bountyId: string;
  bountyTitle: string;
  hunterId: string | null;
  /** A ready record already exists, so markReady can be skipped. */
  alreadyReady: boolean;
  hasDispute: boolean;
  /** Prefill from the previous submission when resubmitting after a revision. */
  initialMessage?: string;
  initialProofs?: ProofItem[];
  isResubmission?: boolean;
  onClose: () => void;
  onSubmitted: () => void;
}

export function SubmitWorkSheet({
  visible,
  bountyId,
  bountyTitle,
  hunterId,
  alreadyReady,
  hasDispute,
  initialMessage,
  initialProofs,
  isResubmission,
  onClose,
  onSubmitted,
}: Props) {
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const insets = useSafeAreaInsets();
  const [message, setMessage] = useState('');
  const [proofs, setProofs] = useState<ProofItem[]>([]);
  const [submitting, setSubmitting] = useState(false);
  // The note and photos outlive closing the sheet (a stray tap on the
  // backdrop, or stepping away to check something). They start over from the
  // initial values only on the first open and after the work was sent.
  const startFreshRef = useRef(true);
  // The send itself runs once however many times it's tapped.
  const submitFlight = useSingleFlight();
  // Upload failures from the pick in progress (see addProof).
  const uploadFailuresRef = useRef(0);

  useEffect(() => {
    if (!visible || !startFreshRef.current) return;
    startFreshRef.current = false;
    setMessage(initialMessage ?? '');
    setProofs(initialProofs ?? []);
    // Reset only when the sheet opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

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
    if (submitting || submitFlight.busy) return;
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
          remoteUri: u.remoteUri,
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

  const submit = async () => {
    if (submitFlight.busy) return;
    if (!hunterId) {
      Alert.alert('Sign In Required', 'Your session is missing. Please sign in again and retry.');
      return;
    }
    if (hasDispute) {
      Alert.alert(
        'Submission Locked',
        'A dispute is currently open for this bounty. Submissions are paused until the dispute is resolved by an admin.'
      );
      return;
    }
    // A photo still uploading would be left out of the send.
    if (isUploading || isPicking) {
      Alert.alert('Upload in Progress', 'Please wait for your proof file to finish uploading before submitting.');
      return;
    }
    if (!message.trim()) {
      Alert.alert('Completion Message Required', 'Please add a message describing your completed work.');
      return;
    }
    // Proof the poster couldn't open (only on this device, e.g. carried over
    // from an earlier send) is never sent as if it were uploaded.
    const notUploaded = proofItemsNotUploaded(proofs);
    if (notUploaded.length > 0) {
      const copy = notUploadedProofCopy(notUploaded.length, 'The poster');
      Alert.alert(copy.title, copy.message, [
        { text: 'Keep editing', style: 'cancel' },
        {
          text: notUploaded.length === 1 ? 'Remove it' : 'Remove them',
          style: 'destructive',
          onPress: () => setProofs(prev => prev.filter(p => !notUploaded.includes(p))),
        },
      ]);
      return;
    }

    const perform = () => submitFlight.run(async () => {
      setSubmitting(true);
      try {
        const existing = await completionService.getSubmission(bountyId);
        if (existing && existing.status === 'pending' && existing.hunter_id === String(hunterId)) {
          Alert.alert(
            'Submission Pending',
            'You already have a pending submission. Please wait for the poster to review it.'
          );
          startFreshRef.current = true;
          onClose();
          onSubmitted();
          return;
        }
        if (!alreadyReady) {
          const ok = await completionService.markReady(bountyId, hunterId);
          if (!ok) throw new Error('Failed to mark ready');
        }
        const resp = await completionService.submitCompletion({
          bounty_id: bountyId,
          hunter_id: hunterId,
          message: message.trim(),
          proof_items: proofs as any,
        });
        if (!resp) throw new Error('Submission failed');
        startFreshRef.current = true;
        onClose();
        onSubmitted();
      } catch (err) {
        console.error('[SubmitWorkSheet] submit failed', err);
        // Refused for a reason sending again won't fix (the job was
        // cancelled, or isn't theirs any more): say which. The draft is kept.
        const refusal = describeSubmissionRefusal(err);
        if (refusal) {
          Alert.alert(refusal.title, refusal.message, [{ text: 'OK', onPress: onClose }]);
          return;
        }
        // A retry is safe: an existing pending submission is returned, not duplicated.
        const appError = normalizeError(err, {
          operation: 'completion.submit',
          workflow: 'bounty',
          kind: 'write',
          idempotent: true,
          userMessage: "Your work wasn't sent. Please try again.",
          unknownOutcomeMessage: "We couldn't confirm your work was sent. Close this and check the job before sending it again.",
        });
        reportError(appError, { screen: 'submit-work-sheet', recovery: 'retry_offered' });
        Alert.alert(appError.outcome === 'unknown' ? appError.title : "Couldn't submit your work", appError.message);
      } finally {
        setSubmitting(false);
      }
    });

    if (proofs.length === 0) {
      Alert.alert(
        'No Proof Attached',
        'You are submitting without any proof of completion. The poster may request revisions. Continue?',
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Submit Anyway', style: 'destructive', onPress: perform },
        ]
      );
    } else {
      perform();
    }
  };

  const busyUploading = isUploading || isPicking;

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
              <Text style={s.title}>{isResubmission ? 'Resubmit your work' : 'Submit your work'}</Text>
              <Text style={s.subtitle} numberOfLines={1}>
                {bountyTitle}
              </Text>
            </View>
            <TouchableOpacity onPress={requestClose} disabled={submitting} accessibilityRole="button" accessibilityLabel="Close">
              <MaterialIcons name="close" size={24} color={theme.textSecondary} />
            </TouchableOpacity>
          </View>

          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 14 }}>
            <View>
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
                    {p.type === 'image' && (p.remoteUri || p.uri) ? (
                      <MediaImage uri={p.uri || p.remoteUri} style={s.proofImage} contentFit="cover" />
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
              style={[s.submitBtn, (submitting || hasDispute || busyUploading) && { opacity: 0.5 }]}
              onPress={submit}
              disabled={submitting || hasDispute || busyUploading}
              accessibilityRole="button"
              accessibilityLabel="Send for review"
            >
              {submitting ? (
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
