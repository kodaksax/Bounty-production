/**
 * Hunter Flow Layout
 * Stack navigator for the hunter's in-progress bounty workflow.
 *
 * Each screen paints its own top and bottom edges (lib/system-bars.ts); the
 * stack's content background is only the canvas between them.
 */

import { Stack } from 'expo-router';
import React from 'react';
import { useAppThemeContext } from '../../../../lib/themes/AppThemeContext';
import { withReplayMask } from '../../../../components/replay-mask';

function HunterFlowLayout() {
  const { theme } = useAppThemeContext();

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: theme.background },
        animation: 'slide_from_right',
      }}
    >
      <Stack.Screen name="index" />
      <Stack.Screen name="apply" />
      <Stack.Screen name="work-in-progress" />
      <Stack.Screen name="review-and-verify" />
      <Stack.Screen name="payout" />
    </Stack>
  );
}

export default withReplayMask(HunterFlowLayout);
