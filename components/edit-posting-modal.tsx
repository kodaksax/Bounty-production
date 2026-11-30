import { MaterialIcons } from "@expo/vector-icons";
import type { Bounty } from "lib/services/database.types";
import { describeBountyUpdateError } from "lib/services/bounty-update-error";
import React, { useState, useMemo } from 'react';
import {
  ActivityIndicator,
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
import { detectOffPlatformRisk } from "../lib/utils/off-platform-risk";
import { TrustSafetyNotice } from "./ui/trust-safety-notice";
import { BountyRequirementsEditor } from './bounty-requirements-editor';
import type { BountyRequirementsInput } from '../lib/capabilities';
import { LOCKED_TERMS_NOTE } from '../lib/my-jobs/edit-lock';

interface EditPostingModalProps {
  visible: boolean;
  bounty: Bounty;
  /** Someone has offered: the pay and requirements show but can't change. */
  termsLocked?: boolean;
  onClose: () => void;
  onSave: (updates: Partial<Bounty>) => Promise<void>;
}

export function EditPostingModal({
  visible,
  bounty,
  termsLocked = false,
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

  const [formData, setFormData] = useState({
    title: bounty.title || "",
    description: bounty.description || "",
    amount: bounty.amount || 0,
    isForHonor: bounty.is_for_honor || false,
    location: initialLocation,
  });
  const [requirements, setRequirements] = useState<BountyRequirementsInput | null | undefined>(bounty.requirements_payload);
  const [category, setCategory] = useState(bounty.category || '');
  const [requirementsChanged, setRequirementsChanged] = useState(false);

  // Sync state with props when bounty changes (e.g. when modal is reused)
  React.useEffect(() => {
    if (visible && bounty) {
      setFormData({
        title: bounty.title || "",
        description: bounty.description || "",
        amount: bounty.amount || 0,
        isForHonor: bounty.is_for_honor || false,
        location: initialLocation,
      });
      setError(null);
      setRequirements(bounty.requirements_payload);
      setCategory(bounty.category || '');
      setRequirementsChanged(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset on open/bounty change only
  }, [visible, bounty]);

  // The exact address usually lands just after opening: swap it in unless the
  // poster has already started editing the field.
  const exactAddress = exactLocation?.location;
  React.useEffect(() => {
    if (!exactAddress) return;
    setFormData((prev) =>
      prev.location === (bounty.location || "") ? { ...prev, location: exactAddress } : prev
    );
  }, [exactAddress, bounty.location]);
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
    if (!termsLocked && formData.amount <= 0 && !formData.isForHonor) {
      setError("Amount must be greater than 0");
      return;
    }
    // Only a changed amount must meet today's minimum: a listing posted before
    // the minimum existed can still have its title or description edited.
    const amountChanged = formData.amount !== (bounty.amount || 0) || formData.isForHonor !== !!bounty.is_for_honor;
    if (!termsLocked && !formData.isForHonor && amountChanged && formData.amount < minimumAmount) {
      setError(`Amount must be at least $${minimumAmount}`);
      return;
    }

    try {
      setIsSubmitting(true);
      setError(null);

      await onSave({
        ...(termsLocked
          ? {}
          : {
              ...(requirementsChanged ? { category, requirements_payload: requirements } : {}),
              amount: formData.isForHonor ? 0 : formData.amount,
              is_for_honor: formData.isForHonor,
            }),
        title: formData.title.trim(),
        description: formData.description.trim(),
        // Only send a location the poster actually changed: re-sending the
        // public label would replace the stored private address with it.
        location:
          formData.location.trim() !== initialLocation.trim()
            ? formData.location.trim() || undefined
            : undefined,
      });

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
      setFormData({
        title: bounty.title,
        description: bounty.description,
        amount: bounty.amount,
        isForHonor: bounty.is_for_honor,
        location: initialLocation,
      });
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
              {termsLocked && (
                <View style={styles.lockNote} testID="edit-terms-locked-note">
                  <MaterialIcons name="lock-outline" size={18} color={theme.textSecondary} />
                  <Text style={styles.lockNoteText}>{LOCKED_TERMS_NOTE}</Text>
                </View>
              )}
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
              <BountyRequirementsEditor category={category} value={requirements} disabled={isSubmitting || termsLocked}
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

              {/* For Honor toggle */}
              {canToggleForHonor && (
                <TouchableOpacity accessibilityRole="button"
                  style={styles.toggleRow}
                  onPress={() =>
                    setFormData({ ...formData, isForHonor: !formData.isForHonor })
                  }
                  disabled={isSubmitting || termsLocked}
                  accessibilityState={{ disabled: isSubmitting || termsLocked }}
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
                    value={formData.amount === 0 ? "" : String(formData.amount)}
                    onChangeText={(text) => {
                      const num = parseFloat(text) || 0;
                      setFormData({ ...formData, amount: num });
                    }}
                    keyboardType="numeric"
                    editable={!isSubmitting && !termsLocked}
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
                style={styles.saveButton}
                onPress={handleSave}
                disabled={isSubmitting}
              >
                {isSubmitting ? (
                  <ActivityIndicator color="#fff" />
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
    lockNote: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 8,
      backgroundColor: theme.surfaceSecondary,
      borderRadius: 12,
      padding: 12,
      marginBottom: 20,
    },
    lockNoteText: {
      flex: 1,
      color: theme.text,
      fontSize: 14,
      lineHeight: 20,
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
