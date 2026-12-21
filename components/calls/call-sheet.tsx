/**
 * The call sheet: what happens after tapping Call.
 *
 * Opening it asks the server for the other person's number (the server
 * decides; the app never assumes). Then, one at a time:
 *   starting  waiting for the server;
 *   refused   why not, plus the one thing that helps (verify your phone,
 *             turn calls on, send a message, try again);
 *   add_phone the number + code steps, then it tries again by itself;
 *   dialed    the phone's dialer is open on their number. Bounty can't see
 *             the call, so the sheet only offers to dial again or message.
 *             On a device that can't place calls, the number is shown so it
 *             can be dialed from a phone.
 */
import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, StyleSheet, Text, View } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { PosterPalette } from '../../lib/themes/poster-palette';
import { describeCallRefusal, formatUsPhone } from '../../lib/calls/call-copy';
import { callService, type CallEntryPoint } from '../../lib/services/call-service';
import { trackCallDialer, trackCallSheetAction, trackCallsSetting, type CallJobContext, type CallSheetAction } from '../../lib/calls/call-analytics';
import { PosterSheet } from '../poster/overlays';
import { PosterButton } from '../poster/poster-button';
import { AddPhoneForm } from './add-phone-form';

type Phase =
  | { kind: 'starting' }
  | { kind: 'refused'; reason: string }
  | { kind: 'add_phone' }
  | { kind: 'dialed'; phone: string; dialOpened: boolean };

export interface CallSheetProps {
  visible: boolean;
  onClose: () => void;
  bountyId: string;
  otherUserId: string;
  /** First name, as the rest of the job pages say it. */
  otherName: string;
  /** The job the call is about, shown at the top of the sheet (#1078). */
  jobTitle?: string | null;
  entryPoint: CallEntryPoint;
  /** Where the job is, for usage analytics only. */
  job?: CallJobContext;
  /** Closes the sheet and opens the chat with them. */
  onMessage?: () => void;
  /** Closes the sheet and opens the report form about them. */
  onReport?: () => void;
  /** Called when availability may have changed (calls turned on, phone verified). */
  onSettled?: () => void;
}

