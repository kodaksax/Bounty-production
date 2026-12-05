import { MaterialIcons } from '@expo/vector-icons';
import React from 'react';
import type { ViewStyle } from 'react-native';

import type { AppError, ErrorCategory } from '../../lib/utils/app-error';
import { EmptyState } from './empty-state';

const ICONS: Partial<Record<ErrorCategory, keyof typeof MaterialIcons.glyphMap>> = {
  network: 'cloud-off',
  authentication: 'lock-outline',
  authorization: 'lock-outline',
  unavailable: 'search-off',
  rate_limit: 'hourglass-empty',
};

interface ErrorStateProps {
  error: AppError;
  /** What failed to load, as a heading: "We couldn't load your messages". */
  title?: string;
  onRetry?: () => void;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
  variant?: 'default' | 'compact' | 'card';
  style?: ViewStyle;
}

/**
 * The failed-to-load state for a screen or section, in place of content.
 * Use it instead of an empty state whenever the load failed: "No messages yet"
 * after a failed fetch tells the user something false.
 */
export function ErrorState({
  error,
  title,
  onRetry,
  secondaryActionLabel,
  onSecondaryAction,
  variant = 'default',
  style,
}: ErrorStateProps) {
  const canRetry = !!onRetry && (error.retryable || error.category === 'network');
  return (
    <EmptyState
      icon={ICONS[error.category] ?? 'error-outline'}
      title={title ?? error.title}
      description={error.message}
      actionLabel={canRetry ? 'Try again' : undefined}
      onAction={canRetry ? onRetry : undefined}
      secondaryActionLabel={secondaryActionLabel}
      onSecondaryAction={onSecondaryAction}
      variant={variant}
      tone="info"
      style={style}
    />
  );
}
