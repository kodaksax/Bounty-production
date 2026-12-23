"use client"
import { MaterialIcons } from "@expo/vector-icons";
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ConnectionStatus } from "components/connection-status";
import { EnhancedProfileSection, PortfolioSection } from "components/enhanced-profile-section";
import { HistoryScreen } from "components/history-screen";
import { ProfileBountyHistorySection } from "components/profile-bounty-history-section";
import { RecentReviewsSection } from "components/recent-reviews-section";
import { SkillsetChips } from "components/skillset-chips";
import { BrandingLogo } from "components/ui/branding-logo";
import { HunterProfileChecklist } from "components/ui/hunter-profile-checklist";
import { MilestoneBadgeChips } from "components/ui/milestone-badge-chips";
import { ProfileCompletionMeter } from "components/ui/profile-completion-meter";
import { EnhancedProfileSectionSkeleton } from "components/ui/skeleton-loaders";
import { TrustBadges } from "components/ui/trust-badges";
import { VerificationBadgeChips } from "components/ui/verification-badge-chips";
import { useProfileActivityStats } from "hooks/useProfileActivityStats";
import { markTrustContentSurface } from "lib/analytics/trust-content";
import { CURRENT_USER_ID } from "lib/utils/data-utils";
import { getHunterProfileChecklist, type HunterChecklistInput } from "lib/utils/hunter-profile-checklist";
import {
  getMilestoneBadges,
  getVerificationBadges,
  type MilestoneBadgeInput,
  type VerificationBadgeInput,
} from "lib/utils/verification-badges";
import { shareProfile as shareProfileLink } from "lib/utils/share-utils";
// Remove static CURRENT_USER_ID usage; we'll derive from authenticated session
// import { CURRENT_USER_ID } from "lib/utils/data-utils";
import { useFocusEffect, useRouter } from "expo-router";
import * as React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SettingsScreen } from "../../components/settings-screen";
import { SkillsetEditScreen } from "../../components/skillset-edit-screen";
import { useAuthContext } from '../../hooks/use-auth-context';
import { useAuthProfile } from "../../hooks/useAuthProfile";
import { useNormalizedProfile } from "../../hooks/useNormalizedProfile";
import { useTabInnerBack } from "../../hooks/useTabInnerBack";
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { withAlpha } from '../../lib/utils';

