import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback } from 'react';
import { supabase } from '../lib/supabase';
import { useAuthContext } from './use-auth-context';

/**
 * Sends someone who is already verified to the verified screen instead of
 * offering them a fresh start. Reads identity-status rather than the cached
 * auth profile, which is not refreshed when verification completes.
 */
export function useRedirectIfVerified() {
  const { replace } = useRouter();
  const { session } = useAuthContext();

  useFocusEffect(
    useCallback(() => {
      let active = true;
      const accessToken = session?.access_token;
      supabase.functions
        .invoke('identity-status', {
          headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
        })
        .then(({ data }) => {
          if (active && data?.status === 'verified') replace('/verification/verified');
        })
        .catch(() => {});
      return () => {
        active = false;
      };
    }, [session?.access_token, replace])
  );
}
