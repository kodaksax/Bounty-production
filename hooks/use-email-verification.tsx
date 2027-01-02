/**
 * Email Verification Hook
 * Provides email verification status and utilities
 */

import { useAuth } from '../providers/auth-provider';
import { checkEmailVerified } from '../lib/services/auth-service';
import { useEffect, useState } from 'react';
import { useEmailCodeRequired } from './use-email-code-gate';

export interface UseEmailVerificationResult {
  isEmailVerified: boolean;
  isLoading: boolean;
  canPostBounties: boolean;
  canWithdrawFunds: boolean;
  /** A new email account that must type an emailed code before posting or offering. */
  needsEmailCode: boolean;
  userEmail?: string;
  refreshVerificationStatus: () => Promise<void>;
}

/**
 * Hook to check if the current user's email is verified
 * and provide related permissions
 */
export function useEmailVerification(): UseEmailVerificationResult {
  const { session, isEmailVerified: authEmailVerified } = useAuth();
  const [isChecking, setIsChecking] = useState(false);
  const [localVerified, setLocalVerified] = useState(authEmailVerified);
  const needsEmailCode = useEmailCodeRequired();

  useEffect(() => {
    setLocalVerified(authEmailVerified);
  }, [authEmailVerified]);

  const refreshVerificationStatus = async () => {
    if (!session) return;
    
    setIsChecking(true);
    const verified = await checkEmailVerified();
    setLocalVerified(verified);
    setIsChecking(false);
  };

  return {
    isEmailVerified: localVerified && !needsEmailCode,
    isLoading: isChecking,
    canPostBounties: localVerified && !needsEmailCode,
    // Withdrawals are not part of the email code; they keep the old rule.
    canWithdrawFunds: localVerified,
    needsEmailCode,
    userEmail: session?.user?.email,
    refreshVerificationStatus,
  };
}
