/**
 * The line on the launch screen that says what a new install is waiting for.
 * Shown only while lib/launch/first-launch-update.ts holds the app.
 *
 * It follows expo-updates' own state, not the steps of our wait: the native
 * updater starts the same download by itself at launch and ours queues behind
 * it, so our "check" step lasts through most of the real download.
 */
import * as Updates from 'expo-updates';
import React from 'react';
import { StyleSheet, Text } from 'react-native';

type UpdateState = Pick<
  ReturnType<typeof Updates.useUpdates>,
  'isUpdatePending' | 'isDownloading' | 'downloadProgress'
>;

export function launchUpdateText(state: UpdateState): string {
  // First: once the update is on the phone, later checks must not step the line back.
  if (state.isUpdatePending) return 'Almost ready…';
  if (state.isDownloading) {
    const percent = Math.floor((state.downloadProgress ?? 0) * 100);
    return percent > 0
      ? `Downloading the latest version… ${Math.min(percent, 100)}%`
      : 'Downloading the latest version…';
  }
  return 'Checking for updates…';
}

export function LaunchUpdateStatus({ color }: { color: string }) {
  const state = Updates.useUpdates();
  return (
    <Text testID="launch-screen-updating" style={[styles.text, { color }]}>
      {launchUpdateText(state)}
    </Text>
  );
}

const styles = StyleSheet.create({
  // Out of the flow, so the mark stays exactly where the native splash had it.
  text: {
    position: 'absolute',
    bottom: '18%',
    left: 24,
    right: 24,
    textAlign: 'center',
    fontSize: 15,
    // Digits of one width, so the line doesn't shake as the number climbs.
    fontVariant: ['tabular-nums'],
  },
});
