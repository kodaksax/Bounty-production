import { MaterialIcons } from '@expo/vector-icons';
import type { BountyDraft } from 'app/hooks/useBountyDraft';
import React, { useMemo } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAppThemeContext } from '../../../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../../../lib/themes/types';
import {
  AcquisitionOptions,
  AcquisitionSkip,
} from '../../../../components/onboarding/AcquisitionQuestion';
import type { AcquisitionQuestionState } from '../../../../hooks/useAcquisitionQuestion';
import { ACQUISITION_QUESTION } from '../../../../lib/onboarding/acquisition-question';
import { useRequestExpiryPolicy } from '../../../../hooks/useRequestExpiryPolicy';
import { formatExpiryWindow } from '../../../../lib/utils/request-expiry';
import {
  describeMissingDetails,
  getDraftCompleteness,
  type MissingDetail,
} from '../../../../lib/utils/bounty-completeness';
import { QuickStepLayout } from './QuickStepLayout';
import { withAlpha } from '../../../../lib/utils';

/** Which optional detail a row edits — maps to the step screen to open. */
export type DetailTarget = 'photos' | 'where' | 'when';

interface StepPostPublishProps {
  /** Snapshot of the draft as published, plus any details added since. */
  draft: BountyDraft;
  /** Open the step screen that owns a given detail. */
  onAddDetail: (target: DetailTarget) => void;
  /** The one way on: the bounty's own page, over My Jobs (see who applied, edit, take down). */
  onManage: () => void;
  /** Starts a new post. Omit to hide it. */
  onPostAnother?: () => void;
  /** Someone has applied: the terms are locked, so the rows stop being editable. */
  hasApplicants?: boolean;
  /**
   * True when the reward was charged and held at publish (fund-at-post). False
   * for pay-at-accept, where nothing is charged until the poster hires. The
   * server decides this (trg_bounties_normalize_funding_mode), so it comes
   * from the publish result, not the draft.
   */
  funded?: boolean;
  /**
   * Hunters the server confirms it told about this bounty
   * (hooks/useHuntersNotified.ts), or null when that isn't known. Never a
   * guess: with null the screen says only that hunters can apply.
   */
  huntersNotified?: number | null;
  /** "How did you hear about Bounty?", rendered only while it is being asked. */
  acquisitionQuestion?: AcquisitionQuestionState;
  step: number;
  totalSteps: number;
}

const NOT_ADDED = 'Not added yet';

/** Summarises the optional photos/details in one line. */
function describeContext(photoCount: number, description?: string): string {
  const hasDetails = (description || '').trim().length > 0;
  const photos = photoCount > 0 ? `${photoCount} photo${photoCount === 1 ? '' : 's'}` : null;

  if (photos && hasDetails) return `${photos}, details added`;
  if (photos) return `${photos} added`;
  if (hasDetails) return 'Details added';
  return NOT_ADDED;
}

/** "Edit" beside something that's there; "Add" only beside something missing. */
function rowAction(value: string): 'Add' | 'Edit' {
  return value === NOT_ADDED ? 'Add' : 'Edit';
}

/** Human-readable timing label for the summary row. */
function describeSchedule(draft: BountyDraft): string {
  if (draft.scheduleType === 'asap') return 'ASAP';
  if (draft.scheduleType === 'flexible') return 'Flexible';
  if (draft.scheduleType === 'scheduled' && draft.startDate) {
    const start = new Date(draft.startDate);
    const now = new Date();
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    if (start.toDateString() === now.toDateString()) return 'Today';
    if (start.toDateString() === tomorrow.toDateString()) return 'Tomorrow';
    return start.toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
  }
  return NOT_ADDED;
}

/**
 * The confirmation screen for the posting flow — the bounty is already live by
 * the time this renders.
 *
 * It stays on the Post tab until the poster moves on, long after the
 * celebration has gone, so it has to say by itself that the bounty is live,
 * where to find it, and what happens now. It used to open with "Add a few
 * details…" under a "3/3" progress bar with a "Continue" button, which read as
 * one more step before posting. Every row below is optional.
 *
 * Budget is intentionally read-only here. Escrow is funded at publish time
 * against the published amount, so changing it after the fact would desync the
 * bounty from its escrow row — see bountyService.updateBountyDetails.
 */
