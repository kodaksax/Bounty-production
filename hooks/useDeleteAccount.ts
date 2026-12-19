import { router } from 'expo-router';
import * as SecureStore from 'expo-secure-store';
import { useCallback, useState } from 'react';
import { Alert } from 'react-native';
import { bountyAppTabPath } from '../lib/navigation/bounty-app-tab';
import { supportContactHref } from '../lib/navigation/support';
import { ACCOUNT_DELETION_COPY, checkAccountDeletion, deleteUserAccount } from '../lib/services/account-deletion-service';
import { authProfileService } from '../lib/services/auth-profile-service';
import { deletionBlockedCopy, deletionConfirmCopy, type DeletionReason } from '../lib/utils/account-deletion-copy';
import { clearIntentionalSignOut, markIntentionalSignOut } from '../lib/utils/session-handler';
import { useSingleFlightCallback } from './useSingleFlight';

/** Resolves true when the person picks the action, false for anything else, including dismissing it. */
function ask(title: string, message: string, action: string, destructive: boolean): Promise<boolean> {
  return new Promise(resolve => {
    Alert.alert(
      title,
      message,
      [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
        { text: action, style: destructive ? 'destructive' : 'default', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) }
    );
  });
}

function showBlocked(reasons: DeletionReason[]): void {
  const copy = deletionBlockedCopy(reasons);
  const go = {
    jobs: { text: 'See my jobs', onPress: () => router.push(bountyAppTabPath('messages') as never) },
    wallet: { text: 'Open wallet', onPress: () => router.push(bountyAppTabPath('wallet') as never) },
  };
  Alert.alert(copy.title, copy.message, [
    { text: 'Close', style: 'cancel' },
    { text: 'Contact support', onPress: () => router.push(supportContactHref({ entry: 'account_status' }) as never) },
    ...(copy.nextStep ? [go[copy.nextStep]] : []),
  ]);
}

/**
 * The whole "delete my account" conversation: check what has to be settled
 * first, say what would be lost, confirm twice, delete.
 *
 * The check comes before any question, so nobody confirms twice and is then
 * refused. The server checks again when it deletes.
 */
export function useDeleteAccount(userId: string | null | undefined): { start: () => void; busy: boolean } {
  const [busy, setBusy] = useState(false);

  const run = useSingleFlightCallback(async () => {
    if (!userId) {
      Alert.alert("Couldn't delete your account", ACCOUNT_DELETION_COPY.sessionEnded);
      return;
    }

    setBusy(true);
    try {
      let checked = await checkAccountDeletion();
      while (!checked.ok) {
        if (!checked.retryable) {
          Alert.alert("Couldn't delete your account", checked.message);
          return;
        }
        if (!(await ask("Couldn't delete your account", checked.message, 'Try again', false))) return;
        checked = await checkAccountDeletion();
      }
      if (checked.check.reasons.length > 0) {
        showBlocked(checked.check.reasons);
        return;
      }

      if (!(await ask('Delete your account?', deletionConfirmCopy(checked.check), 'Delete', true))) return;
      if (!(await ask('Delete it for good?', "We can't bring your account back afterwards.", 'Yes, delete it', true))) return;

      for (;;) {
        markIntentionalSignOut();
        const result = await deleteUserAccount();
        if (result.success) break;
        // Nothing was signed out, so the next sign-out is not this one.
        clearIntentionalSignOut();
        if (result.reasons) {
          showBlocked(result.reasons);
          return;
        }
        if (!result.retryable) {
          Alert.alert("Couldn't delete your account", result.message);
          return;
        }
        if (!(await ask("Couldn't delete your account", result.message, 'Try again', false))) return;
      }

      await Promise.allSettled([
        authProfileService.clearUserDraftData(userId),
        SecureStore.deleteItemAsync('sb-access-token'),
        SecureStore.deleteItemAsync('sb-refresh-token'),
      ]);
      // deleteUserAccount() has already signed this device out.
      router.replace('/auth/sign-in-form');
      Alert.alert('Account deleted', 'Your account is gone. Thanks for trying Bounty.');
    } catch (error) {
      clearIntentionalSignOut();
      console.error('[DeleteAccount] Unexpected error:', error);
      Alert.alert("Couldn't delete your account", ACCOUNT_DELETION_COPY.unexpected);
    } finally {
      setBusy(false);
    }
  });

  const start = useCallback(() => void run(), [run]);
  return { start, busy };
}
