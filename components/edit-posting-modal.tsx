import { MaterialIcons } from "@expo/vector-icons";
import type { Bounty } from "lib/services/database.types";
import { describeBountyUpdateError } from "lib/services/bounty-update-error";
import React, { useState, useMemo } from 'react';
import {
  Modal,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardAvoidingScreen, KeyboardAwareScrollView } from "./ui/keyboard-avoiding";
import { useBountyExactLocation } from "../hooks/useBountyExactLocation";
import { usePostingPolicy } from "../hooks/usePostingPolicy";
import { useAppThemeContext } from "../lib/themes/AppThemeContext";
import type { AppTheme } from "../lib/themes/types";
import { trustSafetyStrings } from "../lib/strings/trust-safety";
import { validateContactInfo } from "../lib/utils/bounty-validation";
import {
  formatAmountForInput,
  parseAmountInput,
  sanitizeAmountInput,
} from "../lib/utils/bounty-amount-input";
import { detectOffPlatformRisk } from "../lib/utils/off-platform-risk";
import { TrustSafetyNotice } from "./ui/trust-safety-notice";
import { BountyRequirementsEditor } from './bounty-requirements-editor';
import { describeEditedLocation } from '../lib/services/bounty-edited-location';
import type { BountyRequirementsInput } from '../lib/capabilities';
import { BusyLabel } from './ui/loading'
import { BountyPhotosField } from './bounty-photos-field';
import { BountyWhenField } from './bounty-when-field';
import { photosOfBounty, photoUpdates } from '../lib/utils/bounty-photos';
import { scheduleOfBounty, scheduleUpdates, type EditSchedule } from '../lib/utils/edit-schedule';
import type { Attachment } from '../lib/types';

interface EditPostingModalProps {
  visible: boolean;
  bounty: Bounty;
  onClose: () => void;
  onSave: (updates: Partial<Bounty>) => Promise<void>;
}

