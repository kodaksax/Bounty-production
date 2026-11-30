/**
 * Large text, the one rule every large-text layout uses (the job page header,
 * the tab bar): the system font scale is 130% or more, or the screen is
 * narrower than 330pt (a browser zoomed to 200% reports half its width, and a
 * phone that narrow can't fit the normal layouts at any text size).
 */
import { useWindowDimensions } from 'react-native';

export const LARGE_TEXT_FONT_SCALE = 1.3;
export const LARGE_TEXT_MAX_WIDTH = 330;

export function isLargeText(width: number, fontScale: number): boolean {
  return fontScale >= LARGE_TEXT_FONT_SCALE || (width > 0 && width < LARGE_TEXT_MAX_WIDTH);
}

export function useLargeText(): boolean {
  const { width, fontScale } = useWindowDimensions();
  return isLargeText(width, fontScale);
}
