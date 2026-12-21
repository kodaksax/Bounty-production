/**
 * Settings > Privacy & Security > Phone calls: whether the people you're
 * working with can call you. Only shown while calls are rolled out to this
 * person (useCallsEnabled).
 *
 * Calls use the account's verified phone number (Supabase Auth), so there
 * is no separate number to remove here. Someone without one can verify it
 * here, so they're ready before anyone needs to call them. Turning calls off stops anyone
 * getting your number through the Call button, and you can't call either:
 * the server refuses both ways (caller_calls_off).
 */
import React, { useCallback, useEffect, useState } from 'react';
import { Switch } from 'react-native';
import { SettingsRow } from 'components/ui/settings-row';
import { SettingsSection } from 'components/ui/settings-section';
import { useAppThemeContext } from 'lib/themes/AppThemeContext';
import { switchColors } from 'lib/themes/switch-colors';
import { useCallsEnabled } from '../../lib/calls/calls-flag';
import { trackCallsSetting } from '../../lib/calls/call-analytics';
import { callService, type MyCallNumber } from '../../lib/services/call-service';
import { showToast } from '../../lib/toast';
import { PosterSheet } from '../poster/overlays';
import { AddPhoneForm } from './add-phone-form';

const DESCRIPTION =
  "While you're working with someone on a paid job, you can call each other from your own phones. They see your phone number, and you see theirs.";

export function CallSettingsSection() {
  const enabled = useCallsEnabled();
  const { theme } = useAppThemeContext();
  const [number, setNumber] = useState<MyCallNumber | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    try {
      setNumber(await callService.getMyNumber());
    } catch {
      setNumber(null);
    }
  }, []);

  useEffect(() => {
    if (enabled) void load();
  }, [enabled, load]);

  if (!enabled || !number) return null;

  if (!number.hasPhone) {
    return (
      <SettingsSection title="Phone calls" description={DESCRIPTION}>
        <SettingsRow
          icon="phone"
          label="No verified phone number"
          description="Verify yours to make and get calls."
          onPress={() => setAdding(true)}
          accessibilityLabel="Verify your phone number"
        />
        <PosterSheet visible={adding} title="Verify your phone number" onClose={() => setAdding(false)} testID="settings-add-phone">
          <AddPhoneForm
            source="settings"
            onVerified={() => {
              setAdding(false);
              void load();
            }}
            onCancel={() => setAdding(false)}
          />
        </PosterSheet>
      </SettingsSection>
    );
  }

  const toggle = async (on: boolean) => {
    setBusy(true);
    try {
      setNumber(await callService.setCallsEnabled(on));
      trackCallsSetting(on, 'settings');
    } catch {
      showToast({ message: "Couldn't change that. Please try again." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection title="Phone calls" description={DESCRIPTION}>
      <SettingsRow
        icon="phone"
        label="Let people I'm working with call me"
        description={
          number.callsEnabled
            ? `They can call your number ending in ${number.last4}.`
            : "Bounty won't give anyone your number. Turn this on to call them."
        }
        right={
          <Switch
            value={number.callsEnabled}
            onValueChange={(v) => void toggle(v)}
            disabled={busy}
            {...switchColors(theme)}
            accessibilityLabel="Let people I'm working with call me"
          />
        }
      />
    </SettingsSection>
  );
}
