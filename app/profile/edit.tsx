import { sanitizeErrorMessage } from '../../lib/utils/error-messages';
import { CapabilityEditor } from '../../components/capability-editor';
import { MaterialIcons } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import { useAuthProfile } from "hooks/useAuthProfile";
import { useNormalizedProfile } from "hooks/useNormalizedProfile";
import { AuthProfile, authProfileService } from "lib/services/auth-profile-service";
import { describeProfileSaveError } from "../../lib/utils/profile-save-error";
import { describeProfileContactBlock, findProfileContactInfo } from "../../lib/utils/profile-contact-rules";
import { getCurrentUserId } from "lib/utils/data-utils";
import React, { useRef, useState, useMemo } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { ScreenLoader } from "../../components/ui/screen-loader";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAttachmentUpload } from "../../hooks/use-attachment-upload";
import { useAuthContext } from "../../hooks/use-auth-context";
import { useBackHandler } from "../../hooks/useBackHandler";
import { useSwipeBackEnabled } from "../../hooks/useRouteFocus";
import { hapticFeedback } from "../../lib/haptic-feedback";
import { useAppThemeContext } from "../../lib/themes/AppThemeContext";
import type { AppTheme } from "../../lib/themes/types";
import { trustSafetyStrings } from "../../lib/strings/trust-safety";
import { detectOffPlatformRisk } from "../../lib/utils/off-platform-risk";
import { TrustSafetyNotice } from "../../components/ui/trust-safety-notice";

type EditProfileFormData = {
  name: string;
  username: string;
  bio: string;
  location: string;
  portfolio: string;
  skillsets: string;
};

const EMPTY_FORM_DATA: EditProfileFormData = {
  name: "",
  username: "",
  bio: "",
  location: "",
  portfolio: "",
  skillsets: "",
};

const isSameFormData = (a: EditProfileFormData, b: EditProfileFormData): boolean => (
  a.name === b.name &&
  a.username === b.username &&
  a.bio === b.bio &&
  a.location === b.location &&
  a.portfolio === b.portfolio &&
  a.skillsets === b.skillsets
);

