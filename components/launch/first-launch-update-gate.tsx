/**
 * Mounts nothing of the app until a new install has the latest update
 * (lib/launch/first-launch-update.ts), so no screen, sign-in or deep-link
 * handler starts on code that is about to be replaced. The launch screen
 * covers this the whole time.
 */
import React, { useEffect } from 'react';
import {
  runFirstLaunchUpdate,
  useFirstLaunchUpdatePending,
} from '../../lib/launch/first-launch-update';

export function FirstLaunchUpdateGate({ children }: { children: React.ReactNode }) {
  const pending = useFirstLaunchUpdatePending();
  useEffect(() => {
    void runFirstLaunchUpdate();
  }, []);
  return pending ? null : <>{children}</>;
}