export function CallSheet(props: CallSheetProps) {
  const { visible, onClose, bountyId, otherUserId, otherName, jobTitle, entryPoint, onMessage, onReport, onSettled } = props;
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  const s = useMemo(() => makeStyles(p), [p]);
  const [phase, setPhase] = useState<Phase>({ kind: 'starting' });
  const [busy, setBusy] = useState(false);
  const starting = useRef(false);
  // Through a ref: a job update while the sheet is open must not start another call.
  const jobRef = useRef<CallJobContext>({ bountyId, callerRole: null, jobStatus: null, hiredAt: null });
  jobRef.current = props.job ?? { bountyId, callerRole: null, jobStatus: null, hiredAt: null };

  const start = useCallback(
    async (from: CallEntryPoint) => {
      if (starting.current) return;
      starting.current = true;
      setPhase({ kind: 'starting' });
      try {
        const res = await callService.revealNumber({ bountyId, otherUserId, entryPoint: from });
        if (!res.ok) {
          setPhase({ kind: 'refused', reason: res.reason });
          return;
        }
        const dialOpened = await callService.dial(res.phone);
        trackCallDialer(jobRef.current, from, dialOpened);
        setPhase({ kind: 'dialed', phone: res.phone, dialOpened });
      } finally {
        starting.current = false;
      }
    },
    [bountyId, otherUserId]
  );

  // A fresh attempt each time the sheet opens.
  useEffect(() => {
    if (visible) void start(entryPoint);
  }, [visible, start, entryPoint]);

  // Records the tap, then does it.
  const act = (action: CallSheetAction, run: () => void) => () => {
    trackCallSheetAction(jobRef.current, action, phase.kind === 'refused' ? phase.reason : null);
    run();
  };
  const message = onMessage ? act('message', onMessage) : undefined;

  const turnCallsOn = async () => {
    setBusy(true);
    try {
      await callService.setCallsEnabled(true);
      trackCallsSetting(true, 'call_sheet');
    } catch {
      /* the retry below reports what's still wrong */
    }
    setBusy(false);
    onSettled?.();
    void start('call_sheet');
  };

  const title =
    phase.kind === 'add_phone'
      ? 'Verify your phone number'
      : phase.kind === 'refused'
        ? describeCallRefusal(phase.reason, otherName).title
        : phase.kind === 'starting'
          ? 'Getting your call ready'
          : phase.dialOpened
            ? `Calling ${otherName}`
            : `Call ${otherName} from a phone`;

  useEffect(() => {
    if (visible) AccessibilityInfo.announceForAccessibility?.(title);
  }, [visible, title]);

  return (
    <PosterSheet visible={visible} title={title} onClose={onClose} testID="call-sheet">
      {jobTitle ? (
        // Who and what: the title says the person, this says the job.
        <View style={s.context} testID="call-job">
          <MaterialIcons name="work-outline" size={20} color={p.ink2} />
          <Text style={s.contextText} numberOfLines={2}>{`About the job: ${jobTitle}`}</Text>
        </View>
      ) : null}
      {phase.kind === 'starting' ? (
        <View style={s.row} accessibilityLiveRegion="polite">
          <MaterialIcons name="phone" size={28} color={p.ink2} />
          <Text style={s.body}>{`Opening your phone to call ${otherName}.`}</Text>
        </View>
      ) : null}

      {phase.kind === 'refused' ? (
        <RefusedView
          reason={phase.reason}
          otherName={otherName}
          busy={busy}
          styles={s}
          palette={p}
          onAddPhone={act('verify_phone', () => setPhase({ kind: 'add_phone' }))}
          onTurnOn={act('turn_on_calls', () => void turnCallsOn())}
          onMessage={message}
          onRetry={act('retry', () => void start('call_sheet'))}
          onClose={onClose}
        />
      ) : null}

      {phase.kind === 'add_phone' ? (
        <AddPhoneForm
          source="call_sheet"
          otherName={otherName}
          onVerified={() => {
            onSettled?.();
            void start('call_sheet');
          }}
          onCancel={onClose}
        />
      ) : null}

      {phase.kind === 'dialed' ? (
        <View style={s.wrap}>
          <View style={s.row}>
            <MaterialIcons name="phone-forwarded" size={28} color={p.ink2} />
            <Text style={s.body} testID="call-dialed-text">
              {phase.dialOpened
                ? `Your phone app is calling ${otherName}. ${otherName} will see your number.`
                : `This device can't make phone calls. From your phone, call ${otherName} at ${formatUsPhone(phase.phone)}.`}
            </Text>
          </View>
          <View style={s.actions}>
            {phase.dialOpened ? (
              <PosterButton
                kind="secondary"
                icon="phone"
                label="Open the phone again"
                onPress={act('redial', () => void callService.dial(phase.phone))}
                testID="call-redial"
              />
            ) : null}
            {message ? <PosterButton kind="secondary" icon="chat" label="Send a message" onPress={message} testID="call-message" /> : null}
            <PosterButton kind="text" label="Close" onPress={onClose} testID="call-close" />
            {onReport ? (
              <PosterButton kind="text" icon="flag" label="Report a problem with this call" onPress={act('report', onReport)} testID="call-report" />
            ) : null}
          </View>
        </View>
      ) : null}
    </PosterSheet>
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
        <MaterialIcons name={copy.action === 'add_phone' ? 'phone-iphone' : 'info-outline'} size={28} color={p.ink2} />
        <Text style={s.body} testID="call-refused-text">{copy.text}</Text>
      </View>
      <View style={s.actions}>
        {copy.action === 'add_phone' ? <PosterButton icon="phone" label="Verify my phone number" onPress={onAddPhone} testID="call-add-phone" /> : null}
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
    actions: { gap: 8, marginTop: 4 },
    context: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    contextText: { flex: 1, color: p.ink2, fontSize: 15, lineHeight: 21 },
  });
}
