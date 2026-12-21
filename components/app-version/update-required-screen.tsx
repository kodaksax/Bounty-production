/**
 * Full-screen "update required" wall, rendered by AppVersionGate in place of
 * the whole app tree. There is deliberately no close, skip, or "later" action:
 * the only way past it is a supported binary (or the policy being lowered).
 *
 * Colors are fixed brand values, not the theme: this screen renders before
 * (and instead of) the app's providers, and must look the same in light and
 * dark mode. Contrast on the cream background: body text 6.2:1, headline
 * 13:1; the button label is large/bold text on Bounty green (4.3:1).
 */

import { MaterialIcons } from '@expo/vector-icons';
import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useRef, useState } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { AppPlatform, GateDecision } from '../../lib/app-version/policy';
import { SUPPORT_EMAIL } from '../../lib/constants/support';

export const UPDATE_REQUIRED_COPY = {
  eyebrow: 'Update required',
  title: 'A newer version of Bounty is here.',
  body:
    "You're using an older version of Bounty. Update the app to keep finding work, posting jobs and getting things done.",
  button: 'Update Bounty',
  reassurance: 'Your account, your jobs and your money will still be here after you update.',
  // The way out for someone whose phone can't install the new version: the
  // router isn't mounted here, so in-app support can't open.
  help: `Can't update? Email ${SUPPORT_EMAIL}`,
} as const;

