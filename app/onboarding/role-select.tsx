/**
 * Onboarding Role Select
 * Second step, right after account creation (app/auth/sign-up-form.tsx) and
 * before style (app/onboarding/style.tsx): "What brings you to Bounty?"
 *
 * Role selection used to happen on the pre-auth welcome screen as two bare
 * CTA buttons ("Make today pay." / "I'd rather earn"), which the redesign
 * doc flagged as a problem — a CTA button doubling as a role picker reads as
 * an earning pitch, not a neutral choice, and there's no room under a button
 * for the one line that actually explains what each path means. Moving the
 * choice to its own screen after auth fixes both: it's not competing with
 * "sign up now," and each option gets a description line under it.
 *
 * One tap: picking a card is the answer and advances immediately. It used to
 * be pick-a-radio-then-Continue, two taps for a step that only has two
 * answers. There is deliberately no pre-selected default — this answer feeds
 * primary_role / declared intent, and a default would record "poster" for
 * everyone who just tapped through, which is worse than no answer.
 *
 * Theme-aware like every other step: colors come from useAppThemeContext(),
 * never a pinned theme. This screen used to force darkTheme to match the
 * pre-auth funnel, which meant a light-mode user watched the app flip to dark
 * for three screens and back. The tokens carry the contrast instead.
 */

import { MaterialIcons } from '@expo/vector-icons';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ONBOARDING_TOTAL_STEPS,
  OnboardingProgressDots,
} from '../../components/onboarding/OnboardingProgressDots';
import { useAuthContext } from '../../hooks/use-auth-context';
import { useOnboarding } from '../../lib/context/onboarding-context';
import { hapticFeedback } from '../../lib/haptic-feedback';
import { analyticsService } from '../../lib/services/analytics-service';
import { authProfileService } from '../../lib/services/auth-profile-service';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { shouldAskAcquisition } from '../../lib/onboarding/acquisition-question';
import { firstStepAfterRole } from '../../lib/onboarding/next-step-after-role';

type Intent = 'poster' | 'hunter';

const ROLE_OPTIONS: {
  intent: Intent;
  icon: 'post-add' | 'explore';
  title: string;
  body: string;
}[] = [
  {
    intent: 'poster',
    icon: 'post-add',
    title: 'Get something done',
    body: 'Post a task, set your price, and choose who does it.',
  },
  {
    intent: 'hunter',
    icon: 'explore',
    title: 'Earn money',
    body: 'Find paid tasks near you and apply.',
  },
];

