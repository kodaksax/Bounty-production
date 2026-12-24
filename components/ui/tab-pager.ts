import { createContext, useContext } from 'react'
import type { Animated } from 'react-native'
import type { Gesture } from 'react-native-gesture-handler'
import type { TabChangeSource } from '../../lib/analytics/screen-tracking'
import { useStatusBarStyle, type BarStyle } from '../../lib/system-bars'

type NativeGesture = ReturnType<typeof Gesture.Native>

/**
 * The tab shell's native horizontal pager (app/tabs/bounty-app.tsx), exposed
 * to the tabs inside it.
 *
 * - `gesture` lets a swipe nested inside a tab take precedence — the Inbox's
 *   My Work / My Bounties pan calls `.blocksExternalGesture(gesture)` so the
 *   pager waits for that pan to fail before it starts scrolling.
 * - `scrollX` (natively driven) plus `pageWidth` / `order` describe where
 *   the pager is, frame by frame.
 * - `getTabChangeSource` says what made the last tab change (null before
 *   the first one), for analytics.
 *
 * Null outside the shell (tests, any other host).
 */
export type TabPager = {
  gesture: NativeGesture
  scrollX: Animated.Value
  pageWidth: number
  order: readonly string[]
  getTabChangeSource: () => TabChangeSource | null
}

export const TabPagerContext = createContext<TabPager | null>(null)

export const useTabPager = () => useContext(TabPagerContext)

/**
 * The tab that is mostly on screen — the same key the tab bar highlights,
 * which flips at the halfway point of a swipe. Null outside the shell.
 *
 * Kept apart from TabPagerContext so a change here re-renders only what reads
 * it (a status-bar style), not every tab that holds the pager's gesture.
 */
export const TabOnScreenContext = createContext<string | null>(null)

/** True when tab `key` is the one on screen, or when not inside the pager at all. */
export function useIsTabOnScreen(key: string): boolean {
  const onScreen = useContext(TabOnScreenContext)
  return onScreen === null || onScreen === key
}

/**
 * States the status-bar icon style a tab needs while it is the one on screen
 * (and the shell is the focused screen). Every page in the pager is mounted at
 * once, so a tab can't simply mount a <StatusBar>: the last one mounted would
 * win regardless of which tab is showing.
 *
 * A component rather than a hook so that only it re-renders when the tab on
 * screen changes, not the (heavy) tab that renders it.
 */
export function TabStatusBarStyle({ tab, style }: { tab: string; style: BarStyle | null }) {
  useStatusBarStyle(style, useIsTabOnScreen(tab))
  return null
}