/** mailto: for "Can't update?", with the version so support needn't ask. */
export function updateHelpMailto(platform: AppPlatform, installedVersion: string | null): string {
  const subject = "I can't update Bounty";
  const body = `My phone: ${platform === 'ios' ? 'iPhone' : 'Android'}. Bounty version: ${installedVersion ?? 'unknown'}.\n\n`;
  return `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

const BRAND_GREEN = '#008e2a';
const BRAND_GREEN_PRESSED = '#007323';
const CREAM = '#d7cbbd';
const INK = '#1b1e24';
const INK_MUTED = '#4a4237';

export function storeName(platform: AppPlatform): string {
  return platform === 'ios' ? 'the App Store' : 'Google Play';
}

export interface UpdateRequiredScreenProps {
  platform: AppPlatform;
  decision: GateDecision | null;
  /** Opens the store; resolves true when a store URL opened. */
  onUpdatePress: () => Promise<boolean>;
  /** "Can't update?": opens an email to support. */
  onHelpPress?: () => void;
  /** Set only while an internal build tests this screen (gate-simulation.ts). */
  testControls?: { onLowerMinimum: () => void; onEnd: () => void };
}

export function UpdateRequiredScreen({
  platform,
  decision,
  onUpdatePress,
  onHelpPress,
  testControls,
}: UpdateRequiredScreenProps) {
  const insets = useSafeAreaInsets();
  const [opening, setOpening] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const busy = useRef(false);

  const handlePress = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setOpening(true);
    try {
      const opened = await onUpdatePress();
      setOpenFailed(!opened);
    } catch {
      setOpenFailed(true);
    } finally {
      busy.current = false;
      setOpening(false);
    }
  }, [onUpdatePress]);

  const store = storeName(platform);
  const body = decision?.updateMessage || UPDATE_REQUIRED_COPY.body;
  const versionLine = versionFootnote(decision);

  return (
    <View style={styles.root} testID="update-required-screen">
      <StatusBar style="dark" />
      <ScrollView
        contentContainerStyle={[
          styles.scroll,
          { paddingTop: insets.top + 28, paddingBottom: insets.bottom + 24 },
        ]}
        bounces={false}
      >
        <View>
          {testControls ? (
            <View style={styles.testBar} testID="update-gate-test-bar">
              <Text style={styles.testTitle}>Test mode: this is not a real update block.</Text>
              <View style={styles.testActions}>
                <Pressable
                  onPress={testControls.onLowerMinimum}
                  accessibilityRole="button"
                  style={styles.testButton}
                  testID="update-gate-test-lower"
                >
                  <Text style={styles.testButtonText}>Lower the minimum</Text>
                </Pressable>
                <Pressable
                  onPress={testControls.onEnd}
                  accessibilityRole="button"
                  style={styles.testButton}
                  testID="update-gate-test-end"
                >
                  <Text style={styles.testButtonText}>End test</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
          <Image
            source={require('../../assets/images/bounty-logo-green-wordmark.png')}
            style={styles.wordmark}
            resizeMode="contain"
            accessibilityIgnoresInvertColors
            accessible
            accessibilityRole="image"
            accessibilityLabel="Bounty"
          />

          <View style={styles.hero}>
            <View style={styles.badge}>
              <MaterialIcons name="system-update" size={30} color="#ffffff" />
            </View>
            <Text style={styles.eyebrow}>{UPDATE_REQUIRED_COPY.eyebrow}</Text>
            <Text style={styles.title} accessibilityRole="header">
              {UPDATE_REQUIRED_COPY.title}
            </Text>
            <Text style={styles.body}>{body}</Text>
          </View>
        </View>

        <View style={styles.footer}>
          {openFailed ? (
            <View style={styles.notice} accessibilityRole="alert" accessibilityLiveRegion="polite">
              <MaterialIcons name="info-outline" size={18} color={INK} style={styles.noticeIcon} />
              <Text style={styles.noticeText}>
                We couldn&apos;t open {store}. Open {store} yourself, search for “Bounty”, and tap
                Update.
              </Text>
            </View>
          ) : null}

          <Pressable
            onPress={handlePress}
            disabled={opening}
            accessibilityRole="button"
            accessibilityLabel={UPDATE_REQUIRED_COPY.button}
            accessibilityHint={`Opens Bounty in ${store}`}
            accessibilityState={{ disabled: opening, busy: opening }}
            style={({ pressed }) => [
              styles.button,
              (pressed || opening) && { backgroundColor: BRAND_GREEN_PRESSED },
            ]}
            testID="update-required-button"
          >
            <MaterialIcons
              name={opening ? 'hourglass-empty' : 'file-download'}
              size={24}
              color="#ffffff"
              style={styles.buttonIcon}
            />
            <Text style={styles.buttonText}>
              {opening ? `Opening ${store}…` : UPDATE_REQUIRED_COPY.button}
            </Text>
          </Pressable>

          <View style={styles.reassuranceRow}>
            <MaterialIcons name="lock-outline" size={16} color={INK_MUTED} style={styles.reassuranceIcon} />
            <Text style={styles.reassurance}>{UPDATE_REQUIRED_COPY.reassurance}</Text>
          </View>

          {versionLine ? <Text style={styles.version}>{versionLine}</Text> : null}

          {onHelpPress ? (
            <Pressable
              onPress={onHelpPress}
              accessibilityRole="link"
              accessibilityLabel={UPDATE_REQUIRED_COPY.help}
              accessibilityHint="Opens an email to Bounty support"
              style={styles.help}
              testID="update-required-help"
            >
              <Text style={styles.helpText}>{UPDATE_REQUIRED_COPY.help}</Text>
            </Pressable>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}

function versionFootnote(decision: GateDecision | null): string | null {
  if (!decision) return null;
  if (decision.reason === 'below_minimum_build' && decision.installedBuild && decision.minimumBuild) {
    return `You have build ${decision.installedBuild}. Build ${decision.minimumBuild} or newer is required.`;
  }
  if (decision.installedVersion && decision.minimumVersion) {
    return `You have version ${decision.installedVersion}. Version ${decision.minimumVersion} or newer is required.`;
  }
  return null;
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: CREAM },
  scroll: {
    flexGrow: 1,
    justifyContent: 'space-between',
    paddingHorizontal: 28,
  },
  testBar: { backgroundColor: INK, borderRadius: 14, padding: 14, marginBottom: 24 },
  testTitle: { color: '#ffffff', fontSize: 15, lineHeight: 21, fontWeight: '700' },
  testActions: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 4 },
  testButton: { minHeight: 48, justifyContent: 'center', marginRight: 24 },
  testButtonText: { color: '#ffffff', fontSize: 15, lineHeight: 21, textDecorationLine: 'underline' },
  wordmark: { width: 132, height: 27 },
  hero: { marginTop: 56 },
  badge: {
    width: 64,
    height: 64,
    borderRadius: 20,
    backgroundColor: BRAND_GREEN,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 28,
  },
  eyebrow: {
    color: BRAND_GREEN_PRESSED,
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    marginBottom: 10,
  },
  title: {
    color: INK,
    fontSize: 32,
    lineHeight: 38,
    fontWeight: '800',
    letterSpacing: -0.5,
    marginBottom: 16,
  },
  body: { color: INK_MUTED, fontSize: 17, lineHeight: 25 },
  footer: { marginTop: 40 },
  notice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    backgroundColor: 'rgba(255,255,255,0.55)',
    borderRadius: 14,
    padding: 14,
    marginBottom: 16,
  },
  noticeIcon: { marginRight: 10, marginTop: 2 },
  noticeText: { flex: 1, color: INK, fontSize: 15, lineHeight: 21 },
  button: {
    minHeight: 62,
    borderRadius: 31,
    backgroundColor: BRAND_GREEN,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    paddingVertical: 14,
    // A darker lip under the button plus a soft shadow lifts it off the cream.
    borderBottomWidth: 4,
    borderBottomColor: BRAND_GREEN_PRESSED,
    shadowColor: BRAND_GREEN_PRESSED,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.35,
    shadowRadius: 12,
    elevation: 6,
  },
  buttonIcon: { marginRight: 10 },
  buttonText: {
    color: '#ffffff',
    fontSize: 20,
    fontWeight: '800',
    letterSpacing: 0.2,
    textAlign: 'center',
  },
  reassuranceRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'center',
    marginTop: 18,
    paddingHorizontal: 8,
  },
  reassuranceIcon: { marginRight: 6, marginTop: 2 },
  reassurance: { flexShrink: 1, color: INK_MUTED, fontSize: 14, lineHeight: 20, textAlign: 'center' },
  version: { marginTop: 14, color: INK_MUTED, fontSize: 13, lineHeight: 18, textAlign: 'center' },
  help: { marginTop: 8, minHeight: 48, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8 },
  helpText: { color: INK, fontSize: 15, lineHeight: 21, fontWeight: '600', textAlign: 'center', textDecorationLine: 'underline' },
});
