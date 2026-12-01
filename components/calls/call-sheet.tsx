/**
 * The call sheet: everything between tapping Call and the call ending.
 *
 * Opening it asks the server to start a call (the server decides; the app
 * never assumes). Then, one at a time:
 *   refused   why not, plus the one thing that helps (add your phone, turn
 *             calls on, send a message, try again);
 *   add_phone the number + code steps, then it tries again by itself;
 *   starting  waiting for the server;
 *   session   the phone's dialer is open on the Bounty number, and the sheet
 *             shows call_sessions as the server updates it: calling Bounty,
 *             ringing, on the phone (with a timer from the moment they
 *             pressed 1), then how it ended.
 * "Connected" is only ever shown when the server says the other person
 * pressed 1.
 */
import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, StyleSheet, Text, View } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { PosterPalette } from '../../lib/themes/poster-palette';
import {
  describeCallRefusal,
  describeCallStatus,
  formatCallClock,
  formatUsPhone,
  isLiveCallStatus,
  type CallTone,
} from '../../lib/calls/call-copy';
import { callService, type CallEntryPoint } from '../../lib/services/call-service';
import { useCallSession } from '../../hooks/useCallSession';
import { PosterSheet } from '../poster/overlays';
import { PosterButton } from '../poster/poster-button';
import { AddPhoneForm } from './add-phone-form';

type Phase =
  | { kind: 'starting' }
  | { kind: 'refused'; reason: string }
  | { kind: 'add_phone' }
  | { kind: 'session'; sessionId: string; dialNumber: string; dialOpened: boolean };

export interface CallSheetProps {
  visible: boolean;
  onClose: () => void;
  bountyId: string;
  otherUserId: string;
  /** First name, as the rest of the job pages say it. */
  otherName: string;
  entryPoint: CallEntryPoint;
  /** Closes the sheet and opens the chat with them. */
  onMessage?: () => void;
  /** Closes the sheet and opens the report form about them. */
  onReport?: () => void;
  /** Called when a call ends or availability may have changed. */
  onSettled?: () => void;
}

export function CallSheet(props: CallSheetProps) {
  const { visible, onClose, bountyId, otherUserId, otherName, entryPoint, onMessage, onReport, onSettled } = props;
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  const s = useMemo(() => makeStyles(p), [p]);
  const [phase, setPhase] = useState<Phase>({ kind: 'starting' });
  const [busy, setBusy] = useState(false);
  const starting = useRef(false);

  const start = useCallback(async () => {
    if (starting.current) return;
    starting.current = true;
    setPhase({ kind: 'starting' });
    try {
      const res = await callService.startCall({ bountyId, recipientId: otherUserId, entryPoint });
      if (!res.ok) {
        setPhase({ kind: 'refused', reason: res.reason });
        return;
      }
      const dialOpened = await callService.dial(res.dialNumber);
      setPhase({ kind: 'session', sessionId: res.sessionId, dialNumber: res.dialNumber, dialOpened });
    } finally {
      starting.current = false;
    }
  }, [bountyId, otherUserId, entryPoint]);

  const sessionId = phase.kind === 'session' ? phase.sessionId : null;
  // Kept while the screen is open, so a hidden sheet still follows the call.
  const { session } = useCallSession(sessionId);
  const status = session?.status ?? (sessionId ? 'dialing' : null);
  const live = isLiveCallStatus(status);
  const liveRef = useRef(false);
  liveRef.current = live;

  // A fresh attempt each time the sheet opens, unless a call is still going:
  // then reopening shows that call (Hide, then Call again).
  useEffect(() => {
    if (visible && !liveRef.current) void start();
  }, [visible, start]);

  // Running timer from the server's answered_at, only while connected.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (status !== 'connected') return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [status]);

  // Say each change of state out loud for screen-reader users.
  const statusCopy = status ? describeCallStatus(status, otherName, {
    endedReason: session?.ended_reason, durationSeconds: session?.duration_seconds,
  }) : null;
  useEffect(() => {
    if (visible && statusCopy?.title) AccessibilityInfo.announceForAccessibility?.(statusCopy.title);
  }, [visible, statusCopy?.title]);

  // Let the screen re-check availability once the call is over.
  const settledFor = useRef<string | null>(null);
  useEffect(() => {
    if (sessionId && status && !live && settledFor.current !== sessionId) {
      settledFor.current = sessionId;
      onSettled?.();
    }
  }, [sessionId, status, live, onSettled]);

  const cancel = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    await callService.cancelCall(sessionId);
    setBusy(false);
  };

  const turnCallsOn = async () => {
    setBusy(true);
    try {
      await callService.setCallsEnabled(true);
    } catch {
      /* the retry below reports what's still wrong */
    }
    setBusy(false);
    void start();
  };

  const title =
    phase.kind === 'add_phone'
      ? 'Add your phone number'
      : phase.kind === 'refused'
        ? describeCallRefusal(phase.reason, otherName).title
        : phase.kind === 'starting'
          ? describeCallStatus('starting', otherName).title
          : statusCopy?.title ?? describeCallStatus('dialing', otherName).title;

  return (
    <PosterSheet visible={visible} title={title} onClose={onClose} testID="call-sheet">
      {phase.kind === 'starting' ? (
        <View style={s.row} accessibilityLiveRegion="polite">
          <MaterialIcons name="phone-in-talk" size={28} color={p.gt} />
          <Text style={s.body}>{`Calling ${otherName} through Bounty. Your number stays private.`}</Text>
        </View>
      ) : null}

      {phase.kind === 'refused' ? (
        <RefusedView
          reason={phase.reason}
          otherName={otherName}
          busy={busy}
          styles={s}
          palette={p}
          onAddPhone={() => setPhase({ kind: 'add_phone' })}
          onTurnOn={() => void turnCallsOn()}
          onMessage={onMessage}
          onRetry={() => void start()}
          onClose={onClose}
        />
      ) : null}

      {phase.kind === 'add_phone' ? (
        <AddPhoneForm otherName={otherName} onVerified={() => void start()} onCancel={onClose} />
      ) : null}

      {phase.kind === 'session' && statusCopy ? (
        <View style={s.wrap}>
          <StatusLine tone={statusCopy.tone} palette={p} styles={s} status={status!} />
          {status === 'connected' && session?.answered_at ? (
            <Text style={s.clock} accessibilityLabel="Call length" testID="call-clock">
              {formatCallClock((now - new Date(session.answered_at).getTime()) / 1000)}
            </Text>
          ) : null}
          {statusCopy.text ? (
            <Text style={s.body} accessibilityLiveRegion="polite" testID="call-status-text">
              {statusCopy.text}
            </Text>
          ) : null}

          {status === 'dialing' && !phase.dialOpened ? (
            <Text style={s.muted} testID="call-dial-fallback">
              {`This device can't open the phone app. From your phone, call ${formatUsPhone(phase.dialNumber)} in the next 2 minutes.`}
            </Text>
          ) : null}

          <View style={s.actions}>
            {status === 'dialing' && phase.dialOpened ? (
              <PosterButton
                kind="secondary"
                icon="phone"
                label="Open the phone again"
                onPress={() => void callService.dial(phase.dialNumber)}
                testID="call-redial"
              />
            ) : null}
            {status === 'dialing' || status === 'ringing' ? (
              <PosterButton kind="danger" icon="call-end" label="Cancel call" onPress={() => void cancel()} loading={busy} testID="call-cancel" />
            ) : null}
            {!live && status !== 'completed' && status !== 'canceled' ? (
              <PosterButton kind="secondary" icon="phone" label="Call again" onPress={() => void start()} testID="call-again" />
            ) : null}
            {!live && onMessage ? (
              <PosterButton kind={status === 'completed' ? 'secondary' : 'primary'} icon="chat" label="Send a message" onPress={onMessage} testID="call-message" />
            ) : null}
            <PosterButton kind="text" label={live ? 'Hide' : 'Close'} onPress={onClose} testID="call-close" />
            {!live && onReport ? (
              <PosterButton kind="text" icon="flag" label="Report a problem with this call" onPress={onReport} testID="call-report" />
            ) : null}
          </View>
        </View>
      ) : null}
    </PosterSheet>
  );
}

