/**
 * Settings > Privacy & Security > Phone calls: whether people you're working
 * with can call you through Bounty, and removing your number. Only shown
 * while calls are rolled out to this person (useCallsEnabled).
 *
 * Turning calls off stops anyone calling you; you can still call. Removing
 * the number deletes it from Bounty (rpc_remove_call_number).
 */
import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Switch } from 'react-native';
import { SettingsRow } from 'components/ui/settings-row';
import { SettingsSection } from 'components/ui/settings-section';
import { useAppThemeContext } from 'lib/themes/AppThemeContext';
import { switchColors } from 'lib/themes/switch-colors';
import { useCallsEnabled } from '../../lib/calls/calls-flag';
import { callService, type MyCallNumber } from '../../lib/services/call-service';
import { showToast } from '../../lib/toast';

export function CallSettingsSection() {
  const enabled = useCallsEnabled();
  const { theme } = useAppThemeContext();
  const [number, setNumber] = useState<MyCallNumber | null>(null);
  const [busy, setBusy] = useState(false);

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
      <SettingsSection
        title="Phone calls"
        description="When you're working with someone on a job, you can call each other through a Bounty phone number. Neither of you sees the other's number."
      >
        <SettingsRow
          icon="phone"
          label="No phone number added"
          description='Tap "Call" on a job to add one.'
          hideChevron
        />
      </SettingsSection>
    );
  }

  const toggle = async (on: boolean) => {
    setBusy(true);
    try {
      setNumber(await callService.setCallsEnabled(on));
    } catch {
      showToast({ message: "Couldn't change that. Please try again." });
    } finally {
      setBusy(false);
    }
  };

  const remove = () => {
    Alert.alert(
      'Remove your number?',
      "Bounty will delete it. You won't be able to make or take calls until you add a number again.",
      [
        { text: 'Keep it', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: async () => {
            setBusy(true);
            try {
              setNumber(await callService.removeMyNumber());
            } catch {
              showToast({ message: "Couldn't remove it. Please try again." });
            } finally {
              setBusy(false);
            }
          },
        },
      ]
    );
  };

  return (
    <SettingsSection
      title="Phone calls"
      description="Calls go through a Bounty phone number. The people you work with never see your number."
    >
      <SettingsRow
        icon="phone"
        label="Let people I'm working with call me"
        description={number.callsEnabled ? `Calls ring your phone ending in ${number.last4}.` : 'Nobody can call you. You can still call them.'}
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
      <SettingsRow icon="delete-outline" label="Remove my phone number" tone="destructive" onPress={remove} loading={busy} />
    </SettingsSection>
  );
}
