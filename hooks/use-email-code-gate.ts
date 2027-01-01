import { useSyncExternalStore } from 'react';
import { getEmailCodeGateState, subscribeEmailCodeGate } from '../lib/services/email-code-gate';

/**
 * Whether this account must confirm its email with a code before posting or
 * offering. Kept up to date by EmailCodeSheetHost (components/email-code-sheet.tsx).
 */
export function useEmailCodeRequired(): boolean {
  return useSyncExternalStore(subscribeEmailCodeGate, getEmailCodeGateState, getEmailCodeGateState).required;
}
