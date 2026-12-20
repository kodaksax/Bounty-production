/**
 * Android back in Settings (#1170): FAQ goes back to Help, Help to Settings.
 * It used to jump from any of them to the feed.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import * as React from 'react';

jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('../../hooks/useAuthProfile', () => ({ useAuthProfile: () => ({ profile: null }) }));
jest.mock('../../hooks/useNormalizedProfile', () => ({ useNormalizedProfile: () => ({ profile: null }) }));
jest.mock('../../hooks/useShowTestBounties', () => ({ useShowTestBounties: () => ({ enabled: false, toggle: jest.fn() }) }));
jest.mock('../../lib/admin-context', () => ({ useAdmin: () => ({ isAdmin: false, isAdminTabEnabled: false, setAdminTabEnabled: jest.fn() }) }));
jest.mock('../../lib/bounty-format-context', () => ({ useBountyFormat: () => ({ bountyFormat: 'card', setBountyFormat: jest.fn() }) }));
jest.mock('../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn(async () => {}) } }));
jest.mock('../../lib/utils/session-handler', () => ({ clearIntentionalSignOut: jest.fn(), markIntentionalSignOut: jest.fn() }));
jest.mock('../../components/ui/settings-row', () => {
  const { Text } = require('react-native');
  return { SettingsRow: ({ label, onPress }: { label: string; onPress?: () => void }) => <Text onPress={onPress}>{label}</Text> };
});
jest.mock('../../components/ui/settings-screen-header', () => {
  const { Text } = require('react-native');
  return { SettingsScreenHeader: ({ title }: { title: string }) => <Text testID="page">{title}</Text> };
});
jest.mock('../../components/ui/settings-section', () => ({
  SettingsSection: ({ children }: { children: React.ReactNode }) => children,
}));
// One line per panel: which one is on screen, and the way on from Help.
jest.mock('../../components/settings/help-support-screen', () => {
  const { Text } = require('react-native');
  return {
    HelpSupportScreen: ({ onNavigateFAQ, onNavigateTerms }: { onNavigateFAQ: () => void; onNavigateTerms: () => void }) => (
      <>
        <Text testID="page">Help</Text>
        <Text onPress={onNavigateFAQ}>open faq</Text>
        <Text onPress={onNavigateTerms}>open terms</Text>
      </>
    ),
  };
});
const mockPanel = (name: string) => {
  const { Text } = require('react-native');
  return () => <Text testID="page">{name}</Text>;
};
jest.mock('../../components/settings/faq-screen', () => ({ FAQScreen: mockPanel('FAQ') }));
jest.mock('../../components/settings/terms-privacy-screen', () => ({ TermsPrivacyScreen: mockPanel('Terms') }));
jest.mock('../../components/settings/community-guidelines-screen', () => ({ CommunityGuidelinesScreen: mockPanel('Guidelines') }));
jest.mock('../../components/settings/feedback-support-screen', () => ({ FeedbackSupportScreen: mockPanel('Feedback') }));
jest.mock('../../components/settings/location-settings-screen', () => ({ LocationSettingsScreen: mockPanel('Location') }));
jest.mock('../../components/settings/notifications-center-screen', () => ({ NotificationsCenterScreen: mockPanel('Notifications') }));
jest.mock('../../components/settings/privacy-security-screen', () => ({ PrivacySecurityScreen: mockPanel('Privacy') }));

import { SettingsScreen } from '../../components/settings-screen';
import { closeInnermost } from '../../hooks/useTabInnerBack';

const page = () => screen.getByTestId('page').props.children;
const back = () => {
  let closed = false;
  act(() => {
    closed = closeInnermost('profile');
  });
  return closed;
};
const openHelp = () => fireEvent.press(screen.getByText(/help/i));

it.each([
  ['open faq', 'FAQ'],
  ['open terms', 'Terms'],
])('Help, %s, back, back', (link, name) => {
  render(<SettingsScreen onBack={jest.fn()} />);
  openHelp();
  fireEvent.press(screen.getByText(link));
  expect(page()).toBe(name);
  expect(back()).toBe(true);
  expect(page()).toBe('Help');
  expect(back()).toBe(true);
  expect(page()).toBe('Settings');
  // Nothing left open in Settings: its own arrow is the Profile tab's to answer.
  expect(back()).toBe(false);
});