export function EditPostingModal({
  visible,
  bounty,
  onClose,
  onSave,
}: EditPostingModalProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  // The posting policy is enforced by an INSERT-only trigger, so an edit is
  // the one place a poster could still turn a listing into For Honor (or drop
  // it below the minimum) while the server has those disabled. Offer only what
  // a new post could be; a bounty that is already For Honor keeps its toggle.
  const { honorPostsEnabled, minimumAmount } = usePostingPolicy();
  const canToggleForHonor = honorPostsEnabled || !!bounty.is_for_honor;

  // bounty.location is only the public "City, ST" label; the poster edits
  // their real address, which comes from the access-checked RPC.
  const { exact: exactLocation } = useBountyExactLocation(bounty?.id, visible);
  const initialLocation = exactLocation?.location || bounty.location || "";

  const saved = {
    title: bounty.title || "",
    description: bounty.description || "",
    amount: bounty.amount || 0,
    isForHonor: bounty.is_for_honor || false,
    location: initialLocation,
  };
  const [formData, setFormData] = useState(saved);
  // Text of the amount field, kept separately from the numeric amount so the
  // poster can type a decimal point and cents ("12.50", "0.50") — rendering
  // the number straight back dropped the point on the next keystroke.
  const [amountText, setAmountText] = useState(() => formatAmountForInput(saved.amount));
  // What each field held when the poster last saw it untouched. Only fields
  // that differ from this are theirs to save.
  const [baseline, setBaseline] = useState(saved);
  const [requirements, setRequirements] = useState<BountyRequirementsInput | null | undefined>(bounty.requirements_payload);
  const [category, setCategory] = useState(bounty.category || '');
  const [requirementsChanged, setRequirementsChanged] = useState(false);
  // The poster's new time and photos, or null while they haven't touched them:
  // then the form shows the bounty's own, and saves neither.
  const [newSchedule, setNewSchedule] = useState<EditSchedule | null>(null);
  const [newPhotos, setNewPhotos] = useState<Attachment[] | null>(null);
  const [photosBusy, setPhotosBusy] = useState(false);
  const schedule = newSchedule ?? scheduleOfBounty(bounty);
  const photos = newPhotos ?? photosOfBounty(bounty);

  // Opening the form, or opening it for another bounty, starts it fresh. While
  // it is open the bounty can change underneath it (an offer arrives, the
  // poster's other phone saves something): fields they haven't touched follow,
  // and what they have typed stays.
  const openedForRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!visible) {
      openedForRef.current = null;
      return;
    }
    const opening = openedForRef.current !== String(bounty.id);
    openedForRef.current = String(bounty.id);
    if (opening) {
      setFormData(saved);
      setBaseline(saved);
      setAmountText(formatAmountForInput(saved.amount));
      setError(null);
      setRequirementsChanged(false);
      setNewSchedule(null);
      setNewPhotos(null);
    } else {
      const follow = <K extends keyof typeof saved>(form: typeof saved, key: K) =>
        form[key] === baseline[key] ? { [key]: saved[key] } : null;
      const keys = Object.keys(saved) as (keyof typeof saved)[];
      setFormData(prev => Object.assign({}, prev, ...keys.map(key => follow(prev, key))));
      setBaseline(prev => Object.assign({}, prev, ...keys.map(key => follow(formData, key))));
    }
    if (opening || !requirementsChanged) {
      setRequirements(bounty.requirements_payload);
      setCategory(bounty.category || '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the bounty changes, not on typing
  }, [
    visible,
    bounty.id,
    saved.title,
    saved.description,
    saved.amount,
    saved.isForHonor,
    saved.location, // the exact address usually lands just after opening
    bounty.category,
    JSON.stringify(bounty.requirements_payload ?? null),
  ]);
  // Follow the amount when it changes from outside the field (the modal
  // opening for another bounty, or the untouched field following a change).
  // Typing "12." or "12.50" echoes the same number back, so the text lives on.
  React.useEffect(() => {
    setAmountText((prev) =>
      parseAmountInput(prev) === formData.amount ? prev : formatAmountForInput(formData.amount)
    );
  }, [formData.amount]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    // Validation
    if (!formData.title.trim()) {
      setError("Title is required");
      return;
    }
    if (!formData.description.trim()) {
      setError("Description is required");
      return;
    }
    const contactError = validateContactInfo(formData.title, formData.description);
    if (contactError) {
      setError(contactError);
      return;
    }
    if (formData.amount <= 0 && !formData.isForHonor) {
      setError("Amount must be greater than 0");
      return;
    }
    // Only a changed amount must meet today's minimum: a listing posted before
    // the minimum existed can still have its title or description edited.
    const amountChanged =
      formData.amount !== baseline.amount || formData.isForHonor !== baseline.isForHonor;
    if (!formData.isForHonor && amountChanged && formData.amount < minimumAmount) {
      setError(`Amount must be at least $${minimumAmount}`);
      return;
    }

    try {
      setIsSubmitting(true);
      setError(null);

      // Only what the poster changed: sending the rest back would undo an
      // edit made elsewhere since this form opened. For the location it would
      // also replace the stored private address with the public label.
      const address = formData.location.trim();
      const updates: Partial<Bounty> = {
        ...(requirementsChanged ? { category, requirements_payload: requirements } : {}),
        ...(formData.title !== baseline.title ? { title: formData.title.trim() } : {}),
        ...(formData.description !== baseline.description
          ? { description: formData.description.trim() }
          : {}),
        ...(amountChanged
          ? {
              amount: formData.isForHonor ? 0 : formData.amount,
              is_for_honor: formData.isForHonor,
            }
          : {}),
        ...(address && address !== baseline.location.trim()
          ? await describeEditedLocation(address, bounty.work_type)
          : {}),
        ...(newSchedule ? scheduleUpdates(newSchedule) : {}),
        ...(newPhotos ? photoUpdates(newPhotos) : {}),
      };
      if (Object.keys(updates).length > 0) await onSave(updates);

      onClose();
    } catch (err) {
      // Callers throw the server's reason as a plain sentence
      // (BountyUpdateError); anything else is classified the same way so a
      // raw PostgREST string never reaches the poster.
      setError(describeBountyUpdateError(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleClose = () => {
    if (!isSubmitting) {
      // Reset form data to original values
      setFormData(saved);
      setBaseline(saved);
      setAmountText(formatAmountForInput(saved.amount));
      setNewSchedule(null);
      setNewPhotos(null);
      setError(null);
      onClose();
    }
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={handleClose}
    >
      {/* RN's KeyboardAvoidingView computes no overlap inside a <Modal>, so the
          lower fields sat under the iOS keyboard (same root cause as GitHub
          #750; see docs/KEYBOARD_AVOIDANCE_STANDARD.md). */}
      <KeyboardAvoidingScreen style={styles.container}>
        <View style={styles.overlay}>
          <View style={styles.modal}>
            {/* Header */}
            <View style={styles.header}>
              <Text style={styles.title}>Edit Posting</Text>
              <TouchableOpacity accessibilityLabel="Close" accessibilityRole="button"
                onPress={handleClose}
                disabled={isSubmitting}
                style={styles.closeButton}
              >
                <MaterialIcons name="close" size={24} color={theme.text} />
              </TouchableOpacity>
            </View>

            <KeyboardAwareScrollView
              style={styles.content}
              contentContainerStyle={[
                styles.contentContainer,
                // ensure actions aren't clipped behind bottom nav / home indicator
                { paddingBottom: Math.max(insets.bottom, 16) + 60 },
              ]}
            >
              {detectOffPlatformRisk(`${formData.title} ${formData.description}`) && (
                <TrustSafetyNotice message={trustSafetyStrings.posting} urgent />
              )}
              {/* Title */}
              <View style={styles.field}>
                <Text style={styles.label}>Title *</Text>
                <TextInput
                  style={styles.input}
                  placeholder="Enter title"
                  placeholderTextColor={theme.textDisabled}
                  value={formData.title}
                  onChangeText={(text) =>
                    setFormData({ ...formData, title: text })
                  }
                  maxLength={100}
                  editable={!isSubmitting}
                />
              </View>

              {/* Description */}
              <BountyRequirementsEditor category={category} value={requirements} disabled={isSubmitting}
                onChange={(nextCategory, nextRequirements) => {
                  setCategory(nextCategory); setRequirements(nextRequirements); setRequirementsChanged(true);
                }} />
              <View style={styles.field}>
                <Text style={styles.label}>Description *</Text>
                <TextInput
                  style={[styles.input, styles.textArea]}
                  placeholder="Describe what you need"
                  placeholderTextColor={theme.textDisabled}
                  value={formData.description}
                  onChangeText={(text) =>
                    setFormData({ ...formData, description: text })
                  }
                  multiline
                  numberOfLines={4}
                  maxLength={1000}
                  editable={!isSubmitting}
                />
              </View>

              {/* When */}
              <View style={styles.field}>
                <Text style={styles.label}>When do you need it?</Text>
                <BountyWhenField value={schedule} onChange={setNewSchedule} disabled={isSubmitting} />
              </View>

              {/* Photos */}
              <View style={styles.field}>
                <Text style={styles.label}>Photos (optional)</Text>
                <BountyPhotosField
                  photos={photos}
                  onChange={setNewPhotos}
                  onBusyChange={setPhotosBusy}
                  disabled={isSubmitting}
                />
              </View>

              {/* For Honor toggle */}
              {canToggleForHonor && (
                <TouchableOpacity accessibilityRole="button"
                  style={styles.toggleRow}
                  onPress={() =>
                    setFormData({ ...formData, isForHonor: !formData.isForHonor })
                  }
                  disabled={isSubmitting}
                >
                  <View style={styles.toggleLeft}>
                    <MaterialIcons name="favorite" size={20} color={theme.primaryLight} />
                    <Text style={styles.toggleLabel}>For Honor</Text>
                  </View>
                  <View
                    style={[
                      styles.toggle,
                      formData.isForHonor && styles.toggleActive,
                    ]}
                  >
                    <View
                      style={[
                        styles.toggleThumb,
                        formData.isForHonor && styles.toggleThumbActive,
                      ]}
                    />
                  </View>
                </TouchableOpacity>
              )}

              {/* Amount (only if not for honor) */}
              {!formData.isForHonor && (
                <View style={styles.field}>
                  <Text style={styles.label}>Amount ($) *</Text>
                  <TextInput
                    style={styles.input}
                    placeholder="0"
                    placeholderTextColor={theme.textDisabled}
                    value={amountText}
                    onChangeText={(text) => {
                      // Cents are allowed (12.50, 0.50): keep the decimal point
                      // and at most two digits after it; letters, negatives and
                      // a second decimal point are dropped.
                      const sanitized = sanitizeAmountInput(text);
                      setAmountText(sanitized);
                      setFormData({ ...formData, amount: parseAmountInput(sanitized) });
                    }}
                    keyboardType="decimal-pad"
                    editable={!isSubmitting}
                  />
                </View>
              )}

              {/* Location */}
              <View style={styles.field}>
                <Text style={styles.label}>Location (optional)</Text>
                <TextInput
                  style={styles.input}
                  placeholder="Enter location"
                  placeholderTextColor={theme.textDisabled}
                  value={formData.location}
                  onChangeText={(text) =>
                    setFormData({ ...formData, location: text })
                  }
                  maxLength={100}
                  editable={!isSubmitting}
                />
              </View>

              {/* Error */}
              {error && (
                <View style={styles.errorBanner}>
                  <MaterialIcons name="error-outline" size={16} color="#fff" />
                  <Text style={styles.errorText}>{error}</Text>
                </View>
              )}

              {/* Actions */}
              <TouchableOpacity accessibilityRole="button"
                style={[styles.saveButton, photosBusy && styles.saveButtonWaiting]}
                onPress={handleSave}
                disabled={isSubmitting || photosBusy}
                accessibilityState={{ disabled: isSubmitting || photosBusy }}
              >
                {isSubmitting ? (
                  <BusyLabel label="Saving…" color="#fff" textStyle={styles.saveButtonText} />
                ) : (
                  <Text style={styles.saveButtonText}>Save Changes</Text>
                )}
              </TouchableOpacity>

              <TouchableOpacity accessibilityRole="button"
                style={styles.cancelButton}
                onPress={handleClose}
                disabled={isSubmitting}
              >
                <Text style={styles.cancelButtonText}>Cancel</Text>
              </TouchableOpacity>
            </KeyboardAwareScrollView>
          </View>
        </View>
      </KeyboardAvoidingScreen>
    </Modal>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    container: {
      flex: 1,
    },
    overlay: {
      flex: 1,
      backgroundColor: "rgba(0, 0, 0, 0.7)",
      justifyContent: "flex-end",
    },
    modal: {
      backgroundColor: theme.surface,
      borderTopLeftRadius: 24,
      borderTopRightRadius: 24,
      height: "90%",
      width: "100%",
      overflow: "hidden",
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      padding: 20,
      borderBottomWidth: 1,
      borderBottomColor: theme.primary,
    },
    title: {
      fontSize: 20,
      fontWeight: "700",
      color: theme.text,
    },
    closeButton: {
      padding: 4,
    },
    content: {
      flex: 1,
    },
    contentContainer: {
      padding: 20,
    },
    field: {
      marginBottom: 20,
    },
    label: {
      fontSize: 14,
      fontWeight: "600",
      color: theme.text,
      marginBottom: 8,
    },
    input: {
      backgroundColor: theme.surfaceSecondary,
      borderRadius: 12,
      padding: 12,
      color: theme.text,
      fontSize: 16,
      borderWidth: 1,
      borderColor: theme.primary,
    },
    textArea: {
      minHeight: 100,
      textAlignVertical: "top",
    },
    toggleRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      backgroundColor: theme.surfaceSecondary,
      borderRadius: 12,
      padding: 16,
      marginBottom: 20,
    },
    toggleLeft: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
    },
    toggleLabel: {
      fontSize: 16,
      fontWeight: "600",
      color: theme.text,
    },
    toggle: {
      width: 52,
      height: 28,
      borderRadius: 14,
      backgroundColor: theme.border,
      padding: 2,
      justifyContent: "center",
    },
    toggleActive: {
      backgroundColor: theme.primary,
    },
    toggleThumb: {
      width: 24,
      height: 24,
      borderRadius: 12,
      backgroundColor: "#fff",
    },
    toggleThumbActive: {
      alignSelf: "flex-end",
    },
    errorBanner: {
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: theme.error,
      padding: 12,
      borderRadius: 8,
      marginBottom: 16,
      gap: 8,
    },
    errorText: {
      flex: 1,
      color: "#fff",
      fontSize: 14,
    },
    saveButton: {
      backgroundColor: theme.primary,
      padding: 16,
      borderRadius: 12,
      alignItems: "center",
      marginBottom: 12,
    },
    saveButtonWaiting: { opacity: 0.6 },
    saveButtonText: {
      color: "#fff",
      fontSize: 16,
      fontWeight: "700",
    },
    cancelButton: {
      padding: 12,
      alignItems: "center",
    },
    cancelButtonText: {
      color: theme.text,
      fontSize: 14,
    },
  });
}
