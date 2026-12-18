/**
 * The look of the poster's "my bounties" card on Home, shared with anything
 * that should read as part of it (the application alert banner).
 */
import type { AppTheme } from '../lib/themes/types';

// The reward pill keeps its own bright green in both modes.
export const CARD_ACCENT = '#4ADE80';
export const CARD_ACCENT_TEXT = '#052E16';

// Card colors. Frosted glass in both modes: the blur softens whatever feed
// content is behind, and `bg` is a fairly opaque tint on top of it so text
// stays easy to read however busy that content is. (On Android, where
// expo-blur doesn't blur by default, the tint alone is the background.)
export type CardPalette = {
  bg: string;
  blurTint: 'dark' | 'light';
  border: string;
  text: string;
  muted: string;
  track: string;
  /** Faint marks: grab handle, upcoming stage dots, inactive page dots. */
  subtle: string;
  /** Active page dot, tab icon. */
  strong: string;
};

export function makeCardPalette(theme: AppTheme): CardPalette {
  if (theme.isDark) {
    return {
      bg: 'rgba(16,20,19,0.72)',
      blurTint: 'dark',
      border: 'rgba(255,255,255,0.12)',
      text: '#ffffff',
      muted: 'rgba(255,255,255,0.6)',
      track: 'rgba(255,255,255,0.14)',
      subtle: 'rgba(255,255,255,0.3)',
      strong: '#ffffff',
    };
  }
  return {
    bg: 'rgba(255,255,255,0.72)',
    blurTint: 'light',
    border: 'rgba(0,0,0,0.08)',
    text: theme.text,
    muted: theme.textSecondary,
    track: 'rgba(0,0,0,0.08)',
    subtle: 'rgba(0,0,0,0.2)',
    strong: theme.text,
  };
}
