import { useFeatureFlag } from '../posthog';

/**
 * Staged rollout of "Reopen for other hunters" on a hunter's cancellation
 * request (#1112). Only an explicit `true` shows the button: a missing or
 * unresolved flag keeps today's accept-or-reject screen.
 *
 * Turn it on only after 20261210130000_reopen_bounty_after_hunter_cancellation
 * is applied. Before that, the RPC is missing and the screen says reopening
 * isn't available, which is safe but useless.
 */
export const REOPEN_AFTER_CANCELLATION_FLAG = 'reopen-after-hunter-cancellation';

export function useReopenAfterCancellationEnabled(): boolean {
  return useFeatureFlag(REOPEN_AFTER_CANCELLATION_FLAG) === true;
}
