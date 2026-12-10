/**
 * Cancelled-state copy of the Stripe Connect onboarding outcome screen
 * (components/ui/connect-onboarding-result.tsx).
 */
import { fireEvent, render } from '@testing-library/react-native';
import { ConnectOnboardingResult } from '../../components/ui/connect-onboarding-result';

jest.mock('../../hooks/use-accessible-animation', () => ({
  useAccessibleAnimation: () => ({
    createSpring: () => ({ start: jest.fn() }),
    createTiming: () => ({ start: jest.fn() }),
    prefersReducedMotion: true,
  }),
}));

jest.mock('../../lib/haptic-feedback', () => ({
  hapticFeedback: { success: jest.fn(), error: jest.fn() },
}));

describe('ConnectOnboardingResult (cancelled)', () => {
  it('lists what Stripe still needs and offers to continue setup', () => {
    const onContinueSetup = jest.fn();
    const { getByText, getByLabelText } = render(
      <ConnectOnboardingResult
        outcome="cancelled"
        currentlyDue={[
          'external_account',
          'individual.address.city',
          'individual.address.line1',
          'individual.dob.day',
          'individual.dob.month',
          'individual.ssn_last_4',
          'individual.phone',
          'individual.email',
          'tos_acceptance.date',
          'tos_acceptance.ip',
        ]}
        onDone={jest.fn()}
        onContinueSetup={onContinueSetup}
        onMaybeLater={jest.fn()}
      />
    );

    expect(getByText(/Stripe still needs a few details/)).toBeTruthy();
    expect(getByText('Still needed:')).toBeTruthy();
    expect(getByText('A linked bank account or debit card')).toBeTruthy();
    expect(getByText('Your home address')).toBeTruthy();
    expect(getByText('and 2 more')).toBeTruthy();

    fireEvent.press(getByLabelText('Continue setup'));
    expect(onContinueSetup).toHaveBeenCalled();
  });

  it('keeps the generic copy when Stripe reports nothing due', () => {
    const { getByText, queryByText } = render(
      <ConnectOnboardingResult outcome="cancelled" onDone={jest.fn()} />
    );

    expect(getByText(/finish verification anytime/)).toBeTruthy();
    expect(queryByText('Still needed:')).toBeNull();
  });
});
