/**
 * Re-reads a screen each time someone comes back to it inside the app: from a
 * chat, the dispute form, support. Not on first open, where the screen's own
 * load already runs.
 *
 * The other two ways to come back are covered by useRealtimeRefresh: the app
 * returning from the background, and a change made on another device. This one
 * is for changes that touch no row the screen watches, such as a dispute.
 */
import { useFocusEffect } from 'expo-router';
import { useCallback, useRef } from 'react';

export function useRefreshOnFocus(refresh: () => unknown): void {
  // Through a ref, so a new function identity (auth restoring) isn't a focus.
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const focusedBefore = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (!focusedBefore.current) {
        focusedBefore.current = true;
        return;
      }
      void refreshRef.current();
    }, [])
  );
}
