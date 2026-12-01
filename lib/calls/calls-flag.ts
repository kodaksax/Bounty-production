import { Platform } from 'react-native';
import { useFeatureFlag } from '../posthog';

/**
 * Staged rollout of poster <-> helper calls. Only an explicit `true` shows
 * the Call button: a missing or unresolved flag keeps today's app. The
 * website never shows it (calls use the phone's own dialer).
 *
 * The server has its own switch (CALLS_ENABLED on the `calls` function), so
 * turning this flag on without the server ready only ever shows "Calls aren't
 * available right now".
 */
export const CALLS_FLAG = 'poster-hunter-calls';

export function useCallsEnabled(): boolean {
  const flag = useFeatureFlag(CALLS_FLAG);
  return Platform.OS !== 'web' && flag === true;
}