export default function EditProfileScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { session } = useAuthContext();
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);

  // IMPORTANT: Always get the current user ID from session to prevent data leaks
  // Do NOT use a static or cached userId - it must be derived from the active session
  const currentUserId = session?.user?.id || getCurrentUserId();

  // Use normalized profile for display and the auth-backed service for updates
  const { profile, loading, error } = useNormalizedProfile(currentUserId);
  const { updateProfile: updateAuthProfile } = useAuthProfile();

  // Initialize state with empty values - will be populated by useEffect when profile loads
  const [formData, setFormData] = useState<EditProfileFormData>(EMPTY_FORM_DATA);

  const [initialData, setInitialData] = useState<EditProfileFormData>(EMPTY_FORM_DATA);
  // Keep a ref of the last applied initial data so we can detect local edits
  const initialRef = React.useRef<EditProfileFormData>(EMPTY_FORM_DATA);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [dismissedError, setDismissedError] = useState(false);
  const [focusedField, setFocusedField] = useState<string | null>(null);

  const usernameRef = useRef<TextInput>(null);
  const bioRef = useRef<TextInput>(null);
  const locationRef = useRef<TextInput>(null);
  const portfolioRef = useRef<TextInput>(null);
  const skillsetsRef = useRef<TextInput>(null);
  // Track whether the user has made manual edits to the form to avoid
  // overwriting their changes when the profile object reference changes
  // (e.g., normalized payloads that merge but produce new references).
  const userEditedRef = useRef<boolean>(false);
  // Track last seen user id so we can reset form when switching users
  const lastUserIdRef = useRef<string | undefined>(currentUserId);

  // Avatar / banner upload state
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [bannerUrl, setBannerUrl] = useState<string | null>(null);

  const avatarUpload = useAttachmentUpload({
    bucket: 'profiles',
    folder: 'avatars',
    allowedTypes: 'images',
    maxSizeMB: 5,
    onUploaded: (attachment) => {
      setAvatarUrl(attachment.remoteUri || attachment.uri);
    },
    onError: (error) => {
      Alert.alert("Couldn't update your photo", sanitizeErrorMessage(error));
    },
  });

  const bannerUpload = useAttachmentUpload({
    bucket: 'profiles',
    folder: 'banners',
    allowedTypes: 'images',
    maxSizeMB: 5,
    // Wide crop matching the banner's on-screen proportions (BANNER_HEIGHT
    // full-width) — reuses expo-image-picker's native crop UI instead of a
    // custom cropper.
    aspect: [3, 1],
    onUploaded: (attachment) => {
      setBannerUrl(attachment.remoteUri || attachment.uri);
    },
    onError: (error) => {
      Alert.alert("Couldn't update your banner", sanitizeErrorMessage(error));
    },
  });

  const handleRemoveBanner = () => {
    Alert.alert('Remove banner?', 'This will remove your profile banner.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => setBannerUrl(null) },
    ]);
  };

  const normalizedSkillsets = React.useMemo(
    () => (Array.isArray(profile?.skills) ? profile.skills.join(", ") : ""),
    [profile?.skills]
  );

  const profileFormData = React.useMemo<EditProfileFormData | null>(() => {
    if (!profile) return null;
    return {
      name: profile.name || "",
      username: profile.username || "",
      bio: profile.bio || "",
      location: profile.location || "",
      portfolio: profile.portfolio || "",
      skillsets: normalizedSkillsets,
    };
  }, [profile, normalizedSkillsets]);

  // Keep local edit state in sync with profile snapshots without re-running on
  // every render. This prevents maximum update depth errors caused by
  // repeatedly setting local state from equivalent profile payloads.
  React.useEffect(() => {
    const nextData = profileFormData ?? EMPTY_FORM_DATA;

    // Use a functional update so we don't read `formData` from outer scope,
    // which can cause a circular update when the effect also writes state.
    setFormData((prev) => {
      const hasLocalEdits = !isSameFormData(prev, initialRef.current);
      if (hasLocalEdits) return prev;
      return isSameFormData(prev, nextData) ? prev : nextData;
    });

    // Update the recorded initial snapshot only when the incoming profile
    // snapshot actually differs from what we had before.
    if (!isSameFormData(initialRef.current, nextData)) {
      initialRef.current = nextData;
      setInitialData(nextData);
    }

    // If the incoming profile equals our recorded initial data, do nothing.
    if (isSameFormData(initialData, nextData)) {
      // Update avatar/banner if they changed independently
      const nextAvatar = profile?.avatar || null;
      const nextBanner = profile?.banner_url || null;
      setAvatarUrl((prev) => (prev === nextAvatar ? prev : nextAvatar));
      setBannerUrl((prev) => (prev === nextBanner ? prev : nextBanner));
      return;
    }

    // If the user hasn't modified the form (formData matches initialData),
    // adopt the new profile snapshot into both formData and initialData.
    if (isSameFormData(formData, initialData)) {
      setFormData(nextData);
      setInitialData(nextData);
    }

    // Update avatar/banner if changed and user hasn't manually changed them
    const nextAvatar = profile?.avatar || null;
    const nextBanner = profile?.banner_url || null;

    const userChanged = lastUserIdRef.current !== currentUserId;

    if (userChanged) {
      // New user: reset edited flag and replace form/initial state with new user's data
      userEditedRef.current = false;
      setFormData(nextData);
      setInitialData(nextData);
      setAvatarUrl(nextAvatar);
      setBannerUrl(nextBanner);
      lastUserIdRef.current = currentUserId;
      return;
    }

    // Same user: only sync from profile if the user hasn't edited locally
    setFormData((prev) => (userEditedRef.current || isSameFormData(prev, nextData) ? prev : nextData));
    setInitialData((prev) => (userEditedRef.current || isSameFormData(prev, nextData) ? prev : nextData));
    setAvatarUrl((prev) => (prev === nextAvatar ? prev : nextAvatar));
    setBannerUrl((prev) => (prev === nextBanner ? prev : nextBanner));
  }, [profileFormData, profile?.avatar, profile?.banner_url, currentUserId]);

  // Check if form is dirty (has changes)
  const isDirty = React.useMemo(() => {
    const formChanged = JSON.stringify(formData) !== JSON.stringify(initialData);
    const avatarChanged = avatarUrl !== (profile?.avatar || null);
    const bannerChanged = bannerUrl !== (profile?.banner_url || null);
    return formChanged || avatarChanged || bannerChanged;
  }, [formData, initialData, avatarUrl, bannerUrl, profile]);

  // Handle back/cancel with unsaved changes check
  const handleCancel = React.useCallback(() => {
    if (isDirty) {
      Alert.alert(
        "Discard changes?",
        "You have unsaved changes. Are you sure you want to discard them?",
        [
          { text: "Keep Editing", style: "cancel" },
          {
            text: "Discard",
            style: "destructive",
            onPress: () => {
              // Reset form data to initial state
              setFormData(initialData);
              setAvatarUrl(profile?.avatar || null);
              setBannerUrl(profile?.banner_url || null);
                // Mark as not edited after discarding changes
                userEditedRef.current = false;
              router.back();
            }
          },
        ]
      );
    } else {
      router.back();
    }
  }, [isDirty, initialData, profile, router]);

  // The iOS edge swipe would leave without the discard prompt below, so it is
  // off while there are unsaved changes; the back button and Android's back
  // still ask first.
  useSwipeBackEnabled(!isDirty);

  // Handle hardware back button on Android
  useBackHandler(() => {
    if (isDirty) {
      Alert.alert(
        "Discard changes?",
        "You have unsaved changes. Are you sure you want to discard them?",
        [
          { text: "Keep Editing", style: "cancel" },
              { text: "Discard", style: "destructive", onPress: () => { userEditedRef.current = false; router.back(); } },
        ]
      );
      return true; // Consume the event
    }
    return false; // Let default behavior happen
  }, true);

  const handleSave = async () => {
    // `avatarUrl`/`bannerUrl` only change inside each upload hook's
    // `onUploaded` callback, which fires once the upload finishes. Saving
    // while one is still in flight would persist the *old* avatar/banner
    // and silently drop the photo the user just picked — no error, the
    // form just closes as if it saved successfully.
    if (avatarUpload.isUploading || avatarUpload.isPicking || bannerUpload.isUploading || bannerUpload.isPicking) {
      Alert.alert('Upload in Progress', 'Please wait for your photo to finish uploading before saving.');
      return;
    }

    try {
      setSaving(true);
      setSaveError(null);
      setDismissedError(false);

      // Parse comma-separated skillsets
      const skillsets = formData.skillsets
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

      // Update auth profile (primary source of truth). display_name,
      // location, and skills are real, persisted columns on `profiles` —
      // they used to only be written to a local in-memory mock
      // (userProfileService) that is never seeded from Supabase and resets
      // on every app relaunch, so edits to these fields were silently lost.
      // Route them through the same real write as username/about/avatar.
      // No phone numbers, emails or links in public fields; the server
      // refuses them too (20270102110000). Only fields that changed are
      // checked, as on the server, so an older bio never blocks other edits.
      const contact = findProfileContactInfo({
        about: formData.bio !== initialData.bio ? formData.bio : null,
        display_name: formData.name !== initialData.name ? formData.name : null,
        location: formData.location !== initialData.location ? formData.location : null,
        skills: formData.skillsets !== initialData.skillsets ? skillsets : null,
      });
      if (contact.fields.length > 0) {
        setSaveError(describeProfileContactBlock(contact.kinds, contact.fields));
        return;
      }

      const authUpdateData: Partial<Omit<AuthProfile, 'id' | 'created_at'>> = {
        username: formData.username,
        about: formData.bio,
        display_name: formData.name,
        location: formData.location,
        skills: skillsets,
      };
      if (avatarUrl) {
        authUpdateData.avatar = avatarUrl;
      }
      // banner_url is nullable and explicitly clearable (removal), unlike
      // avatar — only send it when it actually changed, using null (not
      // omission) to mean "cleared."
      if (bannerUrl !== (profile?.banner_url || null)) {
        authUpdateData.banner_url = bannerUrl;
      }

      const authUpdated = await updateAuthProfile(authUpdateData);

      if (!authUpdated) {
        // updateProfile resolves null on failure; its reason says whether the
        // person can fix it (a taken username) or should just retry.
        setSaveError(describeProfileSaveError(authProfileService.takeLastUpdateError()));
        return;
      }

      // `portfolio` has no backing column on `profiles` yet (pre-existing
      // gap, not fixed here) — it's kept in local form/session state only,
      // so it displays correctly until the app is relaunched. Note:
      // updateLocalProfile is no longer called here since it now writes
      // through the same real profiles-table update as updateAuthProfile
      // above; calling both would just be a redundant duplicate write.

      // Update initial data after successful save
      setInitialData(formData);
      // Clear edited flag after successful save
      userEditedRef.current = false;

      // Return straight to the profile, which now shows the saved changes —
      // that is the confirmation. The old "Success / OK" dialog only added a
      // tap between the user and the thing they came to see.
      hapticFeedback.success();
      router.back();
    } catch (err) {
      setSaveError(describeProfileSaveError(err));
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <ScreenLoader label="Loading profile..." />
    );
  }

  const displayError = !dismissedError && (error || saveError);
  const bioLength = formData.bio.length;
  const maxBioLength = 160;

  return (
    <View style={styles.container}>
      {/* Pinned Header: Twitter-style Cancel/Save. It meets the top of the
          display, so its surface colour runs under the status bar. */}
      <View style={[styles.pinnedHeader, { paddingTop: insets.top + 14 }]}>
        <TouchableOpacity
          onPress={handleCancel}
          style={styles.headerButton}
          accessibilityLabel="Cancel editing"
          accessibilityRole="button"
        >
          <Text style={styles.cancelText}>Cancel</Text>
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Edit Profile</Text>
        <TouchableOpacity
          onPress={handleSave}
          disabled={saving || !isDirty || avatarUpload.isUploading || bannerUpload.isUploading}
          style={[styles.headerButton, styles.saveButton, (!isDirty || saving || avatarUpload.isUploading || bannerUpload.isUploading) && styles.saveButtonDisabled]}
          accessibilityLabel={isDirty ? "Save profile changes" : "No changes to save"}
          accessibilityRole="button"
          accessibilityState={{ disabled: saving || !isDirty || avatarUpload.isUploading || bannerUpload.isUploading }}
        >
          {saving ? (
            <ActivityIndicator size="small" color="#ffffff" />
          ) : (
            <Text style={[styles.saveText, !isDirty && styles.saveTextDisabled]}>Save</Text>
          )}
        </TouchableOpacity>
      </View>

      {/* Error Banner */}
      {displayError && (
        <View style={styles.errorBanner}>
          <Text style={styles.errorBannerText}>{error || saveError}</Text>
          <TouchableOpacity accessibilityLabel="Close" accessibilityRole="button" onPress={() => setDismissedError(true)}>
            <MaterialIcons name="close" size={20} color="#ffffff" />
          </TouchableOpacity>
        </View>
      )}

      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={styles.keyboardAvoidingView}
        keyboardVerticalOffset={Platform.OS === "ios" ? 0 : 0}
      >
        <ScrollView
          style={styles.scrollView}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: insets.bottom + 100 }]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {/* Banner + Avatar Overlap (Twitter-style) */}
          <View style={styles.bannerSection}>
            <TouchableOpacity
              style={styles.bannerPlaceholder}
              onPress={() => bannerUpload.pickAttachment()}
              disabled={bannerUpload.isUploading || bannerUpload.isPicking}
              accessibilityLabel="Change banner image"
              accessibilityRole="button"
            >
              {bannerUrl ? (
                <Image
                  source={{ uri: bannerUrl }}
                  style={{ width: '100%', height: '100%' }}
                  resizeMode="cover"
                />
              ) : bannerUpload.isUploading ? (
                <>
                  <ActivityIndicator size="large" color={theme.textSecondary} />
                  <Text style={styles.bannerHelpText}>
                    Uploading…
                  </Text>
                </>
              ) : (
                <>
                  <MaterialIcons name="add-photo-alternate" size={32} color={theme.textSecondary} />
                  <Text style={styles.bannerHelpText}>Make your profile yours — add a banner</Text>
                </>
              )}
            </TouchableOpacity>
            {bannerUrl && !bannerUpload.isUploading && (
              <TouchableOpacity
                style={styles.bannerRemoveButton}
                onPress={handleRemoveBanner}
                accessibilityLabel="Remove banner"
                accessibilityRole="button"
              >
                <MaterialIcons name="close" size={16} color="#ffffff" />
              </TouchableOpacity>
            )}
            <View style={styles.avatarOverlap}>
              <TouchableOpacity
                style={styles.avatar}
                onPress={() => avatarUpload.pickAttachment()}
                disabled={avatarUpload.isUploading || avatarUpload.isPicking}
                accessibilityLabel="Current profile picture"
                accessibilityRole="imagebutton"
              >
                {avatarUrl ? (
                  <Image
                    source={{ uri: avatarUrl }}
                    style={{ width: '100%', height: '100%', borderRadius: 50 }}
                    resizeMode="cover"
                  />
                ) : avatarUpload.isUploading ? (
                  <ActivityIndicator size="large" color="#ffffff" />
                ) : (
                  <Text style={styles.avatarText}>
                    {formData.name?.[0]?.toUpperCase() || formData.username[1]?.toUpperCase() || "U"}
                  </Text>
                )}
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.avatarChangeButton}
                onPress={() => avatarUpload.pickAttachment()}
                disabled={avatarUpload.isUploading || avatarUpload.isPicking}
                accessibilityLabel="Change profile picture"
                accessibilityRole="button"
                accessibilityHint="Upload a new profile picture"
              >
                {avatarUpload.isUploading || avatarUpload.isPicking ? (
                  <ActivityIndicator size="small" color="#ffffff" />
                ) : (
                  <MaterialIcons name="camera-alt" size={18} color="#ffffff" />
                )}
              </TouchableOpacity>
            </View>
          </View>

          {/* Form Fields with clear sections */}
          <View style={styles.fieldGroup}>
            <Text style={styles.sectionTitle}>Basic Information</Text>

            <View style={[styles.fieldContainer, focusedField === 'name' && styles.fieldContainerFocused]}>
              <Text style={styles.label}>Name</Text>
              <TextInput
                style={styles.input}
                value={formData.name}
                onChangeText={(text) => setFormData((prev) => { userEditedRef.current = true; return { ...prev, name: text }; })}
                onFocus={() => setFocusedField('name')}
                onBlur={() => setFocusedField(null)}
                placeholder="Your display name"
                placeholderTextColor={theme.textDisabled}
                accessibilityLabel="Display name"
                accessibilityHint="Enter your display name"
                returnKeyType="next"
                blurOnSubmit={false}
                onSubmitEditing={() => usernameRef.current?.focus()}
              />
            </View>

            <View style={[styles.fieldContainer, focusedField === 'username' && styles.fieldContainerFocused]}>
              <Text style={styles.label}>Username</Text>
              <TextInput
                ref={usernameRef}
                style={styles.input}
                value={formData.username}
                onChangeText={(text) => setFormData((prev) => { userEditedRef.current = true; return { ...prev, username: text }; })}
                onFocus={() => setFocusedField('username')}
                onBlur={() => setFocusedField(null)}
                placeholder="@username"
                placeholderTextColor={theme.textDisabled}
                autoCapitalize="none"
                accessibilityLabel="Username"
                accessibilityHint="Enter your unique username"
                returnKeyType="next"
                blurOnSubmit={false}
                onSubmitEditing={() => bioRef.current?.focus()}
              />
            </View>

            <View style={[styles.fieldContainer, focusedField === 'bio' && styles.fieldContainerFocused]}>
              <Text style={styles.label}>Bio</Text>
              <TextInput
                ref={bioRef}
                style={[styles.input, styles.textArea]}
                value={formData.bio}
                onChangeText={(text) => setFormData((prev) => { userEditedRef.current = true; return { ...prev, bio: text.slice(0, maxBioLength) }; })}
                onFocus={() => setFocusedField('bio')}
                onBlur={() => setFocusedField(null)}
                placeholder="Tell others about yourself..."
                placeholderTextColor={theme.textDisabled}
                multiline
                numberOfLines={4}
                maxLength={maxBioLength}
                textAlignVertical="top"
                accessibilityLabel="Bio"
                accessibilityHint={`Enter your bio, ${bioLength} of ${maxBioLength} characters used`}
                returnKeyType="next"
                blurOnSubmit={false}
                onSubmitEditing={() => locationRef.current?.focus()}
              />
              <Text style={styles.characterCounter}>
                {bioLength}/{maxBioLength}
              </Text>
            </View>
          </View>

          <View style={styles.fieldGroup}>
            <Text style={styles.sectionTitle}>Location & Links</Text>
            {detectOffPlatformRisk(`${formData.bio} ${formData.location} ${formData.portfolio}`) && (
              <TrustSafetyNotice message={trustSafetyStrings.profile} />
            )}

            <View style={[styles.fieldContainer, focusedField === 'location' && styles.fieldContainerFocused]}>
              <Text style={styles.label}>Location</Text>
              <TextInput
                ref={locationRef}
                style={styles.input}
                value={formData.location}
                onChangeText={(text) => setFormData((prev) => { userEditedRef.current = true; return { ...prev, location: text }; })}
                onFocus={() => setFocusedField('location')}
                onBlur={() => setFocusedField(null)}
                placeholder="City, Country"
                placeholderTextColor={theme.textDisabled}
                accessibilityLabel="Location"
                accessibilityHint="Enter your city and country"
                returnKeyType="next"
                blurOnSubmit={false}
                onSubmitEditing={() => portfolioRef.current?.focus()}
              />
            </View>

            <View style={[styles.fieldContainer, focusedField === 'portfolio' && styles.fieldContainerFocused]}>
              <Text style={styles.label}>Website / Portfolio</Text>
              <TextInput
                ref={portfolioRef}
                style={styles.input}
                value={formData.portfolio}
                onChangeText={(text) => setFormData((prev) => { userEditedRef.current = true; return { ...prev, portfolio: text }; })}
                onFocus={() => setFocusedField('portfolio')}
                onBlur={() => setFocusedField(null)}
                placeholder="https://yourwebsite.com"
                placeholderTextColor={theme.textDisabled}
                keyboardType="url"
                autoCapitalize="none"
                accessibilityLabel="Website or Portfolio URL"
                accessibilityHint="Enter your website or portfolio link"
                returnKeyType="next"
                blurOnSubmit={false}
                onSubmitEditing={() => skillsetsRef.current?.focus()}
              />
            </View>
          </View>

          <View style={styles.fieldGroup}>
            <Text style={styles.sectionTitle}>Skills & Expertise</Text>
            <CapabilityEditor />

            <View style={[styles.fieldContainer, focusedField === 'skillsets' && styles.fieldContainerFocused]}>
              <Text style={styles.label}>Skillsets</Text>
              <TextInput
                ref={skillsetsRef}
                style={styles.input}
                value={formData.skillsets}
                onChangeText={(text) => setFormData((prev) => { userEditedRef.current = true; return { ...prev, skillsets: text }; })}
                onFocus={() => setFocusedField('skillsets')}
                onBlur={() => setFocusedField(null)}
                placeholder="e.g., React, Node.js, Design"
                placeholderTextColor={theme.textDisabled}
                accessibilityLabel="Skillsets"
                accessibilityHint="Enter your skills separated by commas"
                returnKeyType="done"
                onSubmitEditing={handleSave}
              />
              <Text style={styles.helpText}>Separate with commas. Max 4 skills recommended.</Text>
            </View>
          </View>

          <View style={styles.infoBox}>
            <MaterialIcons name="info-outline" size={16} color={theme.primary} />
            <Text style={styles.infoText}>
              Badges and Achievements are earned automatically and cannot be edited here.
            </Text>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

