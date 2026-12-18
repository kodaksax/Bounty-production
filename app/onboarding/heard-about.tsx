/**
 * Onboarding "How did you hear about Bounty?"
 * Right after role select (app/onboarding/role-select.tsx) for both roles, and
 * before the role's own step: payouts for hunters, poster profile for posters.
 *
 * Most iPhone installs arrive with no referrer, so asking is the only way to
 * know where those people came from. The answer is self-reported and stays
 * apart from observed attribution (lib/onboarding/acquisition-question.ts).
 *
 * One tap answers and advances; Skip advances without saving. Neither waits
 * for anything: the save runs behind the navigation and may fail freely.
 *
 * Leaves with replace(), not push(): the question shows at most once, so Back
 * from the next step goes to role select, not to a question already answered.
 * For the same reason an app killed here resumes at the next step
 * (app/onboarding/index.tsx).
 */

import { MaterialIcons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AcquisitionOptions, AcquisitionSkip } from '../../components/onboarding/AcquisitionQuestion';
import {
  ONBOARDING_TOTAL_STEPS,
  OnboardingProgressDots,
} from '../../components/onboarding/OnboardingProgressDots';
import { useAuthContext } from '../../hooks/use-auth-context';
import { useAcquisitionQuestion } from '../../hooks/useAcquisitionQuestion';
import { useOnboarding } from '../../lib/context/onboarding-context';
import { hapticFeedback } from '../../lib/haptic-feedback';
import {
  ACQUISITION_QUESTION,
  type AcquisitionSource,
} from '../../lib/onboarding/acquisition-question';
import { isOnboardingRole, nextStepAfterRole } from '../../lib/onboarding/next-step-after-role';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';

export default function HeardAboutScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const { session, isLoading: authLoading } = useAuthContext();
  const { data: onboardingData, loading: onboardingLoading } = useOnboarding();
  const userId = session?.user?.id ?? null;
  const role = onboardingData.intent;

  const question = useAcquisitionQuestion({ surface: 'onboarding', userId });

  // A second tap during the transition must not navigate twice.
  const leavingRef = useRef(false);
  const leave = useCallback(() => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    // No role means this was opened out of order: the gate sorts it out.
    router.replace(isOnboardingRole(role) ? nextStepAfterRole(role) : '/onboarding');
  }, [role, router]);

  // Nothing to ask: already shown on this device, or nobody is signed in to
  // answer. Role select and the gate check first, so this is the fallback.
  const nothingToAsk = question.status === 'not_needed' || (!authLoading && !userId);
  useEffect(() => {
    if (nothingToAsk && !onboardingLoading) leave();
  }, [nothingToAsk, onboardingLoading, leave]);

  const handleSelect = (source: AcquisitionSource) => {
    hapticFeedback.light();
    question.answer(source);
    leave();
  };

  const handleSkip = () => {
    hapticFeedback.light();
    question.skip();
    leave();
  };

  const handleBack = () => {
    hapticFeedback.light();
    router.back();
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      {router.canGoBack() && (
        <TouchableOpacity
          onPress={handleBack}
          style={styles.backButton}
          accessibilityRole="button"
          accessibilityLabel="Go back"
          hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
        >
          <MaterialIcons name="arrow-back" size={24} color={theme.text} />
        </TouchableOpacity>
      )}

      <OnboardingProgressDots
        total={ONBOARDING_TOTAL_STEPS}
        activeIndex={4}
        style={styles.dotsContainer}
      />

      <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
        <Text style={styles.heading} accessibilityRole="header">
          {ACQUISITION_QUESTION}
        </Text>
        <Text style={styles.subheading}>Tap the one that fits best.</Text>
        <View style={styles.options}>
          <AcquisitionOptions onSelect={handleSelect} />
        </View>
      </ScrollView>

      {/* Outside the scroll view, so Skip is in sight at any text size. */}
      <View style={styles.footer}>
        <AcquisitionSkip onSkip={handleSkip} />
      </View>
    </View>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.background,
    },
    backButton: {
      alignSelf: 'flex-start',
      padding: 8,
      marginTop: 8,
      marginLeft: 16,
    },
    dotsContainer: {
      paddingTop: 16,
    },
    scroll: {
      flex: 1,
    },
    content: {
      paddingHorizontal: 24,
      paddingTop: 24,
      paddingBottom: 16,
    },
    // No fixed lineHeight on the text here: it scales with the system size.
    heading: {
      fontSize: 28,
      fontWeight: '700',
      color: theme.text,
      letterSpacing: -0.5,
    },
    subheading: {
      fontSize: 15,
      color: theme.textSecondary,
      marginTop: 8,
    },
    options: {
      marginTop: 28,
    },
    footer: {
      paddingHorizontal: 24,
      paddingTop: 4,
      paddingBottom: 8,
    },
  });
}