export function StepPostPublish({
  draft,
  onAddDetail,
  onManage,
  onPostAnother,
  hasApplicants = false,
  funded = false,
  huntersNotified = null,
  acquisitionQuestion,
  step,
  totalSteps,
}: StepPostPublishProps) {
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const { expiryHours } = useRequestExpiryPolicy();

  const photoCount = draft.attachments?.length ?? 0;
  const locationValue =
    draft.workType === 'online' ? 'Online' : draft.location || NOT_ADDED;

  // Scope / where / when are what a hunter reads to decide whether a job is
  // worth taking. The feed badges listings missing any of them as "Limited
  // details" and ranks them below complete ones, so surface that here while
  // the poster can still fix it in a couple of taps.
  const { isComplete, missing } = useMemo(() => getDraftCompleteness(draft), [draft]);
  // Which summary row each missing piece maps to, so those rows can be
  // highlighted rather than sitting quietly among the optional ones.
  const missingRowKeys = useMemo(() => {
    const map: Record<MissingDetail, string> = {
      scope: 'photos',
      location: 'location',
      timing: 'date',
    };
    return new Set(missing.map(m => map[m]));
  }, [missing]);

  const rows: {
    key: string;
    icon: keyof typeof MaterialIcons.glyphMap;
    label: string;
    value: string;
    target?: DetailTarget;
  }[] = [
    { key: 'task', icon: 'description', label: 'Task', value: draft.title || 'Not set' },
    {
      key: 'photos',
      icon: 'image',
      label: 'Photos & details',
      value: describeContext(photoCount, draft.description),
      target: 'photos',
    },
    {
      key: 'location',
      icon: draft.workType === 'online' ? 'language' : 'place',
      label: 'Location',
      value: locationValue,
      target: 'where',
    },
    {
      key: 'date',
      icon: 'calendar-today',
      label: 'Date',
      value: describeSchedule(draft),
      target: 'when',
    },
    {
      key: 'budget',
      icon: 'attach-money',
      label: 'Budget',
      value: draft.isForHonor ? 'For honor' : `$${draft.amount} flat rate`,
    },
  ];

  // What the poster should expect from here (SBA-10). The payment line says
  // the same thing StepPay said before publishing.
  const amountLabel = `$${draft.amount || 0}`;
  const nextSteps: { key: string; icon: keyof typeof MaterialIcons.glyphMap; text: string }[] = [
    {
      key: 'arrive',
      icon: 'schedule',
      // No promise of speed: about a third of bounties hear from someone within
      // six hours, and some never do.
      text: huntersNotified
        ? `We've told ${huntersNotified} ${huntersNotified === 1 ? 'hunter' : 'hunters'} ${draft.workType === 'online' ? 'about it' : 'nearby'}. It can take a day or more for someone to apply, and we'll let you know each time.`
        : "Hunters can apply now. It can take a day or more, and we'll let you know each time someone does.",
    },
    {
      key: 'choose',
      icon: 'how-to-reg',
      text: "You choose who to hire. You'll see each person's ratings and whether their ID was checked. Nobody starts until you accept them.",
    },
    {
      key: 'pay',
      icon: draft.isForHonor ? 'volunteer-activism' : 'verified-user',
      text: draft.isForHonor
        ? 'This is a for-honor bounty, so no payment is involved.'
        : funded
          ? `Your ${amountLabel} is already held. It's released only when you approve the work, and it comes back to you if you cancel before hiring.`
          : `You're only charged when you hire. ${amountLabel} is held then, and released when you approve the work. If you don't hire anyone, you pay nothing.`,
    },
    {
      key: 'expire',
      icon: 'timer',
      text: `If you don't answer an application within ${formatExpiryWindow(expiryHours)}, it closes automatically.`,
    },
  ];

  return (
    <QuickStepLayout
      step={step}
      totalSteps={totalSteps}
      hideProgress
      titleIcon={
        <MaterialIcons name={hasApplicants ? 'groups' : 'check-circle'} size={30} color={theme.primary} />
      }
      title={hasApplicants ? 'Someone applied to your bounty.' : 'Your bounty is live.'}
      subtitle={
        hasApplicants
          ? 'See who they are, then choose who to hire.'
          : "You're all set for now. You'll see who applies in My Jobs, at the bottom of the screen."
      }
      ctaLabel={hasApplicants ? 'See who applied' : 'View my bounty'}
      onCta={onManage}
    >
      {!isComplete && !hasApplicants && (
        <View style={styles.gapCallout}>
          <MaterialIcons name="info-outline" size={18} color={theme.warningText} />
          <Text style={styles.gapCalloutText}>
            Hunters can&apos;t see {describeMissingDetails(missing)} yet. Until you add{' '}
            {missing.length > 1 ? 'these' : 'this'}, your bounty shows a “Limited details” tag and
            ranks below complete listings.
          </Text>
        </View>
      )}

      <Text
        style={[
          styles.sectionLabel,
          !isComplete && !hasApplicants && styles.sectionLabelSpaced,
        ]}
        accessibilityRole="header"
      >
        What happens next
      </Text>
      <View style={[styles.card, styles.nextCard]} testID="post-publish-what-next">
        {nextSteps.map(item => (
          <View key={item.key} style={styles.nextRow}>
            <MaterialIcons name={item.icon} size={18} color={theme.primary} style={styles.nextIcon} />
            <Text style={styles.nextText}>{item.text}</Text>
          </View>
        ))}
      </View>

      <Text style={[styles.sectionLabel, styles.sectionLabelSpaced]} accessibilityRole="header">
        Your bounty&apos;s details
      </Text>
      <Text style={styles.sectionHint}>
        {hasApplicants
          ? "The details they applied on can't change now. You can still add a note from your bounty's page."
          : 'You can change these until someone applies.'}
      </Text>

      <View style={styles.card}>
        {rows.map((row, index) => {
          const flagged = !hasApplicants && missingRowKeys.has(row.key);
          return (
            <View
              key={row.key}
              style={[styles.row, index < rows.length - 1 ? styles.rowDivider : null]}
            >
              <View style={[styles.iconCircle, flagged && styles.iconCircleFlagged]}>
                <MaterialIcons
                  name={row.icon}
                  size={20}
                  color={flagged ? (theme.warningText) : theme.primary}
                />
              </View>

              <View style={styles.rowText}>
                <Text style={styles.rowLabel}>{row.label}</Text>
                <Text
                  style={[styles.rowValue, flagged && styles.rowValueFlagged]}
                  numberOfLines={2}
                >
                  {row.value}
                </Text>
              </View>

              {row.target && !hasApplicants ? (
                <TouchableOpacity
                  onPress={() => onAddDetail(row.target!)}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  accessibilityRole="button"
                  accessibilityLabel={`${rowAction(row.value)} ${row.label}`}
                >
                  <Text style={[styles.add, flagged && styles.addFlagged]}>{rowAction(row.value)}</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          );
        })}
      </View>

      {onPostAnother && (
        <TouchableOpacity onPress={onPostAnother} style={styles.postAnother} accessibilityRole="button">
          <Text style={styles.postAnotherText}>Post another bounty</Text>
        </TouchableOpacity>
      )}

      {acquisitionQuestion?.status === 'ask' && (
        <View testID="post-publish-acquisition-question">
          <Text style={[styles.sectionLabel, styles.sectionLabelSpaced]} accessibilityRole="header">
            {ACQUISITION_QUESTION}
          </Text>
          <AcquisitionOptions onSelect={acquisitionQuestion.answer} />
          <AcquisitionSkip onSkip={acquisitionQuestion.skip} />
        </View>
      )}
      {acquisitionQuestion?.status === 'answered' && (
        <Text style={styles.acquisitionThanks} accessibilityLiveRegion="polite">
          Thanks for telling us.
        </Text>
      )}
    </QuickStepLayout>
  );
}

export default StepPostPublish;

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    sectionLabel: {
      marginBottom: 10,
      fontSize: 15,
      fontWeight: '700',
      color: theme.text,
    },
    sectionLabelSpaced: { marginTop: 24 },
    sectionHint: { marginTop: -4, marginBottom: 10, fontSize: 14, lineHeight: 20, color: theme.textSecondary },
    // Text only: "View my bounty" is the one button this screen leads with.
    postAnother: { minHeight: 48, marginTop: 8, alignItems: 'center', justifyContent: 'center' },
    postAnotherText: { fontSize: 16, fontWeight: '600', color: theme.primaryLight },
    acquisitionThanks: { marginTop: 24, fontSize: 15, color: theme.textSecondary },
    nextCard: { paddingVertical: 8, paddingHorizontal: 18 },
    nextRow: { flexDirection: 'row', alignItems: 'flex-start', paddingVertical: 8 },
    nextIcon: { marginTop: 1, marginRight: 12 },
    nextText: { flex: 1, fontSize: 14, lineHeight: 20, color: theme.text },
    card: {
      borderRadius: 24,
      backgroundColor: theme.surface,
      borderWidth: 1,
      ...theme.insetBorder, // pressed-in edge: dark top → light bottom
      overflow: 'hidden',
    },
    row: { flexDirection: 'row', alignItems: 'center', padding: 18 },
    rowDivider: { borderBottomWidth: 1, borderBottomColor: theme.border },
    iconCircle: {
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: theme.isDark ? withAlpha(theme.primary, 0.22) : withAlpha(theme.primary, 0.12),
      alignItems: 'center',
      justifyContent: 'center',
      marginRight: 16,
    },
    rowText: { flex: 1 },
    rowLabel: { fontSize: 15, color: theme.textSecondary },
    rowValue: { marginTop: 3, fontSize: 17, fontWeight: '700', color: theme.text },
    rowValueFlagged: { color: theme.warningText },
    add: { fontSize: 16, fontWeight: '600', color: theme.primaryLight },
    addFlagged: { color: theme.warningText },
    iconCircleFlagged: {
      backgroundColor: theme.isDark ? withAlpha(theme.warning, 0.22) : withAlpha(theme.warning, 0.14),
    },
    gapCallout: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 10,
      padding: 14,
      borderRadius: 12,
      backgroundColor: theme.isDark ? withAlpha(theme.warning, 0.14) : withAlpha(theme.warning, 0.12),
      borderWidth: 1,
      borderColor: theme.isDark ? withAlpha(theme.warning, 0.32) : withAlpha(theme.warning, 0.28),
    },
    gapCalloutText: {
      flex: 1,
      fontSize: 13,
      lineHeight: 19,
      color: theme.text,
    },
  });
}