// Banner configuration
const BANNER_HEIGHT = 140; // Increased from 120px for better visual presence

function makeStyles(theme: AppTheme) {
  const primaryTint = theme.isDark ? 'rgba(0,142,42,0.16)' : 'rgba(0,142,42,0.06)';
  const primaryTintFocused = theme.isDark ? 'rgba(0,142,42,0.24)' : 'rgba(0,142,42,0.1)';

  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.background,
    },
    pinnedHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 16,
      paddingVertical: 14,
      backgroundColor: theme.surface,
      borderBottomWidth: 1,
      borderBottomColor: theme.border,
    },
    headerButton: {
      paddingHorizontal: 8,
      paddingVertical: 8,
      minHeight: 44,
    },
    headerTitle: {
      flex: 1,
      fontSize: 18,
      fontWeight: "700",
      color: theme.text,
      textAlign: "center",
    },
    cancelText: {
      fontSize: 16,
      color: theme.text,
      fontWeight: "500",
    },
    saveButton: {
      backgroundColor: theme.primary,
      borderRadius: 16,
      paddingHorizontal: 16,
      paddingVertical: 6,
      minWidth: 60,
      alignItems: "center",
    },
    saveButtonDisabled: {
      backgroundColor: theme.border,
      opacity: 0.5,
    },
    saveText: {
      fontSize: 16,
      color: "#ffffff",
      fontWeight: "600",
    },
    saveTextDisabled: {
      opacity: 0.6,
    },
    loadingContainer: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
    },
    loadingText: {
      marginTop: 12,
      fontSize: 16,
      color: theme.text,
    },
    errorBanner: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      backgroundColor: theme.error,
      paddingHorizontal: 16,
      paddingVertical: 12,
      marginBottom: 8,
      borderRadius: 8,
    },
    errorBannerText: {
      flex: 1,
      color: "#ffffff",
      fontSize: 14,
    },
    keyboardAvoidingView: {
      flex: 1,
    },
    scrollView: {
      flex: 1,
    },
    scrollContent: {
      paddingTop: 0,
    },
    bannerSection: {
      position: "relative",
      marginBottom: 60,
      ...theme.shadows.md,
    },
    bannerPlaceholder: {
      height: BANNER_HEIGHT,
      backgroundColor: theme.surfaceSecondary,
      justifyContent: "center",
      alignItems: "center",
      borderBottomWidth: 1,
      borderBottomColor: theme.border,
    },
    bannerHelpText: {
      fontSize: 13,
      color: theme.textSecondary,
      marginTop: 6,
      fontStyle: "italic",
      fontWeight: "500",
      textAlign: "center",
      paddingHorizontal: 24,
    },
    bannerRemoveButton: {
      position: "absolute",
      top: 10,
      right: 10,
      width: 28,
      height: 28,
      borderRadius: 14,
      backgroundColor: "rgba(0,0,0,0.55)",
      justifyContent: "center",
      alignItems: "center",
    },
    avatarOverlap: {
      position: "absolute",
      bottom: -50,
      left: 16,
    },
    avatar: {
      width: 100,
      height: 100,
      borderRadius: 50,
      backgroundColor: theme.primary,
      justifyContent: "center",
      alignItems: "center",
      borderWidth: 5,
      borderColor: theme.background,
      shadowColor: "#000000",
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.3,
      shadowRadius: 5,
      elevation: 8,
    },
    avatarText: {
      fontSize: 40,
      fontWeight: "bold",
      color: "#ffffff",
    },
    avatarChangeButton: {
      position: "absolute",
      bottom: -4,
      right: -4,
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: theme.primary,
      justifyContent: "center",
      alignItems: "center",
      borderWidth: 4,
      borderColor: theme.background,
      shadowColor: "#000000",
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.25,
      shadowRadius: 3,
      elevation: 5,
    },
    fieldGroup: {
      marginBottom: 24,
    },
    sectionTitle: {
      fontSize: 16,
      fontWeight: "700",
      color: theme.text,
      marginBottom: 16,
      paddingHorizontal: 16,
    },
    fieldContainer: {
      backgroundColor: primaryTint,
      paddingHorizontal: 16,
      paddingVertical: 14,
      marginBottom: 1,
      borderLeftWidth: 3,
      borderLeftColor: "transparent",
    },
    fieldContainerFocused: {
      backgroundColor: primaryTintFocused,
      borderLeftColor: theme.primary,
    },
    label: {
      fontSize: 12,
      fontWeight: "600",
      color: theme.primaryLight,
      marginBottom: 6,
    },
    input: {
      backgroundColor: "transparent",
      borderWidth: 0,
      paddingHorizontal: 0,
      paddingVertical: 6,
      fontSize: 16,
      color: theme.text,
      lineHeight: 22,
    },
    textArea: {
      minHeight: 80,
      textAlignVertical: "top",
    },
    characterCounter: {
      fontSize: 12,
      color: theme.textSecondary,
      textAlign: "right",
      marginTop: 4,
    },
    helpText: {
      fontSize: 12,
      color: theme.primaryLight,
      marginTop: 4,
      fontStyle: "italic",
    },
    infoBox: {
      flexDirection: "row",
      alignItems: "flex-start",
      backgroundColor: primaryTintFocused,
      padding: 12,
      marginHorizontal: 16,
      marginTop: 8,
      marginBottom: 24,
      borderRadius: 8,
      gap: 8,
    },
    infoText: {
      flex: 1,
      fontSize: 12,
      color: theme.text,
      lineHeight: 16,
    },
  });
}
