/**
 * "Using Venmo or Cash App?" help sheet.
 *
 * jest.setup.js stubs Modal as a host component that renders its children even
 * with visible={false}, so "closed" is asserted on the Modal's `visible` prop,
 * never on text being absent.
 */
import { fireEvent, render } from '@testing-library/react-native';
import { PayoutSetupScreen } from '../../components/onboarding/PayoutSetupScreen';
import {
  PayoutDestinationHelp,
  PayoutDestinationHelpLink,
} from '../../components/payout-destination-help';
import { analyticsService } from '../../lib/services/analytics-service';
import {
  PAYOUT_DESTINATION_GUIDES,
  PAYOUT_DESTINATION_HELP_COPY,
} from '../../lib/strings/payoutDestinationHelp';
import { PAYOUT_COUNTRIES, PAYOUT_SETUP_COPY } from '../../lib/strings/payoutSetup';
import { darkTheme } from '../../lib/themes/darkTheme';
import { lightTheme } from '../../lib/themes/lightTheme';

jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn() },
}));

const trackEvent = analyticsService.trackEvent as jest.Mock;
const { venmo, cash_app: cashApp } = PAYOUT_DESTINATION_GUIDES;

beforeEach(() => {
  trackEvent.mockReset().mockResolvedValue(undefined);
});

describe.each([
  ['dark', darkTheme],
  ['light', lightTheme],
] as const)('PayoutDestinationHelp (%s theme)', (_name, theme) => {
  const sheet = (props: { visible?: boolean; onClose?: () => void } = {}) => (
    <PayoutDestinationHelp
      theme={theme}
      surface="onboarding"
      visible={props.visible ?? true}
      onClose={props.onClose ?? jest.fn()}
    />
  );

  it('stays closed and records nothing while hidden', () => {
    const { UNSAFE_getByType } = render(sheet({ visible: false }));
    expect(UNSAFE_getByType('Modal' as never).props.visible).toBe(false);
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it('opens on the Venmo steps and records one open across re-renders', () => {
    const { UNSAFE_getByType, getByText, getByLabelText, rerender } = render(sheet());
    rerender(sheet());
    rerender(sheet());

    expect(UNSAFE_getByType('Modal' as never).props.visible).toBe(true);
    expect(getByLabelText('Venmo').props.accessibilityState).toEqual({ checked: true });
    venmo.steps.forEach(step => expect(getByText(step)).toBeTruthy());
    expect(trackEvent.mock.calls).toEqual([['payout_help_opened', { surface: 'onboarding' }]]);
  });

  it('records each presentation, and starts from Venmo again', () => {
    const { getByLabelText, getByText, rerender } = render(sheet());
    fireEvent.press(getByLabelText('Cash App'));
    rerender(sheet({ visible: false }));
    rerender(sheet());

    expect(getByText(venmo.steps[0])).toBeTruthy();
    expect(trackEvent.mock.calls.filter(([event]) => event === 'payout_help_opened')).toHaveLength(2);
  });

  it('swaps the steps and records the choice when Cash App is picked', () => {
    const { getByLabelText, getByText, queryByText } = render(sheet());
    trackEvent.mockClear();
    fireEvent.press(getByLabelText('Cash App'));

    cashApp.steps.forEach(step => expect(getByText(step)).toBeTruthy());
    expect(queryByText(venmo.steps[0])).toBeNull();
    expect(trackEvent.mock.calls).toEqual([
      ['payout_help_option_selected', { surface: 'onboarding', destination: 'cash_app' }],
    ]);
  });

  it('records nothing when the selected chip is pressed again', () => {
    const { getByLabelText } = render(sheet());
    trackEvent.mockClear();
    fireEvent.press(getByLabelText('Venmo'));
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it('closes from "Got it"', () => {
    const onClose = jest.fn();
    const { getByText } = render(sheet({ onClose }));
    fireEvent.press(getByText(PAYOUT_DESTINATION_HELP_COPY.done));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['throws', () => { throw new Error('analytics down'); }],
    ['rejects', () => Promise.reject(new Error('analytics down'))],
  ])('still works when analytics %s', (_how, fail) => {
    trackEvent.mockImplementation(fail);
    const { getByLabelText, getByText } = render(sheet());
    fireEvent.press(getByLabelText('Cash App'));
    expect(getByText(cashApp.steps[0])).toBeTruthy();
  });

  it('the link row calls onPress', () => {
    const onPress = jest.fn();
    const { getByText } = render(<PayoutDestinationHelpLink theme={theme} onPress={onPress} />);
    fireEvent.press(getByText(PAYOUT_DESTINATION_HELP_COPY.link));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

it.each(PAYOUT_COUNTRIES)('onboarding shows the link row only for the United States ($name)', country => {
  const { queryByLabelText, getByText } = render(
    <PayoutSetupScreen
      theme={lightTheme}
      insets={{ top: 0, right: 0, bottom: 0, left: 0 }}
      country={country}
      onChangeCountry={jest.fn()}
      onCreateAccount={jest.fn()}
      onSkip={jest.fn()}
    />
  );
  const row = queryByLabelText(PAYOUT_DESTINATION_HELP_COPY.link);
  expect(row !== null).toBe(country.code === 'US');
  // The CTA is there either way.
  expect(getByText(PAYOUT_SETUP_COPY.createAccount)).toBeTruthy();
});

it.each(['venmo', 'cash_app'] as const)('the %s steps end with manual entry on Stripe', destination => {
  const { steps } = PAYOUT_DESTINATION_GUIDES[destination];
  const last = steps[steps.length - 1];
  expect(last).toMatch(/Stripe/);
  expect(last).toMatch(/enter your account details manually/);
});
