/**
 * What a helper takes home, before they offer: "Pays / Bounty's fee / You get"
 * and, under it, how the money reaches them. Shared by the feed's job detail
 * (bountydetailmodal), the public job page and the offer sheet so all three
 * say the same thing. Copy: describeTakeHome (lib/utils/hunter-stage-copy.ts).
 */
import * as React from 'react';
import { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { PosterPalette } from '../../lib/themes/poster-palette';
import type { TakeHome } from '../../lib/utils/hunter-stage-copy';
import { ReceiptRows } from '../poster/blocks';

export function TakeHomeBox({
  takeHome,
  showHowPaid = true,
  testID = 'take-home',
}: {
  takeHome: TakeHome | null;
  /** False until every read the sentence depends on (the poster's name) has returned. */
  showHowPaid?: boolean;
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
    </View>
  );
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
  });
}
