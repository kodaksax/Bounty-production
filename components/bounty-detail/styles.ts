import { StyleSheet } from 'react-native';
import type { AppTheme } from '../../lib/themes/types';

/** Side padding of the sheet's content. */
export const SHEET_PADDING = 20;
/** Header height; content without a photo starts below it. */
export const HEADER_HEIGHT = 56;

/**
 * The detail sheet's one type scale (title 22, amount 30, body 16, meta 14)
 * and its hairline. Everything in components/bounty-detail reads from here.
 */
export function makeDetailStyles(theme: AppTheme) {
  return StyleSheet.create({
    title: { fontSize: 22, lineHeight: 28, fontWeight: '700', letterSpacing: -0.3, color: theme.text },
    amount: {
      fontSize: 30,
      lineHeight: 36,
      fontWeight: '700',
      letterSpacing: -0.6,
      color: theme.primaryLight,
      fontVariant: ['tabular-nums'],
    },
    body: { fontSize: 16, lineHeight: 24, color: theme.text },
    strong: { fontSize: 16, lineHeight: 22, fontWeight: '600', color: theme.text },
    meta: { fontSize: 14, lineHeight: 20, color: theme.textSecondary },
    divided: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.border,
    },
    row: { flexDirection: 'row', alignItems: 'center' },
    flex: { flex: 1, minWidth: 0 },
  });
}
