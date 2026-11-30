/**
 * The helper side of the Wallet, three lines: "On the way to you" (money
 * Bounty holds for jobs they were hired for, after Bounty's fee), "Ready to
 * take out" (the balance they can send to their bank) and "How it reaches
 * your bank". Words come from
 * lib/wallet/helper-wallet.ts; this file only lays them out.
 */
import { MaterialIcons } from '@expo/vector-icons';
import * as React from 'react';
import { useMemo } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import { FOCUS, type PosterPalette } from '../../lib/themes/poster-palette';
import { ON_THE_WAY_EMPTY, READY_TO_MOVE, TO_YOUR_BANK, type OnTheWay } from '../../lib/wallet/helper-wallet';
import { PosterButton } from '../poster/poster-button';

function useStyles() {
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  const s = useMemo(() => makeStyles(p), [p]);
  return { p, s };
}

/** "On the way to you $0.00 · Nothing yet…": the line stays, so it's learnt before it's needed. */
export function OnTheWayEmptyCard() {
  const { s } = useStyles();
  return (
    <View style={s.card} testID="wallet-on-the-way-empty">
      <Text style={s.label} accessibilityRole="header">
        {ON_THE_WAY_EMPTY.label}
      </Text>
      <Text style={s.amount} testID="wallet-on-the-way-amount">
        {ON_THE_WAY_EMPTY.amount}
      </Text>
      <Text style={s.sub}>{ON_THE_WAY_EMPTY.countLine}</Text>
    </View>
  );
}

/** The third line once a bank is added: how money gets there. */
export function ToYourBankCard() {
  const { s } = useStyles();
  return (
    <View style={s.card} testID="wallet-to-your-bank">
      <Text style={s.label} accessibilityRole="header">
        {TO_YOUR_BANK.label}
      </Text>
      <Text style={s.note}>{TO_YOUR_BANK.text}</Text>
    </View>
  );
}

export function OnTheWayCard({ onTheWay, onOpenJob }: { onTheWay: OnTheWay; onOpenJob: (id: string) => void }) {
  const { p, s } = useStyles();
  return (
    <View style={s.card} testID="wallet-on-the-way">
      <Text style={s.label} accessibilityRole="header">
        {onTheWay.label}
      </Text>
      <Text style={s.amount} testID="wallet-on-the-way-amount">
        {onTheWay.amount}
      </Text>
      <Text style={s.sub}>{onTheWay.countLine}</Text>
      <View style={s.jobs}>
        {onTheWay.jobs.map((job, i) => (
          <TouchableOpacity
            key={job.id}
            style={[s.jobRow, i > 0 && s.divider]}
            onPress={() => onOpenJob(job.id)}
            accessibilityRole="button"
            accessibilityLabel={`${job.title}, ${job.net}. ${job.detail}`}
            testID={`wallet-held-job-${job.id}`}
          >
            {/* Amount under the title, not beside it: at 200% text a
                side-by-side amount squeezed the title to a few letters a line. */}
            <View style={s.jobText}>
              <Text style={s.jobTitle}>{job.title}</Text>
              <Text style={s.jobAmount}>{job.net}</Text>
              <Text style={s.jobDetail}>{job.detail}</Text>
            </View>
            <MaterialIcons name="chevron-right" size={22} color={p.ink2} />
          </TouchableOpacity>
        ))}
      </View>
      <Text style={s.note}>{onTheWay.explainer}</Text>
    </View>
  );
}

export function ReadyToMoveCard({
  amount,
  loading,
  stale,
  errorText,
  retrying,
  onRetry,
  canMove,
  onMove,
}: {
  amount: string;
  loading: boolean;
  stale: boolean;
  errorText: string | null;
  retrying: boolean;
  onRetry: () => void;
  /** False while there's no payout account: the setup card stands in. */
  canMove: boolean;
  onMove: () => void;
}) {
  const { p, s } = useStyles();
  return (
    <View style={s.card} testID="wallet-ready-to-move">
      <Text style={s.label} accessibilityRole="header">
        {READY_TO_MOVE.label}
      </Text>
      {loading ? (
        <View style={[s.skeleton, { backgroundColor: p.chip }]} />
      ) : (
        <Text style={[s.amount, stale && s.stale]} testID="wallet-ready-to-move-amount">
          {amount}
        </Text>
      )}
      {errorText ? (
        <View style={s.errorRow}>
          <Text style={s.sub}>{errorText}</Text>
          <TouchableOpacity
            onPress={onRetry}
            disabled={retrying}
            style={s.retryHit}
            accessibilityRole="button"
            accessibilityLabel="Try loading your balance again"
          >
            <Text style={s.retry}>{retrying ? 'Trying…' : 'Try again'}</Text>
          </TouchableOpacity>
        </View>
      ) : null}
      {canMove ? (
        // How long it takes is on the "How it reaches your bank" line below.
        <PosterButton label={READY_TO_MOVE.button} icon="account-balance" onPress={onMove} testID="wallet-move-to-bank" />
      ) : (
        <Text style={s.note}>{READY_TO_MOVE.afterSetup}</Text>
      )}
    </View>
  );
}

export function WalletSectionTitle({ children, action }: { children: string; action?: React.ReactNode }) {
  const { s } = useStyles();
  return (
    <View style={s.sectionTitleRow}>
      <Text style={s.sectionTitle} accessibilityRole="header">
        {children}
      </Text>
      {action}
    </View>
  );
}

function makeStyles(p: PosterPalette) {
  return StyleSheet.create({
    card: {
      backgroundColor: p.card,
      borderColor: p.line,
      borderWidth: 1,
      borderRadius: 18,
      padding: 16,
      gap: 8,
    },
    label: {
      color: p.ink2,
      fontSize: FOCUS.label,
      fontWeight: '800',
      letterSpacing: FOCUS.labelTracking,
      textTransform: 'uppercase',
    },
    amount: { color: p.ink, fontSize: 34, fontWeight: '800', fontVariant: ['tabular-nums'] },
    stale: { opacity: 0.55 },
    skeleton: { width: 140, height: 38, borderRadius: 8 },
    sub: { color: p.ink2, fontSize: FOCUS.bodySmall, flexShrink: 1 },
    note: { color: p.ink2, fontSize: FOCUS.bodySmall, lineHeight: FOCUS.bodySmall * 1.4 },
    errorRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
    retry: { color: p.gt, fontSize: FOCUS.bodySmall, fontWeight: '800' },
    retryHit: { minHeight: 48, minWidth: 48, justifyContent: 'center', paddingHorizontal: 8 },
    jobs: { marginTop: 4 },
    jobRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 12, minHeight: FOCUS.minTouch },
    divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: p.line },
    jobText: { flex: 1, minWidth: 0 },
    jobTitle: { color: p.ink, fontSize: FOCUS.body, fontWeight: '700' },
    jobDetail: { color: p.ink2, fontSize: FOCUS.bodySmall, marginTop: 2 },
    jobAmount: { color: p.ink, fontSize: FOCUS.money, fontWeight: '800', fontVariant: ['tabular-nums'], marginTop: 2 },
    sectionTitleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
    sectionTitle: { color: p.ink, fontSize: 20, fontWeight: '800', flexShrink: 1 },
  });
}
