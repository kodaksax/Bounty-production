/**
 * Home's "Your jobs": the viewer's own jobs, first thing on Home, above
 * other people's jobs. It scrolls with the feed and can't be swiped away.
 *
 * One row per job (lib/my-jobs/home-your-jobs.ts): the title on up to two
 * lines, the job page's step line, and its next step. Groups in words:
 * "Needs you", then "Waiting on someone else", then "Finished or closed in the last
 * 7 days". Tapping a row opens the job.
 *
 * Nothing is listed until the jobs AND everything their rows say (offers,
 * submissions, reports, hire times) have loaded (hooks/useMyJobsData): until
 * then it says "Loading your jobs…".
 *
 * 17px text, 48px targets, words beside every colour, no marketplace words.
 */
import { MaterialIcons } from '@expo/vector-icons';
import React, { useMemo } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { HOME_YOUR_JOBS_COPY as COPY, type HomeJobGroup, type HomeJobRow } from '../../lib/my-jobs/home-your-jobs';
import type { MyJob } from '../../lib/my-jobs/types';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { SidePill } from '../poster/side-label';

export type YourJobsState = 'loading' | 'error' | 'ready';

interface Props {
  state: YourJobsState;
  rows: readonly HomeJobRow[];
  /** The last refresh failed; the rows shown are from the load before it. */
  stale?: boolean;
  /** Label each row with its side: the account posts jobs and does them. */
  showSides?: boolean;
  /** Space below the last row, so a floating tab bar never covers it. */
  bottomInset?: number;
  onOpenJob: (job: MyJob) => void;
  onSeeAll: () => void;
  onRetry: () => void;
}

export function YourJobsSection({ state, rows, stale, showSides, bottomInset = 0, onOpenJob, onSeeAll, onRetry }: Props) {
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);

  let lastGroup: HomeJobGroup | null = null;
  return (
    <View style={[s.section, { paddingBottom: 12 + bottomInset }]} testID="your-jobs-section">
      {/* The link sits beside the heading so it is on screen whenever the
          section is: at the bottom it would hide under the floating tab bar. */}
      <View style={s.headingRow}>
        <Text style={s.heading} accessibilityRole="header">
          {COPY.heading}
        </Text>
        <TouchableOpacity
          style={s.seeAll}
          onPress={onSeeAll}
          accessibilityRole="button"
          accessibilityLabel={COPY.seeAll}
          testID="your-jobs-see-all"
        >
          <Text style={s.seeAllText}>{COPY.seeAll}</Text>
          <MaterialIcons name="chevron-right" size={24} color={theme.primaryLight} />
        </TouchableOpacity>
      </View>

      {state === 'loading' ? (
        <View
          style={s.statusBox}
          accessible
          accessibilityLabel={COPY.loading}
          accessibilityLiveRegion="polite"
          testID="your-jobs-loading"
        >
          <ActivityIndicator color={theme.textSecondary} />
          <Text style={s.statusText}>{COPY.loading}</Text>
        </View>
      ) : state === 'error' && rows.length === 0 ? (
        <View style={s.statusBox} testID="your-jobs-error">
          <Text style={s.statusText}>{COPY.loadFailed}</Text>
          <TouchableOpacity style={s.retryBtn} onPress={onRetry} accessibilityRole="button" testID="your-jobs-retry">
            <Text style={s.retryText}>{COPY.tryAgain}</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <View style={s.rows}>
          {rows.map((row) => {
            const heading = row.group !== lastGroup ? COPY.groups[row.group] : null;
            lastGroup = row.group;
            return (
              <React.Fragment key={row.key}>
                {heading ? (
                  <Text style={s.groupHeading} accessibilityRole="header" testID={`your-jobs-group-${row.group}`}>
                    {heading}
                  </Text>
                ) : null}
                <YourJobRow row={row} showSide={!!showSides} onPress={onOpenJob} s={s} theme={theme} />
              </React.Fragment>
            );
          })}
        </View>
      )}

      {state !== 'loading' && (stale || (state === 'error' && rows.length > 0)) ? (
        <Text style={s.staleText} testID="your-jobs-stale">
          {COPY.stale}
        </Text>
      ) : null}
    </View>
  );
}

function YourJobRow({
  row,
  showSide,
  onPress,
  s,
  theme,
}: {
  row: HomeJobRow;
  showSide: boolean;
  onPress: (job: MyJob) => void;
  s: ReturnType<typeof makeStyles>;
  theme: AppTheme;
}) {
  const { job } = row;
  const yourMove = row.group === 'needs_you';
  return (
    <TouchableOpacity
      style={s.row}
      onPress={() => onPress(job)}
      accessibilityRole="button"
      accessibilityLabel={[job.title, row.stepLine, row.nextLine].join('. ')}
      accessibilityHint="Opens this job"
      testID={`your-job-row-${job.bountyId}`}
    >
      <View style={s.body}>
        <Text style={s.title} numberOfLines={2} testID="your-job-row-title">
          {job.title}
        </Text>
        {showSide ? <SidePill side={job.side === 'posted' ? 'posted' : 'doing'} size="large" /> : null}
        <Text style={s.stepLine} testID="your-job-row-step">
          {row.stepLine}
        </Text>
        <View style={s.nextRow}>
          <MaterialIcons
            name={yourMove ? 'arrow-forward' : job.status.icon}
            size={20}
            color={yourMove ? theme.warningText : theme.textSecondary}
            style={s.nextIcon}
          />
          <Text style={[s.nextLine, yourMove && { color: theme.warningText }]} testID="your-job-row-next">
            {row.nextLine}
          </Text>
        </View>
      </View>
      <MaterialIcons name="chevron-right" size={26} color={theme.textSecondary} />
    </TouchableOpacity>
  );
}

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    section: { paddingHorizontal: 16, paddingTop: 8, gap: 10 },
    headingRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      columnGap: 12,
    },
    heading: { color: t.text, fontSize: 22, fontWeight: '800', lineHeight: 28 },
    seeAll: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 2 },
    seeAllText: { color: t.primaryLight, fontSize: 17, fontWeight: '700' },
    rows: { gap: 10 },
    groupHeading: { color: t.textSecondary, fontSize: 17, fontWeight: '700', marginTop: 4 },
    row: {
      minHeight: 64,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 14,
      paddingHorizontal: 16,
      backgroundColor: t.surface,
      borderRadius: 16,
      borderWidth: 1,
      ...t.insetBorder,
    },
    body: { flex: 1, minWidth: 0, gap: 6 },
    title: { color: t.text, fontSize: 18, fontWeight: '700', lineHeight: 24 },
    stepLine: { color: t.textSecondary, fontSize: 17, fontWeight: '600', lineHeight: 23 },
    nextRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
    nextIcon: { marginTop: 2 },
    nextLine: { flex: 1, minWidth: 0, color: t.text, fontSize: 17, fontWeight: '700', lineHeight: 23 },
    statusBox: {
      minHeight: 64,
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 12,
      padding: 16,
      borderRadius: 16,
      backgroundColor: t.surface,
      borderWidth: 1,
      ...t.insetBorder,
    },
    statusText: { flexShrink: 1, color: t.text, fontSize: 17, lineHeight: 24 },
    staleText: { color: t.textSecondary, fontSize: 15, lineHeight: 21 },
    retryBtn: {
      minHeight: 48,
      paddingHorizontal: 18,
      borderRadius: 14,
      borderWidth: 1,
      borderColor: t.border,
      backgroundColor: t.surfaceSecondary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    retryText: { color: t.text, fontSize: 17, fontWeight: '600' },
  });
}
