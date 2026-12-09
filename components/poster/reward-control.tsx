/**
 * "Reward $80 · Change" on the poster's open job, and the sheet behind it
 * (GitHub #1078). Raise or lower with −/+ (steps of $5) or type an amount;
 * the sheet shows the new reward, what the helper takes home, and that
 * nothing is charged now, and its one button says the exact amount.
 *
 * What may change comes from rpc_bounty_reward_status each time the sheet
 * opens; the change goes through rpc_set_bounty_reward, which re-checks
 * everything (owner, open, nobody chosen, no money taken, no lowering under a
 * pending offer, minimum) and refuses if the reward moved since the sheet
 * opened. Rules and words: lib/utils/reward-change.ts.
 */
import { MaterialIcons } from '@expo/vector-icons';
import * as React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { bountyRewardService } from '../../lib/services/bounty-reward-service';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { PosterPalette } from '../../lib/themes/poster-palette';
import { formatJobAmount } from '../../lib/my-jobs/format';
import {
  checkNewReward,
  describeRewardChange,
  describeRewardError,
  describeRewardHint,
  describeRewardLock,
  parseRewardInput,
  stepReward,
  type RewardStatus,
} from '../../lib/utils/reward-change';
import { PosterSheet } from './overlays';
import { PosterButton } from './poster-button';

type Load = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; status: RewardStatus };

const asText = (n: number) => (Math.round(n * 100) % 100 === 0 ? String(Math.round(n)) : n.toFixed(2));

export function RewardRow({
  bountyId,
  amount,
  onChanged,
  testID = 'reward-row',
}: {
  bountyId: string;
  amount: number;
  /** After a saved change: reload the job and say so. */
  onChanged: (newAmount: number) => void;
  testID?: string;
}) {
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  const s = useMemo(() => makeStyles(p), [p]);
  const [open, setOpen] = useState(false);

  return (
    <View style={s.row} testID={testID}>
      <View style={s.rowText}>
        <Text style={s.rowLabel}>REWARD</Text>
        <Text style={s.rowAmount} accessibilityLabel={`Reward ${formatJobAmount(amount)}`}>
          {formatJobAmount(amount)}
        </Text>
      </View>
      <PosterButton
        kind="secondary"
        icon="tune"
        label="Change"
        accessibilityLabel={`Change the reward, now ${formatJobAmount(amount)}`}
        onPress={() => setOpen(true)}
        testID={`${testID}-change`}
      />
      {open ? (
        <RewardSheet
          bountyId={bountyId}
          amount={amount}
          onClose={() => setOpen(false)}
          onSaved={(next) => {
            setOpen(false);
            onChanged(next);
          }}
        />
      ) : null}
    </View>
  );
}

