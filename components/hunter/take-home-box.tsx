/**
 * What a helper takes home, before they offer: "Pays / Bounty's fee / You get"
 * and, under it, how the money reaches them. Shared by the feed's job detail
 * (bountydetailmodal), the public job page and the offer sheet so all three
 * say the same thing. Copy: describeTakeHome (lib/utils/hunter-stage-copy.ts).
 */
import type { Href } from 'expo-router';
import * as React from 'react';
import { useMemo } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { markTrustContentSurface } from '../../lib/analytics/trust-content';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { PosterPalette } from '../../lib/themes/poster-palette';
import type { TakeHome } from '../../lib/utils/hunter-stage-copy';
import { ReceiptRows } from '../poster/blocks';

export function TakeHomeBox({
  takeHome,
  showHowPaid = true,
  onHowItWorks,
  testID = 'take-home',
}: {
  takeHome: TakeHome | null;
  /** False until every read the sentence depends on (the poster's name) has returned. */
  showHowPaid?: boolean;
  /**
   * Shows "How payment works" and runs this on tap. The public job page
   * passes howPaymentWorks(router, 'hunter_earnings'), the HunterEarningsCard
   * link this replaces, so trust_content_viewed keeps its name, properties
   * and moment (a tap on the link, sent when /legal/how-it-works opens).
   * Left out elsewhere so no other screen starts reporting as hunter_earnings.
   */
  onHowItWorks?: () => void;
  testID?: string;
}) {
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme.poster), [theme.poster]);
  if (!takeHome) return null;
  return (
    <View style={s.wrap} testID={testID}>
      <ReceiptRows rows={takeHome.rows} testID={`${testID}-rows`} />
      {showHowPaid && takeHome.howPaid ? (
        <Text style={s.body} testID={`${testID}-how-paid`}>
          {takeHome.howPaid}
        </Text>
      ) : null}
      {onHowItWorks ? (
        <TouchableOpacity
          onPress={onHowItWorks}
          accessibilityRole="link"
          accessibilityLabel="Learn how payment works"
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          style={s.linkTarget}
          testID={`${testID}-how-it-works`}
        >
          <Text style={s.link}>{HOW_PAYMENT_WORKS}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

export const HOW_PAYMENT_WORKS = 'How payment works';

/**
 * The tap handler HunterEarningsCard's link had, unchanged: tag the next
 * explainer with `surface`, then open it. Takes the router so this file
 * doesn't load expo-router.
 */
export function howPaymentWorks(router: { push: (href: Href) => void }, surface: string): () => void {
  return () => {
    markTrustContentSurface(surface);
    router.push('/legal/how-it-works' as Href);
  };
}

/** "We'll tell you either way …", near the offer button. Renders nothing while the flag is off. */
export function ToldEitherWay({ text, testID = 'offer-told-either-way' }: { text: string | null; testID?: string }) {
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme.poster), [theme.poster]);
  if (!text) return null;
  return (
    <Text style={s.body} testID={testID}>
      {text}
    </Text>
  );
}

function makeStyles(p: PosterPalette) {
  return StyleSheet.create({
    wrap: { gap: 10 },
    body: { color: p.ink2, fontSize: 17, lineHeight: 24 },
    linkTarget: { minHeight: 48, justifyContent: 'center', alignSelf: 'flex-start' },
    link: { color: p.gt, fontSize: 17, fontWeight: '700' },
  });
}