// Update the ProfileScreen component to include real-time statistics
export function ProfileScreen({ onBack }: { onBack?: () => void } = {}) {
  const router = useRouter();
  const { theme } = useAppThemeContext();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const [isEditing, setIsEditing] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const [updateMessage, setUpdateMessage] = useState<string | null>(null)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [profileData, setProfileData] = useState({
    name: "",
    about: "",
    avatar: "/placeholder.svg?height=80&width=80",
  })
  const [skills, setSkills] = useState<{ id: string; icon: string; text: string; credentialUrl?: string }[]>([])

  // Auth session (Supabase) provides canonical user id
  const { session } = useAuthContext();
  const authUserId = session?.user?.id;
  // Use new profile service (abstracted user profile fields)
  const { profile: userProfile, refresh: refreshUserProfile } = useNormalizedProfile()
  // Also use auth profile service for Supabase-synced profile
  const { profile: authProfile, refreshProfile: refreshAuthProfile } = useAuthProfile()

  // Activity feed removed per requirements

  // readiness flag to avoid rendering EnhancedProfileSection with an empty id
  const profileUuid = authProfile?.id || authUserId
  const isProfileReady = !!profileUuid
  // Determine if viewing own profile (then let EnhancedProfileSection load current-user)
  const isOwnProfile = !!(authUserId && profileUuid && profileUuid === authUserId)

  // Marketplace activity stats — bounties posted/completed (poster-side) and
  // hunter_completed ("Jobs Completed", hunter-side) via the RPC-backed hook.
  const { stats: activityStats, shown: shownStat } = useProfileActivityStats(profileUuid)

  // Hunter checklist: everyone except poster-only accounts (null role
  // included -- 32 of prod's applicants have none). It owns the ID
  // verification entry point and supersedes the completion meter's bio/photo
  // nudges until it's done, so the two never ask for the same thing. Waits for
  // authProfile so a still-loading profile doesn't flash every step as todo.
  const showHunterChecklist = isOwnProfile && !!authProfile && authProfile.primary_role !== 'poster'
  const hunterChecklistInput: HunterChecklistInput = {
    stripe_identity_status: authProfile?.stripe_identity_status,
    id_verification_status: authProfile?.id_verification_status,
    id_verification_rejection_reason: authProfile?.id_verification_rejection_reason,
    bio: authProfile?.about,
    skills: authProfile?.skills,
    avatar_url: authProfile?.avatar,
    phone_verified: authProfile?.phone_verified,
    payouts_enabled: authProfile?.stripe_connect_payouts_enabled,
  }
  const hunterChecklistComplete = getHunterProfileChecklist(hunterChecklistInput).isComplete

  const verificationBadgeInput: VerificationBadgeInput = {
    email_confirmed: authProfile?.email_confirmed ?? false,
    phone_verified: authProfile?.phone_verified ?? false,
    id_verification_status: authProfile?.id_verification_status,
    selfie_submitted_at: authProfile?.selfie_submitted_at,
    age_verified: authProfile?.age_verified,
    stripe_identity_status: authProfile?.stripe_identity_status,
    username: authProfile?.username,
    display_name: authProfile?.display_name,
    avatar_url: authProfile?.avatar,
    bio: authProfile?.about,
  }
  const milestoneBadgeInput: MilestoneBadgeInput = {
    bounties_posted: activityStats.bountiesPosted,
    bounties_completed: activityStats.bountiesCompleted,
    average_rating: activityStats.ratingAvg ?? undefined,
    rating_count: activityStats.ratingCount,
  }
  // With the checklist on screen it lists what is left, so the badge rows show
  // only what is earned plus one count, not nine locked chips (#1212).
  const allBadges = [...getVerificationBadges(verificationBadgeInput), ...getMilestoneBadges(milestoneBadgeInput)]
  const badgesEarned = allBadges.filter((badge) => badge.earned).length

  // Debounce guard for refreshes triggered by mount/focus
  const lastRefreshAtRef = useRef<number>(0);
  const REFRESH_DEBOUNCE_MS = 2000;

  // Helper to centralize debounce logic for refreshes.
  // Returns true and updates `lastRefreshAtRef` when a refresh should proceed.
  const shouldRefresh = () => {
    const now = Date.now();
    const last = lastRefreshAtRef.current || 0;
    if (now - last < REFRESH_DEBOUNCE_MS) return false;
    lastRefreshAtRef.current = now;
    return true;
  };

  // ANNOTATION: The Supabase real-time subscriptions have been removed.
  // To re-implement real-time updates for stats and the activity feed,
  // you would need to use a technology like WebSockets or Server-Sent Events (SSE)
  // with your Hostinger backend. The component now only fetches data once on load.
  // The "Test" buttons will still update the UI state locally for demonstration.

  // Ensure a profile row exists for the authenticated user; if missing, create a minimal placeholder.
  // This effect is now redundant as authProfileService handles this, but kept for backward compatibility
  useEffect(() => {
    const ensureProfile = async () => {
      if (!authUserId || authUserId === CURRENT_USER_ID) return;
      // Debounced refresh to avoid repeated calls when mounting + focusing
      if (!shouldRefresh()) return;

      // Refresh the auth profile to ensure it's synced
      await refreshAuthProfile();

      // Also refresh normalized profile (local + supabase)
      await refreshUserProfile();
    };
    ensureProfile();
  }, [authUserId, refreshUserProfile, refreshAuthProfile]);

  useFocusEffect(
    React.useCallback(() => {
      const run = async () => {
        try {
          // Debounce guard
          if (!shouldRefresh()) return;
          await Promise.all([refreshAuthProfile(), refreshUserProfile()]);
        } catch (e) {
          console.error('[ProfileScreen] focus refresh failed:', e);
        }
      };
      let isActive = true;
      run();
      return () => { isActive = false };
    }, [refreshAuthProfile, refreshUserProfile])
  );

  // Listen for changes from settings screen and sync with new profile service / local cache (scoped per user)
  useEffect(() => {
    const load = async () => {
      try {
        // Prefer auth profile (Supabase-synced) first
        if (authProfile) {
          setProfileData({
            name: `@${authProfile.username}`,
            about: authProfile.about || "Bounty user",
            avatar: authProfile.avatar || "/placeholder.svg?height=80&width=80",
          })
        } else if (userProfile) {
          // Fallback to local/normalized profile
          setProfileData({
            name: userProfile.name ? `${userProfile.name} (@${userProfile.username})` : `@${userProfile.username}`,
            about: userProfile.bio || "Bounty user",
            avatar: userProfile.avatar || "/placeholder.svg?height=80&width=80",
          })
        } else {
          // Fallback to old storage
          const storedProfile = await AsyncStorage.getItem(`profileData:${authUserId || 'anon'}`)
          if (storedProfile) setProfileData(JSON.parse(storedProfile))
        }
        setSkills((authProfile?.skills || []).map((text, i) => ({ id: String(i + 1), icon: 'public', text })))
      } catch (error) {
        console.error('Error fetching stored profile/skills:', error)
      }
    }
    load()
    // Only depend on primitive identity fields to avoid repeated triggers when objects change by ref
  }, [authProfile?.id, authProfile?.username, authProfile?.skills, userProfile?.id, userProfile?.username, authUserId, showSettings]);

  const handleSaveSkills = (updatedSkills: { id: string; icon: string; text: string; credentialUrl?: string }[]) => {
    setSkills(updatedSkills)
    setIsEditing(false)
  }

  const handleSettingsClose = async () => {
    setShowSettings(false)
    // Refresh profile data when returning from settings
    try {
      setIsRefreshing(true)
      await Promise.all([refreshAuthProfile(), refreshUserProfile()])
      // Show brief success message
      setUpdateMessage('Profile refreshed')
      setTimeout(() => setUpdateMessage(null), 2000)
    } catch (error) {
      console.error('Error refreshing profile:', error)
      setUpdateMessage('Failed to refresh profile')
      setTimeout(() => setUpdateMessage(null), 3000)
    } finally {
      setIsRefreshing(false)
    }
  }

  const handleRefresh = async () => {
    setIsRefreshing(true)
    try {
      await Promise.all([refreshAuthProfile(), refreshUserProfile()])
    } finally {
      setIsRefreshing(false)
    }
  }

  // Share the user's own profile via the shared bountyfinder.app link + rich
  // preview (see lib/utils/share-utils.ts) rather than a bare message.
  const handleShareProfile = async () => {
    if (!authUserId) return
    await shareProfileLink({
      id: authUserId,
      name: userProfile?.name || authProfile?.display_name || undefined,
      username: authProfile?.username || userProfile?.username || undefined,
      about: authProfile?.about || profileData.about || undefined,
    })
  }

  // Removed test simulation functions for activity

  // Android back does what each one's own arrow does.
  useTabInnerBack('profile', () => setIsEditing(false), isEditing)
  useTabInnerBack('profile', () => void handleSettingsClose(), showSettings)
  useTabInnerBack('profile', () => setShowHistory(false), showHistory)

  if (isEditing) {
    return <SkillsetEditScreen initialSkills={skills} userId={authUserId} onBack={() => setIsEditing(false)} onSave={handleSaveSkills} />
  }

  if (showSettings) {
    return <SettingsScreen onBack={handleSettingsClose} />
  }

  if (showHistory) {
    return <HistoryScreen onBack={() => setShowHistory(false)} />
  }

  return (
    // The page colour runs under the status bar; the header starts below it.
    <View className="flex flex-col h-screen" style={{ backgroundColor: theme.background, paddingTop: insets.top }}>
      {/* Connection Status Banner - appears at top when offline */}
      <ConnectionStatus showQueueCount={true} />
      {/* Update Message Banner */}
      {updateMessage && (
        <View style={{ position: 'absolute', top: insets.top + 60, left: 16, right: 16, zIndex: 50 }}>
          <View className="rounded-lg px-4 py-3 flex-row items-center justify-between shadow-lg" style={{ backgroundColor: theme.surfaceSecondary }}>
            <Text className="text-sm flex-1" style={{ color: theme.text }}>{updateMessage}</Text>
            <TouchableOpacity accessibilityLabel="Close" accessibilityRole="button" onPress={() => setUpdateMessage(null)}>
              <MaterialIcons name="close" size={18} color={theme.text} />
            </TouchableOpacity>
          </View>
        </View>
      )}
      {/* Header — left: BOUNTY brand, right: back + settings */}
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingTop: 10 }}>
        <View className="flex-row items-center gap-2">
          <BrandingLogo size="medium" />
        </View>
        <View className="flex-row items-center">
          <TouchableOpacity
            className="p-2"
            onPress={handleShareProfile}
            accessibilityRole="button"
            accessibilityLabel="Share profile"
            accessibilityHint="Share your profile via social media or messaging apps"
          >
            <MaterialIcons
              name="share"
              size={22}
              color={theme.text}
              accessibilityElementsHidden={true}
            />
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => setShowSettings(true)}
            accessibilityRole="button"
            accessibilityLabel="Open settings"
            accessibilityHint="Access profile settings and preferences"
          >
            <MaterialIcons
              name="settings"
              size={24}
              color={theme.text}
              accessibilityElementsHidden={true}
            />
          </TouchableOpacity>
        </View>
      </View>

      <ScrollView
        className="flex-1"
        style={Platform.OS === 'web' ? { flex: 1, overflowY: 'scroll' } as any : undefined}
        contentContainerStyle={{ paddingBottom: 220 }}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={handleRefresh}
           tintColor={theme.textSecondary}
            colors={[theme.primary]}
          />
        }
      >
        {/* Profile + Stats merged card */}
        {isProfileReady ? (
          // If this is the signed-in user's profile, pass undefined so the hook resolves the "current-user" profile
          <EnhancedProfileSection
            userId={isOwnProfile ? undefined : profileUuid}
            isOwnProfile={isOwnProfile}
            key={profileUuid}
            showPortfolio={false}
            activityStats={{
              jobsCompleted: shownStat(activityStats.hunterCompleted),
              bountiesPosted: shownStat(activityStats.bountiesPosted),
            }}
          />
        ) : (
          <View className="px-4 py-2">
            <EnhancedProfileSectionSkeleton />
          </View>
        )}


        {/* Verification + Milestone Badges — identity/verified signals, kept
            with EnhancedProfileSection at the top of the hunter-capability
            order (identity -> bounty history -> reviews -> skills -> work samples). */}
        <View style={styles.section}>
          <VerificationBadgeChips input={verificationBadgeInput} showLocked={!showHunterChecklist} />
          <MilestoneBadgeChips input={milestoneBadgeInput} showLocked={!showHunterChecklist} />
          {showHunterChecklist && (
            <Text style={styles.badgeCount} testID="profile-badge-count">
              {`${badgesEarned} of ${allBadges.length} badges earned`}
            </Text>
          )}
          {showHunterChecklist && <HunterProfileChecklist input={hunterChecklistInput} />}
          {/* Poster-only accounts: entry point for users who skipped or were
              rejected to complete ID verification later. Hidden once status
              is processing/verified. */}
          {isOwnProfile && !showHunterChecklist && (() => {
            const needsVerification =
              authProfile?.stripe_identity_status !== 'verified' &&
              authProfile?.id_verification_status !== 'verified' &&
              authProfile?.stripe_identity_status !== 'processing' &&
              authProfile?.id_verification_status !== 'pending';
            if (!needsVerification) return null;
            // requires_input alone is a session opened and never finished
            // (125 of 139 on prod 2026-10-27), not a rejection -- only a
            // recorded reason or the legacy status means it was sent back.
            const isRejected =
              !!authProfile?.id_verification_rejection_reason?.trim() ||
              authProfile?.id_verification_status === 'rejected';
            return (
              <TouchableOpacity
                style={styles.verifyIdentityRow}
                onPress={() => {
                  markTrustContentSurface('profile');
                  router.push('/verification/onboarding-explainer');
                }}
                accessibilityRole="button"
                accessibilityLabel={isRejected ? 'Resubmit ID verification' : 'Verify your identity'}
              >
                <MaterialIcons name="verified-user" size={20} color={theme.textSecondary} />
                <View style={styles.verifyIdentityTextWrap}>
                  <Text style={styles.verifyIdentityTitle}>
                    {isRejected ? 'Resubmit ID verification' : 'Verify your identity'}
                  </Text>
                  <Text style={styles.verifyIdentitySubtitle}>
                    {isRejected
                      ? 'Your previous submission was rejected. Tap to try again.'
                      : 'Unlock trust badges and faster payouts.'}
                  </Text>
                </View>
                <MaterialIcons name="chevron-right" size={20} color={theme.textSecondary} />
              </TouchableOpacity>
            );
          })()}
        </View>

        {/* Bounties Posted */}
        <ProfileBountyHistorySection userId={profileUuid} isOwnProfile={isOwnProfile} />

        {/* Recent reviews — same component the poster-facing profile view uses. */}
        <RecentReviewsSection userId={profileUuid} />

        {/* Skillsets - simplified chip display */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>Skillsets</Text>
            <TouchableOpacity
              style={styles.editButton}
              onPress={() => setIsEditing(true)}
              accessibilityRole="button"
              accessibilityLabel="Edit skillsets"
            >
              <Text style={styles.editButtonText}>Edit</Text>
            </TouchableOpacity>
          </View>
          <SkillsetChips skills={skills} />
        </View>

        {/* Portfolio (work samples, after skillsets) */}
        <PortfolioSection userId={isOwnProfile ? undefined : profileUuid} isOwnProfile={isOwnProfile} />

        {/* Profile completion meter — encourages personalization on this own-profile-only screen */}
        {(!showHunterChecklist || hunterChecklistComplete) && (
          <View style={styles.section}>
            <ProfileCompletionMeter
              input={{
                username: authProfile?.username,
                display_name: authProfile?.display_name,
                avatar_url: authProfile?.avatar,
                bio: authProfile?.about,
                location: authProfile?.location,
                banner_url: authProfile?.banner_url,
              }}
            />
          </View>
        )}

        {/* Platform Security & Trust Badges */}
        <View style={styles.section}>
          <TrustBadges compact={true} />
        </View>

        {/* Activity section removed per requirements */}

        {/* Past jobs (Focus-first P.1): finished and cancelled work from both sides. */}
        <View style={{ marginTop: -20 }} className="px-4 py-2">
          <TouchableOpacity
            className="flex-row items-center justify-between rounded-lg p-3 touch-target-min"
            style={{ backgroundColor: theme.surface }}
            onPress={() => router.push('/profile/past-jobs' as never)}
            accessibilityRole="button"
            accessibilityLabel="Past jobs"
            accessibilityHint="Opens the jobs you finished, posted, or cancelled"
            testID="profile-past-jobs"
          >
            <View className="flex-row items-center">
              <MaterialIcons name="task-alt" size={20} color={theme.textSecondary} />
              <Text className="text-sm font-medium ml-2" style={{ color: theme.text }}>Past jobs</Text>
            </View>
            <MaterialIcons name="chevron-right" size={20} color={theme.textSecondary} />
          </TouchableOpacity>
        </View>

        {/* History Link */}
        <View className="px-4 py-2">
          <TouchableOpacity
            className="flex-row items-center justify-between rounded-lg p-3 touch-target-min"
            style={{ backgroundColor: theme.surface }}
            onPress={() => setShowHistory(true)}
            accessibilityRole="button"
            accessibilityLabel="View history"
            accessibilityHint="Opens your completed, archived, and deleted bounties"
          >
            <View className="flex-row items-center">
              <MaterialIcons name="history" size={20} color={theme.textSecondary} />
              <Text className="text-sm font-medium ml-2" style={{ color: theme.text }}>View history</Text>
            </View>
            <MaterialIcons name="chevron-right" size={20} color={theme.textSecondary} />
          </TouchableOpacity>
        </View>
      </ScrollView>

      {/* Bottom navigation is now provided at app level; this spacer ensures content isn't obscured */}
    </View>
  )
}

export default ProfileScreen;

// formatTimeAgo removed with Activity section

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    section: {
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    badgeCount: {
      fontSize: 13,
      color: theme.textSecondary,
      marginTop: 4,
      marginBottom: 8,
    },
    verifyIdentityRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      marginTop: 12,
      paddingVertical: 12,
      paddingHorizontal: 14,
      borderRadius: 12,
      backgroundColor: theme.isDark ? theme.primaryTint : withAlpha(theme.primary, 0.1),
      borderWidth: 1,
      borderColor: theme.isDark ? theme.primaryTint : theme.primary,
    },
    verifyIdentityTextWrap: {
      flex: 1,
    },
    verifyIdentityTitle: {
      color: theme.text,
      fontSize: 14,
      fontWeight: '600',
    },
    verifyIdentitySubtitle: {
      color: theme.text,
      fontSize: 12,
      marginTop: 2,
    },
    sectionHeader: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      marginBottom: 12,
    },
    sectionTitle: {
      fontSize: 17,
      fontWeight: "600",
      color: theme.text,
    },
    editButton: {
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderWidth: 1,
      borderColor: theme.border,
      borderRadius: 4,
    },
    editButtonText: {
      fontSize: 12,
      color: theme.primaryLight,
    },
  });
}