export function RewardSheet({
  bountyId,
  amount,
  onClose,
  onSaved,
}: {
  bountyId: string;
  amount: number;
  onClose: () => void;
  onSaved: (newAmount: number) => void;
}) {
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  const s = useMemo(() => makeStyles(p), [p]);
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [text, setText] = useState(asText(amount));
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const fetchStatus = useCallback(async () => {
    setLoad({ kind: 'loading' });
    try {
      const status = await bountyRewardService.getStatus(bountyId);
      setLoad({ kind: 'ready', status });
      setText(asText(status.amount));
    } catch {
      setLoad({ kind: 'failed' });
    }
  }, [bountyId]);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  const status = load.kind === 'ready' ? load.status : null;
  const current = status?.amount ?? amount;
  const next = parseRewardInput(text);
  const problem = status && !status.lockedReason ? checkNewReward(next, current, status) : null;
  const changed = next !== null && Math.round(next * 100) !== Math.round(current * 100);
  const canSave = !!status && !status.lockedReason && !problem && changed && !saving;

  const step = (direction: 1 | -1) => {
    if (!status) return;
    const base = next ?? current;
    // Lowering stops at the current reward while someone has offered.
    const min = status.canLower ? status.minimumAmount : current;
    setServerError(null);
    setText(asText(stepReward(base, direction, { min, max: status.maximumAmount })));
  };

  const save = async () => {
    if (!canSave || next === null || !status) return;
    setSaving(true);
    setServerError(null);
    try {
      const res = await bountyRewardService.setReward(bountyId, next, current);
      onSaved(res.amount);
    } catch (err) {
      setServerError(describeRewardError(err, status.minimumAmount));
      // The reward or the offers may have moved: show what's true now.
      void bountyRewardService
        .getStatus(bountyId)
        .then((fresh) => setLoad({ kind: 'ready', status: fresh }))
        .catch(() => {});
    } finally {
      setSaving(false);
    }
  };

  const lock = status?.lockedReason ? describeRewardLock(status.lockedReason) : null;
  const preview = canSave && next !== null ? describeRewardChange(current, next, status!.pendingOffers) : null;
  const atMin = !!status && (next ?? current) <= (status.canLower ? status.minimumAmount : current);
  const atMax = !!status && (next ?? current) >= status.maximumAmount;

  return (
    <PosterSheet visible title={lock ? lock.title : 'Change the reward'} onClose={onClose} testID="reward-sheet">
      {load.kind === 'loading' ? (
        <View style={s.center} accessibilityLiveRegion="polite">
          <ActivityIndicator color={p.gt} />
          <Text style={s.muted}>Checking what can change…</Text>
        </View>
      ) : null}

      {load.kind === 'failed' ? (
        <View style={s.wrap}>
          <Text style={s.body}>We couldn’t check the reward. Check your connection and try again.</Text>
          <PosterButton kind="secondary" icon="refresh" label="Try again" onPress={() => void fetchStatus()} testID="reward-retry" />
        </View>
      ) : null}

      {lock ? (
        <View style={s.wrap}>
          <Text style={s.body} testID="reward-locked">{lock.text}</Text>
          <PosterButton kind="secondary" label="OK" onPress={onClose} testID="reward-locked-ok" />
        </View>
      ) : null}

      {status && !lock ? (
        <View style={s.wrap}>
          <View style={s.stepper}>
            <StepButton icon="remove" label="Lower the reward by $5" disabled={atMin || saving} onPress={() => step(-1)} p={p} s={s} testID="reward-minus" />
            <View style={[s.inputWrap, !!problem && s.inputWrapError]}>
              <Text style={s.dollar}>$</Text>
              <TextInput
                value={text}
                onChangeText={(t) => {
                  setText(t);
                  setServerError(null);
                }}
                keyboardType="decimal-pad"
                inputMode="decimal"
                style={s.input}
                editable={!saving}
                selectTextOnFocus
                accessibilityLabel="New reward in dollars"
                accessibilityHint={describeRewardHint(status)}
                maxLength={9}
                testID="reward-input"
              />
            </View>
            <StepButton icon="add" label="Raise the reward by $5" disabled={atMax || saving} onPress={() => step(1)} p={p} s={s} testID="reward-plus" />
          </View>

          <Text style={s.was} testID="reward-was">
            {changed && next !== null
              ? `Was ${formatJobAmount(current)} · now ${formatJobAmount(next)}`
              : `Now ${formatJobAmount(current)}`}
          </Text>

          {problem && changed ? (
            <Text style={s.error} accessibilityRole="alert" accessibilityLiveRegion="assertive" testID="reward-problem">
              {problem}
            </Text>
          ) : preview ? null : (
            // The preview says the same once an amount is chosen; one place, so the sheet stays short.
            <Text style={s.muted} testID="reward-hint">{describeRewardHint(status)}</Text>
          )}

          {preview ? (
            <View style={s.preview} testID="reward-preview">
              {preview.lines.map((line) => (
                <View key={line} style={s.previewRow}>
                  <MaterialIcons name="check" size={18} color={p.gt} />
                  <Text style={s.previewText}>{line}</Text>
                </View>
              ))}
            </View>
          ) : null}

          {serverError ? (
            <Text style={s.error} accessibilityRole="alert" accessibilityLiveRegion="assertive" testID="reward-error">
              {serverError}
            </Text>
          ) : null}

          <PosterButton
            label={canSave && next !== null ? `Change reward to ${formatJobAmount(next)}` : 'Change reward'}
            disabled={!canSave}
            loading={saving}
            loadingLabel="Changing the reward"
            onPress={() => void save()}
            testID="reward-save"
          />
        </View>
      ) : null}
    </PosterSheet>
  );
}

function StepButton({
  icon,
  label,
  disabled,
  onPress,
  p,
  s,
  testID,
}: {
  icon: 'add' | 'remove';
  label: string;
  disabled: boolean;
  onPress: () => void;
  p: PosterPalette;
  s: ReturnType<typeof makeStyles>;
  testID: string;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      style={({ pressed }) => [s.stepBtn, { opacity: disabled ? 0.35 : pressed ? 0.7 : 1 }]}
      testID={testID}
    >
      <MaterialIcons name={icon} size={28} color={p.ink} />
    </Pressable>
  );
}

function makeStyles(p: PosterPalette) {
  return StyleSheet.create({
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingVertical: 12,
      borderTopWidth: 1,
      borderBottomWidth: 1,
      borderColor: p.line,
    },
    rowText: { flex: 1, gap: 2 },
    rowLabel: { color: p.gt, fontSize: 13, fontWeight: '800', letterSpacing: 1 },
    rowAmount: { color: p.ink, fontSize: 28, fontWeight: '800', letterSpacing: -0.4 },
    wrap: { gap: 12 },
    center: { alignItems: 'center', gap: 10, paddingVertical: 24 },
    body: { color: p.ink, fontSize: 17, lineHeight: 25 },
    muted: { color: p.ink2, fontSize: 15, lineHeight: 22 },
    error: { color: p.et, fontSize: 15, lineHeight: 22, fontWeight: '600' },
    stepper: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    stepBtn: {
      width: 56,
      height: 56,
      borderRadius: 28,
      borderWidth: 1.5,
      borderColor: p.outline,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: p.card,
    },
    inputWrap: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 64,
      borderRadius: 16,
      borderWidth: 1.5,
      borderColor: p.outline,
      paddingHorizontal: 12,
      backgroundColor: p.card,
    },
    inputWrapError: { borderColor: p.e },
    dollar: { color: p.ink2, fontSize: 28, fontWeight: '700', marginRight: 2 },
    // No web focus outline: the box around it is the field.
    input: { flex: 1, color: p.ink, fontSize: 32, fontWeight: '800', minWidth: 60, textAlign: 'center', paddingVertical: 8, outlineStyle: 'none' } as never,
    was: { color: p.ink, fontSize: 17, fontWeight: '700', textAlign: 'center' },
    preview: { gap: 8, padding: 12, borderRadius: 14, backgroundColor: p.gtint },
    previewRow: { flexDirection: 'row', gap: 8, alignItems: 'flex-start' },
    previewText: { flex: 1, color: p.ink, fontSize: 15, lineHeight: 22 },
  });
}
