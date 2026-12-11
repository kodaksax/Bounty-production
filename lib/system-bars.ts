/**
 * System bars (status bar, home indicator / Android navigation bar): who
 * paints them and who picks the status-bar icon colour.
 *
 * The rule: every screen owns its own edges. The app is edge-to-edge on both
 * platforms (Android enforces it since SDK 54), and the root layout draws
 * nothing over the system bars — no strip, no fill. Whatever a screen draws
 * at its top and bottom edges is what shows behind the status bar and the
 * home indicator, so the colour there is always the colour of the section
 * that meets it, and it moves with the screen during transitions.
 *
 * A screen therefore:
 *   - pads the element that meets the top edge (its header, or its root view)
 *     by `useSafeAreaInsets().top`, or wraps itself in
 *     `<SafeAreaView edges={['top']}>` with that section's background;
 *   - pads the element that meets the bottom edge (a pinned footer, a
 *     composer, the end of a scroll view) by `insets.bottom`, with that
 *     element's background, so it extends under the home indicator;
 *   - never assumes an ancestor has already reserved an inset. None does.
 *
 * Status-bar icons default to the theme (dark icons on the cream light
 * theme, light icons on graphite). A screen whose top section is not the
 * theme background — a green banner, a photo — states the icon colour it
 * needs with `useStatusBarStyle`, which only applies while that screen is
 * focused.
 */
import { useEffect } from 'react';
import { StatusBar, type StatusBarProps } from 'react-native';
import { useIsScreenFocused } from '../hooks/useRouteFocus';

export type BarStyle = 'light' | 'dark';

/**
 * Icon colour that reads on a given background: light icons on dark colours,
 * dark icons on light ones (Rec. 709 luma of the channels, threshold 0.5 —
 * the same rule the old root strip used).
 * Accepts #rgb, #rrggbb and #rrggbbaa; anything else falls back to 'light'.
 */
export function statusBarStyleFor(color: string | null | undefined): BarStyle {
  if (!color) return 'light';
  let h = color.trim().replace('#', '');
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(h)) return 'light';
  const r = parseInt(h.substring(0, 2), 16) / 255;
  const g = parseInt(h.substring(2, 4), 16) / 255;
  const b = parseInt(h.substring(4, 6), 16) / 255;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.5 ? 'dark' : 'light';
}

/** The app-wide default: icons that read on the theme's screen background. */
export function defaultStatusBarStyle(isDark: boolean): BarStyle {
  return isDark ? 'light' : 'dark';
}

type StackEntry = ReturnType<typeof StatusBar.pushStackEntry>;

/**
 * Pushes a status-bar icon style while the calling screen is focused (and
 * `active`), and pops it on blur or unmount. Built on React Native's own
 * StatusBar entry stack, so it composes with the root `<StatusBar>` default:
 * the most recent entry wins, and popping falls back to whatever is below.
 *
 * Pass null to state nothing (the default applies). Screens in the tab shell's
 * pager are all mounted at once, so they pass `active` = "this tab is the one
 * on screen".
 *
 * No-op on web, which has no status bar to style.
 */
export function useStatusBarStyle(style: BarStyle | null | undefined, active = true): void {
  const focused = useIsScreenFocused();
  const on = !!style && active && focused;
  useEffect(() => {
    if (!on || typeof StatusBar?.pushStackEntry !== 'function') return;
    const props: StatusBarProps = {
      barStyle: style === 'light' ? 'light-content' : 'dark-content',
      animated: true,
    };
    let entry: StackEntry | null = null;
    try {
      entry = StatusBar.pushStackEntry(props);
    } catch {
      entry = null;
    }
    return () => {
      if (entry && typeof StatusBar?.popStackEntry === 'function') {
        try {
          StatusBar.popStackEntry(entry);
        } catch {
          // The native module can be gone during teardown; nothing to restore.
        }
      }
    };
  }, [on, style]);
}
