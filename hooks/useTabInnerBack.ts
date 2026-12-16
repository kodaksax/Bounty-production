import { useEffect, useRef } from 'react';

/**
 * Android back inside a tab (#1170).
 *
 * Wallet and Profile open their sub-screens (Withdraw, Settings, FAQ) as local
 * state, not routes, so the tab shell can't see them: back jumped from the
 * middle of a withdrawal to the feed, and the half-filled form was still there
 * on returning. A sub-screen says here what its own back arrow does, and the
 * shell (useTabBackToFeed) asks the last one opened before it leaves the tab.
 *
 * One list for the shell to ask, rather than a BackHandler listener in each
 * sub-screen: the last listener registered wins, and the shell re-registers
 * its own on every tab change, over anything still open in the tab.
 */
const openIn = new Map<string, (() => void)[]>();

/** Runs the back of whatever was opened last in `tab`. False when nothing is open in it. */
export function closeInnermost(tab: string): boolean {
  const open = openIn.get(tab);
  if (!open?.length) return false;
  open[open.length - 1]();
  return true;
}

/** While `isOpen`, Android back in `tab` does what this sub-screen's own back arrow does. */
export function useTabInnerBack(tab: 'wallet' | 'profile', onBack: () => void, isOpen = true) {
  const latest = useRef(onBack);
  latest.current = onBack;
  useEffect(() => {
    if (!isOpen) return;
    const back = () => latest.current();
    openIn.set(tab, [...(openIn.get(tab) ?? []), back]);
    return () => {
      openIn.set(tab, (openIn.get(tab) ?? []).filter((entry) => entry !== back));
    };
  }, [tab, isOpen]);
}
