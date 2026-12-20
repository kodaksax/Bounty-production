/**
 * A job link opened by someone who isn't signed in.
 *
 * The app can't read a job signed out, so these links used to end at "You're
 * offline or the connection dropped", with a retry that could never work and no
 * way to sign in (#1165). This shows what the public share page shows, says why
 * an account is needed, and brings them back to this job afterwards.
 */
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { formatJobAmount } from '../lib/my-jobs/format';
import { analyticsService } from '../lib/services/analytics-service';
import { fetchSharedJobPreview, type SharedJobPreview } from '../lib/services/shared-job-preview';
import { rememberPendingJobLink } from '../lib/storage/pending-job-link';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import { FOCUS } from '../lib/themes/poster-palette';
import { EmptyHero } from './poster/blocks';
import { PosterButton } from './poster/poster-button';
import { ScreenLoader } from './ui/screen-loader';

export function SignedOutJob({ bountyId }: { bountyId: string }) {
  const router = useRouter();
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  // undefined while asking. null when it couldn't be asked: the screen still
  // works without the job's own facts.
  const [job, setJob] = useState<SharedJobPreview | 'gone' | null | undefined>(undefined);

  useEffect(() => {
    let active = true;
    setJob(undefined);
    void fetchSharedJobPreview(bountyId).then((preview) => {
      if (!active) return;
      setJob(preview);
      analyticsService.trackEvent('shared_job_viewed', {
        bounty_id: bountyId,
        preview: preview === null ? 'unavailable' : preview === 'gone' ? 'gone' : preview.open ? 'open' : 'closed',
      });
    });
    return () => {
      active = false;
    };
  }, [bountyId]);

  if (job === undefined) return <ScreenLoader label="Loading the job…" />;

  const gone = job === 'gone';
  const facts = job && job !== 'gone' ? job : null;
  // Nothing to come back to once it has closed.
  const worthReturning = !gone && (!facts || facts.open);

  const goToSignIn = async () => {
    analyticsService.trackEvent('shared_job_sign_in_tapped', { bounty_id: bountyId });
    if (worthReturning) await rememberPendingJobLink(bountyId);
    // The root gate knows whether this device has an account: it opens the
    // sign-in form or the welcome screen.
    router.replace('/');
  };

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: p.bg }]}>
      <ScrollView contentContainerStyle={styles.content}>
        <EmptyHero
          icon={gone ? 'search-off' : 'work-outline'}
          title={gone ? 'This job isn’t available any more' : facts ? facts.title : 'Someone shared a job with you'}
          body={null}
        />
        {facts ? (
          <Text style={[styles.facts, { color: p.ink }]}>
            {[formatJobAmount(facts.amount, facts.isForHonor), facts.location].filter(Boolean).join(' · ')}
          </Text>
        ) : null}
        <Text style={[styles.body, { color: p.ink2 }]}>
          {worthReturning
            ? 'Sign in or create a free account to see the details and offer to do it. We’ll bring you straight back here.'
            : gone
              ? 'It was finished, closed or removed. There are other jobs on Bounty.'
              : 'It isn’t taking offers any more. Sign in to find others near you.'}
        </Text>
        <PosterButton
          label="Sign in or create an account"
          onPress={() => void goToSignIn()}
          testID="signed-out-job-sign-in"
          style={styles.button}
        />
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { flexGrow: 1, justifyContent: 'center', padding: 24, gap: 16 },
  facts: { fontSize: FOCUS.money, fontWeight: '700', textAlign: 'center' },
  body: { fontSize: FOCUS.body, lineHeight: 24, textAlign: 'center' },
  button: { marginTop: 8 },
});
