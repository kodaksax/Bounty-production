/**
 * The frame every Focus-first workspace shares: a scrolling body and one
 * next step pinned under the thumb.
 *
 *   WorkspaceLayout  safe area, page colour, pull-to-refresh, pinned footer
 *   PinnedFooter     the footer on its own (page colour, hairline on top)
 *   StageFooter      a stage view model's primary + up to two secondary
 *                    actions, bound to the screen's handlers
 *   StageInlineActions  the secondary actions in the page body, at large text
 *
 * Large text (useLargeText): the pinned footer keeps only the primary action
 * and the others sit in the body under "What's happening". At 200% both in
 * the footer took half the screen and clipped the header (Whole-Job Test
 * rerun 2026-11-29, poster's hired and silent stages).
 */
import * as React from 'react';
import { useMemo } from 'react';
import { RefreshControl, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLargeText } from '../../hooks/useLargeText';
import type { IconName } from '../../lib/my-jobs/types';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { PosterPalette } from '../../lib/themes/poster-palette';
import type { StageAction } from '../../lib/utils/stage-copy-types';
import { PosterButton } from './poster-button';
import { KeyboardAwareScrollView, KeyboardAvoidingScreen } from '../ui/keyboard-avoiding';

export function PinnedFooter({ children, testID = 'pinned-footer' }: { children: React.ReactNode; testID?: string }) {
  const { theme } = useAppThemeContext();
  const insets = useSafeAreaInsets();
  // The footer meets the bottom edge, so its page colour runs under the home
  // indicator and its buttons sit just above it.
  const paddingBottom = insets.bottom + (insets.bottom > 0 ? 4 : 12);
  const s = useMemo(() => makeStyles(theme.poster), [theme.poster]);
  return (
    <View style={[s.footer, { paddingBottom }]} testID={testID}>
      {children}
    </View>
  );
}

interface StageActionsProps<K extends string> {
  onAction: (key: K) => void;
  busyKey?: K | null;
  disabledKeys?: readonly K[];
}

/** "—— or ——" between two buttons that are alternatives. */
export function OrDivider({ testID = 'stage-or-divider' }: { testID?: string }) {
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  return (
    <View style={orStyles.row} testID={testID}>
      <View style={[orStyles.line, { backgroundColor: p.line }]} />
      <Text style={[orStyles.word, { color: p.ink2 }]}>or</Text>
      <View style={[orStyles.line, { backgroundColor: p.line }]} />
    </View>
  );
}

const orStyles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  line: { flex: 1, height: StyleSheet.hairlineWidth },
  word: { fontSize: 15, fontWeight: '600' },
});

function renderStageAction<K extends string>(action: StageAction<K>, actions: StageActionsProps<K>) {
  if (!action.orBefore) return renderStageButton(action, actions);
  return (
    <React.Fragment key={action.key}>
      <OrDivider />
      {renderStageButton(action, actions)}
    </React.Fragment>
  );
}

function renderStageButton<K extends string>(action: StageAction<K>, { onAction, busyKey, disabledKeys }: StageActionsProps<K>) {
  return (
    <PosterButton
      key={action.key}
      kind={action.kind}
      label={action.label}
      icon={action.icon as IconName | undefined}
      loading={busyKey === action.key}
      disabled={!!disabledKeys?.includes(action.key) || (!!busyKey && busyKey !== action.key)}
      onPress={() => onAction(action.key)}
      testID={`stage-action-${action.key}`}
    />
  );
}

export function StageFooter<K extends string>({
  primary,
  secondary,
  inlineSecondaryAtLargeText = false,
  ...actions
}: StageActionsProps<K> & {
  primary: StageAction<K> | null;
  secondary: StageAction<K>[];
  /** The screen renders StageInlineActions in its body; at large text the footer pins only the primary. */
  inlineSecondaryAtLargeText?: boolean;
}) {
  const large = useLargeText();
  const insets = useSafeAreaInsets();
  const pinned = large && inlineSecondaryAtLargeText ? [] : secondary.slice(0, 2);
  // Nothing to pin: still keep the page's last line clear of the home
  // indicator (WorkspaceLayout leaves the bottom edge to its footer).
  if (!primary && pinned.length === 0) return insets.bottom > 0 ? <View style={{ height: insets.bottom }} /> : null;
  return (
    <PinnedFooter>
      {primary ? renderStageAction(primary, actions) : null}
      {pinned.map((a) => renderStageAction(a, actions))}
    </PinnedFooter>
  );
}

/** The secondary actions in the page body, at large text only (see StageFooter). */
export function StageInlineActions<K extends string>({
  secondary,
  ...actions
}: StageActionsProps<K> & { secondary: StageAction<K>[] }) {
  const large = useLargeText();
  if (!large || secondary.length === 0) return null;
  return (
    <View style={inline.actions} testID="stage-inline-actions">
      {secondary.slice(0, 2).map((a) => renderStageAction(a, actions))}
    </View>
  );
}

const inline = StyleSheet.create({ actions: { gap: 10 } });

export function WorkspaceLayout({
  children,
  footer,
  refreshing,
  onRefresh,
  background = 'page',
  testID,
  topBar,
}: {
  children: React.ReactNode;
  footer?: React.ReactNode;
  /**
   * Pinned above the scroll view, so it never scrolls away: the job screens'
   * back + Help row (WorkspaceTopBar).
   */
  topBar?: React.ReactNode;
  refreshing?: boolean;
  onRefresh?: () => void;
  /** 'card' for full-screen steps drawn on a card (E, H.8). */
  background?: 'page' | 'card';
  testID?: string;
}) {
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  const s = useMemo(() => makeStyles(p), [p]);
  const bg = background === 'card' ? p.card : p.bg;
  return (
    <KeyboardAvoidingScreen style={s.root}>
      {/* Top edge: the page colour runs under the status bar. Bottom edge: a
          pinned footer pads itself (PinnedFooter); without one the page does. */}
      <SafeAreaView
        style={[s.root, { backgroundColor: bg }]}
        edges={footer ? ['top'] : ['top', 'bottom']}
        testID={testID}
      >
        {topBar ? (
          <View style={[s.topBar, { backgroundColor: bg }]} testID="workspace-pinned-top">
            {topBar}
          </View>
        ) : null}
        <KeyboardAwareScrollView
          style={s.scroll}
          contentContainerStyle={s.content}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          refreshControl={
            onRefresh ? (
              <RefreshControl refreshing={!!refreshing} onRefresh={onRefresh} tintColor={p.ink} colors={[p.g]} />
            ) : undefined
          }
        >
          {children}
        </KeyboardAwareScrollView>
        {footer}
      </SafeAreaView>
    </KeyboardAvoidingScreen>
  );
}

function makeStyles(p: PosterPalette) {
  return StyleSheet.create({
    root: { flex: 1 },
    scroll: { flex: 1 },
    content: { paddingTop: 4, paddingHorizontal: 20, paddingBottom: 24, gap: 16 },
    topBar: { paddingHorizontal: 20, paddingBottom: 4, zIndex: 1 },
    footer: {
      backgroundColor: p.bg,
      borderTopWidth: 1,
      borderTopColor: p.line,
      paddingTop: 12,
      paddingHorizontal: 20,
      gap: 10,
    },
  });
}