function StatusLine({ status, tone, palette: p, styles: s }: { status: string; tone: CallTone; palette: PosterPalette; styles: Styles }) {
  const icon =
    status === 'connected' ? 'phone-in-talk' : status === 'missed' || status === 'declined' ? 'phone-missed' : status === 'failed' ? 'error-outline' : 'phone';
  const color = tone === 'good' ? p.gt : tone === 'warn' ? p.wt : tone === 'error' ? p.et : p.ink2;
  return (
    <View style={s.row}>
      <MaterialIcons name={icon as any} size={28} color={color} />
      {status === 'dialing' || status === 'ringing' ? <Text style={s.muted}>{status === 'dialing' ? 'Step 1 of 2' : 'Step 2 of 2'}</Text> : null}
    </View>
  );
}

function RefusedView({
  reason,
  otherName,
  busy,
  styles: s,
  palette: p,
  onAddPhone,
  onTurnOn,
  onMessage,
  onRetry,
  onClose,
}: {
  reason: string;
  otherName: string;
  busy: boolean;
  styles: Styles;
  palette: PosterPalette;
  onAddPhone: () => void;
  onTurnOn: () => void;
  onMessage?: () => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const copy = describeCallRefusal(reason, otherName);
  return (
    <View style={s.wrap} testID="call-refused">
      <View style={s.row}>
        <MaterialIcons name={copy.action === 'add_phone' ? 'lock-outline' : 'info-outline'} size={28} color={p.ink2} />
        <Text style={s.body} testID="call-refused-text">{copy.text}</Text>
      </View>
      <View style={s.actions}>
        {copy.action === 'add_phone' ? <PosterButton icon="phone" label="Add my phone number" onPress={onAddPhone} testID="call-add-phone" /> : null}
        {copy.action === 'turn_on_calls' ? <PosterButton icon="phone" label="Turn calls on" onPress={onTurnOn} loading={busy} testID="call-turn-on" /> : null}
        {copy.action === 'retry' ? <PosterButton icon="refresh" label="Try again" onPress={onRetry} testID="call-retry" /> : null}
        {copy.action === 'message' && onMessage ? <PosterButton icon="chat" label="Send a message" onPress={onMessage} testID="call-message" /> : null}
        <PosterButton kind="text" label="Close" onPress={onClose} testID="call-close" />
      </View>
    </View>
  );
}

type Styles = ReturnType<typeof makeStyles>;

function makeStyles(p: PosterPalette) {
  return StyleSheet.create({
    wrap: { gap: 12 },
    row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    body: { flex: 1, color: p.ink, fontSize: 17, lineHeight: 24 },
    muted: { color: p.ink2, fontSize: 15, lineHeight: 22 },
    clock: { color: p.ink, fontSize: 34, fontWeight: '800', fontVariant: ['tabular-nums'] },
    actions: { gap: 8, marginTop: 4 },
  });
}
