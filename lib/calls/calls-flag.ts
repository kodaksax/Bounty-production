import { Platform } from 'react-native';
import { useFeatureFlag } from '../posthog';

/**
 * Staged rollout of poster <-> helper calls. Only an explicit `true` shows
 * the Call button: a missing or unresolved flag keeps today's app. The
 * website never shows it (calls use the phone's own dialer).
 *
 * The server still decides every call (rpc_call_availability, then
 * rpc_call_reveal_number at the tap). Turning this flag on before the
 * migration is applied shows no Call button: the availability check fails,
 * and an unknown answer never shows the button.
 */
export const CALLS_FLAG = 'poster-hunter-calls';

export function useCallsEnabled(): boolean {
  const flag = useFeatureFlag(CALLS_FLAG);
  return Platform.OS !== 'web' && flag === true;
}
