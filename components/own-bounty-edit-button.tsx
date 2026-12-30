/**
 * "Edit" for a poster looking at their own bounty outside the job page: the
 * feed's card, compact row, grid and featured cards, and the detail sheet.
 *
 * Editing used to be reachable only from My Jobs → Other options → Edit job
 * details. Posters who spot a mistake on the feed now fix it from where they
 * see it.
 *
 * There is deliberately no second editor here. Every entry point opens the
 * job page with ?openEdit=true, which already decides what "edit" may mean
 * for this bounty right now (app/postings/[bountyId]/index.tsx,
 * openDetailsEditor): the full editor while the terms can still change (open,
 * nobody hired, nobody applied), the add-only "Add details" sheet once they
 * can't, and an explanation when neither applies. The feed doesn't know a
 * bounty's offers, so it must not decide that itself.
 *
 * Renders nothing unless the signed-in user posted the bounty.
 */
import { MaterialIcons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React, { useCallback, useMemo } from 'react';
import { StyleSheet, Text, TouchableOpacity, type StyleProp, type ViewStyle } from 'react-native';
import { useAuthContext } from '../hooks/use-auth-context';
import { useHapticFeedback } from '../lib/haptic-feedback';
import { analyticsService } from '../lib/services/analytics-service';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';

/** Where the poster tapped Edit, for `bounty_edit_entry_tapped`. */
export type BountyEditEntrySource =
  | 'feed_card'
  | 'feed_compact'
  | 'feed_grid'
  | 'feed_featured'
  | 'detail_sheet'
  | 'job_page_top_bar';

export const EDIT_BOUNTY_COPY = {
  edit: 'Edit',
  addDetails: 'Add details',
  label: (title?: string) => (title ? `Edit your bounty: ${title}` : 'Edit your bounty'),
} as const;

/** True when the signed-in user posted this bounty. */
export function isOwnBounty(
  posterId: string | number | null | undefined,
  currentUserId: string | null | undefined
): boolean {
  return currentUserId != null && posterId != null && String(posterId) === String(currentUserId);
}

export function useIsOwnBounty(posterId: string | number | null | undefined): boolean {
  const { session } = useAuthContext();
  return isOwnBounty(posterId, session?.user?.id ?? null);
}

/** The job page with its editor open (the same link My Jobs and notifications use). */
export function editBountyHref(bountyId: string | number) {
  return {
    pathname: '/postings/[bountyId]' as const,
    params: { bountyId: String(bountyId), openEdit: 'true' },
  };
}

export function trackBountyEditEntry(bountyId: string | number, source: BountyEditEntrySource): void {
  // Best-effort: a failed event never blocks the edit.
  try {
    void Promise.resolve(
      analyticsService.trackEvent('bounty_edit_entry_tapped', { bounty_id: String(bountyId), source })
    ).catch(() => {});
  } catch {
    // ignore
  }
}

export function openBountyEditor(
  router: Pick<ReturnType<typeof useRouter>, 'push'>,
  bountyId: string | number,
  source: BountyEditEntrySource
): void {
  trackBountyEditEntry(bountyId, source);
  router.push(editBountyHref(bountyId) as never);
}

interface OwnBountyEditButtonProps {
  bountyId: string | number;
  posterId: string | number | null | undefined;
  source: BountyEditEntrySource;
  title?: string;
  /**
   * `pill` is an outlined button with a label; `chip` is a small label for
   * tight cards; `onImage` is the chip drawn over a photo or gradient.
   */
  variant?: 'pill' | 'chip' | 'onImage';
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export function OwnBountyEditButton({
  bountyId,
  posterId,
  source,
  title,
  variant = 'pill',
  style,
  testID = 'own-bounty-edit',
}: OwnBountyEditButtonProps) {
  const own = useIsOwnBounty(posterId);
  const router = useRouter();
  const { triggerHaptic } = useHapticFeedback();
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);

  const onPress = useCallback(
    (e?: { stopPropagation?: () => void }) => {
      // Inside a card that opens the detail sheet: this press is the edit only.
      e?.stopPropagation?.();
      triggerHaptic('light');
      openBountyEditor(router, bountyId, source);
    },
    [router, bountyId, source, triggerHaptic]
  );

  if (!own) return null;

  const small = variant !== 'pill';
  const iconColor = variant === 'onImage' ? '#ffffff' : theme.primaryLight;
  return (
    <TouchableOpacity
      onPress={onPress}
      style={[s.base, variant === 'pill' ? s.pill : variant === 'chip' ? s.chip : s.onImage, style]}
      hitSlop={small ? { top: 10, bottom: 10, left: 10, right: 10 } : undefined}
      accessibilityRole="button"
      accessibilityLabel={EDIT_BOUNTY_COPY.label(title)}
      testID={testID}
    >
      <MaterialIcons name="edit" size={small ? 12 : 18} color={iconColor} />
      <Text
        style={[s.text, small && s.textSmall, variant === 'onImage' && s.textOnImage]}
        maxFontSizeMultiplier={small ? 1.3 : 1.6}
        numberOfLines={1}
      >
        {EDIT_BOUNTY_COPY.edit}
      </Text>
    </TouchableOpacity>
  );
}

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    base: { flexDirection: 'row', alignItems: 'center', borderRadius: 999 },
    pill: {
      gap: 6,
      minHeight: 48,
      paddingHorizontal: 16,
      borderWidth: 1.5,
      borderColor: t.primaryLight,
      backgroundColor: t.surface,
    },
    chip: {
      gap: 4,
      paddingHorizontal: 10,
      paddingVertical: 4,
      backgroundColor: t.primaryTint,
    },
    onImage: {
      gap: 3,
      paddingHorizontal: 8,
      paddingVertical: 3,
      backgroundColor: 'rgba(0,0,0,0.55)',
    },
    text: { color: t.primaryLight, fontWeight: '700', fontSize: 16 },
    textSmall: { fontSize: 12 },
    textOnImage: { color: '#ffffff', fontSize: 11 },
  });
}
