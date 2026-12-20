/**
 * "I can't do this job any more": the hired helper asks to be let off.
 *
 * Only the helper can send this. Approving it returns the poster's money in
 * full. A poster whose job nobody has taken just takes it down; once a helper
 * is on it, the poster's way out is a report, which can settle the money either
 * way. Anyone else who lands here (a stale link, an older build) is shown the
 * page that fits.
 *
 * Words: lib/utils/cancel-request-copy.ts.
 */
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useAuthContext } from 'hooks/use-auth-context';
import { useSafeBack } from 'hooks/useSafeBack';
import { useSingleFlightCallback } from 'hooks/useSingleFlight';
import { createSupportTel } from 'lib/constants/support';
import { firstName, formatJobAmount } from 'lib/my-jobs/format';
import type { IconName } from 'lib/my-jobs/types';
import { bountyAppTabPath } from 'lib/navigation/bounty-app-tab';
import { supportContactHref } from 'lib/navigation/support';
import { bountyService } from 'lib/services/bounty-service';
import { cancellationService } from 'lib/services/cancellation-service';
import type { Bounty } from 'lib/services/database.types';
import { useAppThemeContext } from 'lib/themes/AppThemeContext';
import { FOCUS, type PosterPalette } from 'lib/themes/poster-palette';
import {
  cancelReasons,
  cancelReasonToSend,
  cancelRequestCopy,
  type CancelReasonKey,
} from 'lib/utils/cancel-request-copy';
import { usableName } from 'lib/utils/placeholder-name';
import { useEffect, useMemo, useState } from 'react';
import { Alert, Linking, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  EmptyHero,
  FlowNav,
  FlowTitle,
  NoteBox,
  OtherOptions,
  PinnedFooter,
  PosterButton,
  WorkspaceLayout,
} from '../../../components/poster';
import { withReplayMask } from '../../../components/replay-mask';
import { ErrorState } from '../../../components/ui/error-state';
import { ScreenLoader } from '../../../components/ui/screen-loader';
import type { AppError } from '../../../lib/utils/app-error';
import { normalizeReadError } from '../../../lib/utils/read-error';

const MAX_NOTE = 500;

function CancellationRequestScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const { session } = useAuthContext();
  const userId = session?.user?.id;
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  const s = useMemo(() => makeStyles(p), [p]);

  const [bounty, setBounty] = useState<Bounty | null>(null);
  const [loading, setLoading] = useState(true);
  // A read that failed: shown as "couldn't load" with Try again, never as
  // "not found".
  const [loadError, setLoadError] = useState<AppError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [reasonKey, setReasonKey] = useState<CancelReasonKey | null>(null);
  const [note, setNote] = useState('');
  /** Set once the server has answered: the poster was asked, or the job ended on the spot. */
  const [sent, setSent] = useState<'asked' | 'ended' | null>(null);

  const isAcceptedHunter = !!bounty && !!userId && bounty.accepted_by === userId;
  const isPoster = !!bounty && !!userId && [bounty.poster_id, bounty.user_id].includes(userId);

  // A link can open this with nothing under it, where a bare router.back()
  // does nothing. This route sends each person to their own page for the job.
  const goBack = useSafeBack({ pathname: '/bounty/[id]', params: { id } });

  const poster = firstName(usableName(bounty?.username)) ?? 'the poster';
  const copy = cancelRequestCopy({
    poster,
    amount: formatJobAmount(bounty?.amount),
    isForHonor: !!bounty?.is_for_honor,
  });
  const reasons = cancelReasons(poster);
  const reason = reasons.find((r) => r.key === reasonKey) ?? null;
  const toSend = cancelReasonToSend(reason, note);

  useEffect(() => {
    loadBounty();
  }, [id]);

  const loadBounty = async () => {
    try {
      setLoading(true);
      setLoadError(null);
      const bountyData = await bountyService.getById(id, { throwOnError: true });
      if (bountyData) {
        setBounty(bountyData);
      }
    } catch (error) {
      console.error('Error loading bounty:', error);
      setLoadError(normalizeReadError(error, { operation: 'bounty.load', workflow: 'bounty' }));
    } finally {
      setLoading(false);
    }
  };

  // Single-flight: a double tap files one request, not two.
  const submit = useSingleFlightCallback(async () => {
    if (!reason || !toSend || !userId || !bounty) return;
    setSubmitting(true);
    try {
      // The server decides the rest: that this really is the hired helper, and
      // whether the job ends now (for honor, with no money held) or waits for
      // the poster.
      const result = await cancellationService.createCancellationRequest(id, userId, toSend, reason.key);
      if (result) {
        setSent(result.status === 'accepted' ? 'ended' : 'asked');
        return;
      }
      // No answer doesn't mean it didn't arrive. Look before saying so.
      const now = await bountyService.getById(id, { throwOnError: true });
      if (now?.status === 'cancellation_requested' || now?.status === 'cancelled') {
        setBounty(now);
        setSent(now.status === 'cancelled' ? 'ended' : 'asked');
        return;
      }
      Alert.alert(copy.failedTitle, copy.failedText);
    } catch (error) {
      console.error('Error submitting cancellation:', error);
      Alert.alert(copy.unknownTitle, copy.unknownText);
    } finally {
      setSubmitting(false);
    }
  });

  const openThread = () =>
    router.push({ pathname: '/tabs/bounty-thread/[bountyId]', params: { bountyId: id, role: 'hunter' } } as never);

  // The support chat with this job attached, instead of handing off to a mail
  // app; Back returns here. The chat falls back to the email form itself.
  const contactSupport = () =>
    router.push(supportContactHref({ entry: 'cancel', bountyId: id ?? null, bountyTitle: bounty?.title ?? null }) as never);

  const supportOptions = [
    { key: 'support', label: 'Message Bounty support', icon: 'support-agent' as IconName, onPress: contactSupport },
    { key: 'call', label: 'Call Bounty support', icon: 'phone' as IconName, onPress: () => void Linking.openURL(createSupportTel()) },
  ];

  if (loading) {
    return <ScreenLoader />;
  }

  if (!bounty && loadError) {
    return (
      <View style={s.centered}>
        <ErrorState
          error={loadError}
          title="We couldn't load this bounty"
          onRetry={() => void loadBounty()}
          secondaryActionLabel="Go back"
          onSecondaryAction={goBack}
        />
      </View>
    );
  }

  /** A page with one thing to say and one thing to do. */
  const panel = (args: {
    icon: IconName;
    title: string;
    text: string;
    primary?: { label: string; onPress: () => void; icon?: IconName };
    secondary?: { label: string; onPress: () => void };
    testID: string;
  }) => (
    <WorkspaceLayout
      testID={args.testID}
      footer={
        <PinnedFooter>
          {args.primary ? (
            <PosterButton label={args.primary.label} icon={args.primary.icon} onPress={args.primary.onPress} testID="panel-primary" />
          ) : null}
          <PosterButton
            kind={args.primary ? 'text' : 'primary'}
            label={args.secondary?.label ?? 'Go back'}
            onPress={args.secondary?.onPress ?? goBack}
            testID="panel-secondary"
          />
        </PinnedFooter>
      }
    >
      <FlowNav label="Back" onBack={goBack} />
      <EmptyHero icon={args.icon} title={args.title} body={args.text} />
      <OtherOptions label="More" items={supportOptions} />
    </WorkspaceLayout>
  );

  if (!bounty) {
    return panel({
      icon: 'search-off',
      title: "We can't find this bounty",
      text: 'It may have been taken down.',
      testID: 'cancel-not-found',
    });
  }

  if (sent === 'ended') {
    return panel({
      icon: 'check',
      title: copy.endedTitle,
      text: copy.endedText,
      primary: { label: copy.message, icon: 'chat-bubble-outline', onPress: openThread },
      secondary: {
        label: 'Back to My jobs',
        onPress: () => router.replace(bountyAppTabPath('messages', 'inProgress') as never),
      },
      testID: 'cancel-ended',
    });
  }

  if (isAcceptedHunter && (sent === 'asked' || bounty.status === 'cancellation_requested')) {
    return panel({
      icon: 'hourglass-empty',
      title: sent === 'asked' ? copy.sentTitle : copy.waitingTitle,
      text: copy.waitingText,
      primary: { label: copy.message, icon: 'chat-bubble-outline', onPress: openThread },
      secondary: { label: 'Back to the bounty', onPress: goBack },
      testID: 'cancel-waiting',
    });
  }

  // The request is the poster's to answer, not theirs to wait for.
  if (isPoster && bounty.status === 'cancellation_requested') {
    return panel({
      icon: 'event-busy',
      title: 'Your hunter asked to cancel',
      text: 'The bounty goes on until you answer.',
      primary: {
        label: 'Answer the request',
        onPress: () => router.replace({ pathname: '/bounty/[id]/cancellation-response', params: { id } } as never),
      },
      testID: 'cancel-answer',
    });
  }

  if (bounty.status === 'cancelled') {
    return panel({
      icon: 'event-busy',
      title: 'This bounty was already cancelled',
      text: 'There is nothing left to do here.',
      testID: 'cancel-already',
    });
  }

  if (bounty.status === 'completed' || bounty.status === 'archived') {
    return panel({
      icon: 'task-alt',
      title: 'This bounty is already finished',
      text: "It can't be cancelled now. If something went wrong, tell Bounty.",
      primary: { label: 'Message Bounty support', icon: 'support-agent', onPress: contactSupport },
      testID: 'cancel-finished',
    });
  }

  if (!isAcceptedHunter) {
    return panel({
      icon: 'report-problem',
      title: 'Report a problem instead',
      text: "Once a hunter is on your bounty, you can't cancel it yourself. If they've gone quiet or the work isn't right, tell us. Bounty hears from both of you and decides where the money goes.",
      primary: {
        label: 'Report a problem',
        onPress: () => router.replace({ pathname: '/bounty/[id]/dispute', params: { id: String(id) } } as never),
      },
      testID: 'cancel-not-yours',
    });
  }

  return (
    <WorkspaceLayout
      testID="cancel-request"
      footer={
        <PinnedFooter>
          <PosterButton
            label={copy.send}
            loading={submitting}
            loadingLabel={copy.sending}
            disabled={!toSend}
            onPress={() => void submit()}
            testID="cancel-send"
          />
          <PosterButton kind="text" label={copy.keep} onPress={goBack} disabled={submitting} testID="cancel-keep" />
        </PinnedFooter>
      }
    >
      <FlowNav label="Back to the bounty" onBack={goBack} />
      <FlowTitle title={copy.title} meta={bounty.title} />
      <NoteBox tone="w" icon="info-outline" text={copy.whatHappens} testID="cancel-what-happens" />

      <View style={s.group} accessibilityRole="radiogroup">
        <Text style={s.label}>{copy.why}</Text>
        {reasons.map((option) => {
          const selected = option.key === reasonKey;
          return (
            <TouchableOpacity
              key={option.key}
              onPress={() => setReasonKey(option.key)}
              disabled={submitting}
              accessibilityRole="radio"
              accessibilityLabel={option.label}
              accessibilityState={{ checked: selected }}
              style={[s.option, selected && s.optionOn]}
              testID={`cancel-reason-${option.key}`}
            >
              <View style={[s.dot, selected && s.dotOn]}>{selected ? <View style={s.dotFill} /> : null}</View>
              <Text style={s.optionText}>{option.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {reasonKey === 'safety_concern' ? (
        <View style={s.group}>
          <NoteBox tone="e" icon="health-and-safety" title={copy.safetyTitle} text={copy.safetyText} testID="cancel-safety" />
          <PosterButton kind="quiet" icon="support-agent" label={copy.safetyButton} onPress={contactSupport} testID="cancel-tell-bounty" />
        </View>
      ) : null}

      <View style={s.group}>
        <Text style={s.label}>{reasonKey === 'other' ? copy.note : `${copy.note} (optional)`}</Text>
        <TextInput
          value={note}
          onChangeText={setNote}
          placeholder={copy.noteHint}
          placeholderTextColor={p.ink2}
          multiline
          maxLength={MAX_NOTE}
          editable={!submitting}
          textAlignVertical="top"
          accessibilityLabel={copy.note}
          accessibilityHint={copy.noteHint}
          style={s.input}
          testID="cancel-note"
        />
      </View>

      <OtherOptions
        label="More"
        items={[{ key: 'message', label: copy.message, icon: 'chat-bubble-outline', onPress: openThread }, ...supportOptions]}
      />
    </WorkspaceLayout>
  );
}

function makeStyles(p: PosterPalette) {
  return StyleSheet.create({
    centered: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, backgroundColor: p.bg },
    group: { gap: 10 },
    label: { color: p.ink, fontSize: 17, fontWeight: '800' },
    option: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: FOCUS.minTouch + 8,
      paddingVertical: 10,
      paddingHorizontal: 14,
      borderRadius: 14,
      borderWidth: 1.5,
      borderColor: p.line,
      backgroundColor: p.card,
    },
    optionOn: { borderColor: p.g },
    optionText: { flex: 1, color: p.ink, fontSize: 17, lineHeight: 23 },
    dot: { width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: p.ink2, alignItems: 'center', justifyContent: 'center' },
    dotOn: { borderColor: p.g },
    dotFill: { width: 12, height: 12, borderRadius: 6, backgroundColor: p.g },
    input: {
      minHeight: 110,
      borderWidth: 1.5,
      borderColor: p.line,
      borderRadius: 14,
      backgroundColor: p.card,
      paddingVertical: 12,
      paddingHorizontal: 14,
      color: p.ink,
      fontSize: 17,
      lineHeight: 24,
    },
  });
}

export default withReplayMask(CancellationRequestScreen);