export default function RoleSelectScreen() {
  const router = useRouter();
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const insets = useSafeAreaInsets();
  const { session } = useAuthContext();
  const userId = session?.user?.id ?? null;
  const { data: onboardingData, updateData } = useOnboarding();
  const [selected, setSelected] = useState<Intent | null>(onboardingData.intent);
  // A tap navigates, so a second tap landing before the push transition
  // starts would push the next step twice. Cleared whenever this screen
  // regains focus, so coming back to change the answer still works.
  const advancingRef = useRef(false);
  // Whether "How did you hear about Bounty?" is still to be asked. Looked up
  // on focus so the tap never waits for storage; a tap that beats the lookup
  // goes to the question, which sends on anyone it has already been shown to.
  const askAcquisitionRef = useRef(true);
  useFocusEffect(
    useCallback(() => {
      advancingRef.current = false;
      if (!userId) return;
      void shouldAskAcquisition(userId, 'onboarding').then(ask => {
        askAcquisitionRef.current = ask;
      });
    }, [userId])
  );

  const handleSelect = (intent: Intent) => {
    if (advancingRef.current) return;
    advancingRef.current = true;
    hapticFeedback.light();
    setSelected(intent);
    analyticsService.trackEvent('role_selected', { role: intent, surface: 'onboarding' });
    updateData({ intent });
    // Save the answer now (SBA-13). primary_role used to be written only at
    // onboarding completion, so everyone who stopped between here and the
    // founder note stayed NULL. Completion still writes it again
    // (hooks/useCompleteOnboarding.ts). Not awaited: a slow write must not
    // hold the tap, and a failed one is covered by that second write.
    authProfileService
      .updateProfile({ primary_role: intent }, { roleChangeSource: 'onboarding' })
      .catch(() => {});
    // Both roles are asked how they heard about Bounty, once. Then hunters go
    // to payout setup; posters skip it, because nothing a poster does needs a
    // Stripe payout account until they withdraw — see
    // lib/onboarding/next-step-after-role.ts.
    router.push(firstStepAfterRole(intent, !!userId && askAcquisitionRef.current));
  };

  // Reached from the style step (app/onboarding/style.tsx), which itself is
  // reached via router.replace() right after account creation (see
  // sign-up-form.tsx / username.tsx), so back history can be empty —
  // "back" would only be a same-screen no-op via the /onboarding gate. Only
  // show the button when it would actually go somewhere.
  const canGoBack = router.canGoBack();

  const handleBack = () => {
    hapticFeedback.light();
    router.back();
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      {canGoBack && (
        <TouchableOpacity
          onPress={handleBack}
          style={styles.backButton}
          accessibilityRole="button"
          accessibilityLabel="Go back"
        >
          <MaterialIcons name="arrow-back" size={24} color={theme.text} />
        </TouchableOpacity>
      )}

      <OnboardingProgressDots
        total={ONBOARDING_TOTAL_STEPS}
        activeIndex={3}
        style={styles.dotsContainer}
      />

      <View style={styles.content}>
        <Text style={styles.heading} accessibilityRole="header">
          What brings you to Bounty?
        </Text>
        <Text style={styles.subheading}>Tap the one that fits today.</Text>

        <View style={styles.optionsList}>
          {ROLE_OPTIONS.map(option => {
            const isSelected = selected === option.intent;
            return (
              <TouchableOpacity
                key={option.intent}
                style={[
                  styles.optionCard,
                  { borderColor: isSelected ? theme.primary : theme.border },
                  isSelected && { backgroundColor: `${theme.primary}14` },
                ]}
                onPress={() => handleSelect(option.intent)}
                activeOpacity={0.85}
                accessibilityRole="button"
                accessibilityState={{ selected: isSelected }}
                accessibilityLabel={`${option.title} — ${option.body}`}
              >
                <View style={[styles.optionIconWrap, { backgroundColor: theme.surfaceSecondary }]}>
                  <MaterialIcons name={option.icon} size={20} color={theme.primary} />
                </View>
                <View style={styles.optionTextWrap}>
                  <Text style={styles.optionTitle}>{option.title}</Text>
                  <Text style={styles.optionBody}>{option.body}</Text>
                </View>
                <MaterialIcons
                  name="chevron-right"
                  size={24}
                  color={isSelected ? theme.primary : theme.textSecondary}
                />
              </TouchableOpacity>
            );
          })}
        </View>
      </View>

      <View style={styles.footer}>
        <Text style={styles.footerHint}>You can switch or do both any time.</Text>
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
  content: {
    flex: 1,
    paddingHorizontal: 24,
    paddingTop: 24,
  },
  heading: {
    fontSize: 28,
    lineHeight: 34,
    fontWeight: '700',
    color: theme.text,
    letterSpacing: -0.5,
  },
  subheading: {
    fontSize: 15,
    color: theme.textSecondary,
    marginTop: 8,
  },
  optionsList: {
    marginTop: 28,
    gap: 12,
  },
  optionCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: 1.5,
    borderRadius: theme.radius.xl,
    padding: 16,
  },
  optionIconWrap: {
    width: 40,
    height: 40,
    borderRadius: theme.radius.lg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionTextWrap: {
    flex: 1,
  },
  optionTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: theme.text,
  },
  optionBody: {
    fontSize: 13,
    lineHeight: 18,
    color: theme.textSecondary,
    marginTop: 2,
  },
  footer: {
    paddingHorizontal: 24,
    paddingBottom: 16,
    paddingTop: 8,
  },
  footerHint: {
    fontSize: 13,
    color: theme.textSecondary,
    textAlign: 'center',
  },
  });
}
