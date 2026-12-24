"use client"

import { CreateBountyFlow } from "app/screens/CreateBounty"
import { useFocusEffect, useRouter } from "expo-router"
import * as React from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import { View } from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import type { ComposerEntryKind } from "../../lib/analytics/composer-entry"
import type { TabChangeSource } from "../../lib/analytics/screen-tracking"
import { getBottomNavBaseClearance } from "../../lib/constants/navigation"
import { useAppThemeContext } from "../../lib/themes/AppThemeContext"

interface NeedHelpScreenProps {
  activeScreen: string
  setActiveScreen: (screen: string) => void
  onBountyPosted?: () => void // Callback when a bounty is successfully posted
  /**
   * Puts My Jobs, on this bounty, under the bounty's page. So "back" from the
   * page lands where the poster will find it from now on, with that tab lit,
   * rather than on the Home feed.
   */
  onShowInMyJobs?: (bountyId: string) => void
  setShowBottomNav?: (show: boolean) => void
  /**
   * Whether the Post tab is the settled, on-screen tab. The tab shell keeps
   * this screen mounted off-screen beside Home and Profile so swiping in is
   * instant; while false the flow is inert (see CreateBountyFlow's
   * `isActive`). Defaults to true.
   */
  isActive?: boolean
  /**
   * Where this visit to the Post tab came from, when something other than the
   * tab itself sent the poster here. Becomes the composer's `entry_point`.
   */
  entryPoint?: string
  /**
   * How this visit to the Post tab started (`composer_opened.entry_kind`).
   * Required: the shell knows whether it was a tab visit, a CTA, the resume
   * sheet, onboarding or a link; this screen cannot tell.
   */
  entryKind: ComposerEntryKind
  /** What made the shell's last tab change; see CreateBountyFlow. */
  getTabChangeSource?: () => TabChangeSource | null
}

/**
 * NeedHelpScreen — the "Need Help" bottom-nav tab.
 *
 * Hosts only the post-a-bounty workflow. All creation behavior (draft
 * persistence, attachments, location, schedule, compensation, escrow funding
 * and publish) lives in CreateBountyFlow — this screen is just its shell. The
 * flow owns the full screen so its progress bar sits at the top, matching the
 * design; there is deliberately no branding/wallet header here.
 */
export function NeedHelpScreen({ activeScreen, setActiveScreen, onBountyPosted, onShowInMyJobs, setShowBottomNav, isActive = true, entryPoint = "need_help_tab", entryKind, getTabChangeSource }: NeedHelpScreenProps) {
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const { theme } = useAppThemeContext()

  // Bumping this remounts CreateBountyFlow so leaving the tab — by tab bar,
  // swipe, cancel or "Manage bounty" — resets it to step 1 instead of dropping
  // the poster back where they left off. The exception is a posted bounty: its
  // confirmation screen stays until the poster taps "Manage bounty" or "Post
  // another", so a stray tap on Home doesn't lose it. The shell used to unmount this whole
  // screen on leave; now that it stays mounted as a neighbour, the reset
  // happens here instead. The old flow instance unmounts exactly as it did
  // then, so post_step_abandoned / post_abandoned still fire on leave. It
  // runs once the shell reports the Post tab no longer settled, i.e. after
  // the slide away, so the fresh mount never competes with the animation.
  const [flowKey, setFlowKey] = useState(0)
  const keepOnLeaveRef = useRef(false)
  const handleKeepOnLeaveChange = useCallback((keep: boolean) => {
    keepOnLeaveRef.current = keep
  }, [])
  const restartFlow = useCallback(() => {
    keepOnLeaveRef.current = false
    setFlowKey((k) => k + 1)
  }, [])
  const wasActiveRef = useRef(isActive)
  useEffect(() => {
    const wasActive = wasActiveRef.current
    wasActiveRef.current = isActive
    if (wasActive && !isActive && !keepOnLeaveRef.current) restartFlow()
    // A "Post a bounty" button, "Post again" or a link asks for the composer,
    // not for the last bounty's confirmation. Only the tab itself returns to it.
    if (!wasActive && isActive && keepOnLeaveRef.current && entryKind !== "tab_visit") restartFlow()
  }, [isActive, entryKind, restartFlow])

  // The shell stays mounted under a screen pushed over it (the posted bounty's
  // page), where the flow must not answer Android back.
  const [isFocused, setIsFocused] = useState(true)
  useFocusEffect(
    useCallback(() => {
      setIsFocused(true)
      return () => setIsFocused(false)
    }, [])
  )

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: theme.background,
        // No paddingTop: the flow applies it (topInset) so step 1's green hero
        // can run under the status bar. The flow owns its own CTA spacing, so this screen only clears the
        // shared BottomNav itself and does not add the extra 16px list gap.
        paddingBottom: getBottomNavBaseClearance(insets.bottom),
      }}
    >
      <CreateBountyFlow
        key={flowKey}
        entryPoint={entryPoint}
        entryKind={entryKind}
        getTabChangeSource={getTabChangeSource}
        // Every flow instance here only becomes active when the poster
        // navigates to the Post tab (tab bar, swipe or an in-app CTA), and
        // CreateBountyFlow fires nothing while inactive — so whenever this
        // instance reports anything, a deliberate navigation got the poster
        // here. Instances remounted on leave sit inactive until the next one.
        // A deliberate navigation is not the same as intent to post, though:
        // a tab visit sends composer_opened too. entry_kind tells them apart.
        deliberateTap
        isActive={isActive && isFocused}
        onKeepOnLeaveChange={handleKeepOnLeaveChange}
        onRestart={restartFlow}
        topInset={insets.top}
        onComplete={(bountyId) => {
          keepOnLeaveRef.current = false
          // After creation, the bounty's own page says it's live (stage A),
          // over My Jobs. The feed is refreshed for when they go Home.
          setShowBottomNav?.(true)
          if (bountyId && onShowInMyJobs) onShowInMyJobs(String(bountyId))
          else setActiveScreen('bounty')
          onBountyPosted?.()
          if (bountyId) {
            router.push({ pathname: '/postings/[bountyId]', params: { bountyId: String(bountyId), posted: '1' } } as never)
          }
        }}
        onCancel={() => {
          keepOnLeaveRef.current = false
          // Exit the flow: return to the feed and show nav. Leaving the tab
          // resets the flow to step 1 (see flowKey above).
          setShowBottomNav?.(true)
          setActiveScreen('bounty')
        }}
        onStepChange={() => {
          // Keep BottomNav visible on all steps
          setShowBottomNav?.(true)
        }}
      />
    </View>
  )
}

export default NeedHelpScreen
