/**
 * Shared utilities for dispute resolution screens
 */
import type { AppTheme } from '../themes/types';

/** Readable as text on this theme's surfaces, and on its own tint (`${color}20`). */
export const getDisputeStatusColor = (status: string, theme: AppTheme): string => {
  switch (status) {
    case 'open':
      return theme.warningText;
    case 'under_review':
      return theme.infoText;
    case 'resolved':
      return theme.successText;
    default:
      return theme.textSecondary;
  }
};

export const getDisputeStatusIcon = (status: string): string => {
  switch (status) {
    case 'open':
      return 'error-outline';
    case 'under_review':
      return 'visibility';
    case 'resolved':
      return 'check-circle';
    case 'closed':
      return 'cancel';
    default:
      return 'help-outline';
  }
};

/**
 * Generate a unique ID for evidence items
 * Uses crypto.randomUUID if available, otherwise falls back to timestamp + random
 */
export const generateEvidenceId = (): string => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  // Fallback: timestamp + random number to reduce collision probability
  return `${Date.now()}-${Math.random().toString(36).substring(2, 15)}`;
};
