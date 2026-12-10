import { fireEvent, render } from '@testing-library/react-native';
import { ApplicationPitchModal } from '../../components/application-pitch-modal';
import { trustSafetyStrings } from '../../lib/strings/trust-safety';

function renderApplication() {
  const onSubmit = jest.fn();
  return {
    onSubmit,
    ...render(
      <ApplicationPitchModal
        visible
        bounty={{ amount: 20, is_for_honor: false }}
        netEarnings={18}
        grossAmount={20}
        isSubmitting={false}
        onCancel={jest.fn()}
        onSubmit={onSubmit}
      />
    ),
  };
}

describe('application safety notices', () => {
  it('shows acceptance guidance without a contextual warning for normal experience', () => {
    const { getByText, getByLabelText, queryByText } = renderApplication();
    expect(getByText("Don't start until you're chosen.")).toBeTruthy();
    fireEvent.changeText(getByLabelText('Your note to the poster'), 'I have experience cleaning gardens.');
    expect(queryByText(trustSafetyStrings.profile)).toBeNull();
  });

  // A phone number, email or link is now refused outright with its own reason
  // (#1078; application-message-rules-ui.test.tsx), so the advisory covers
  // the rest, such as paying off the app.
  it.each(['Pay me using Venmo', "Let's chat on WhatsApp"])(
    'shows a contextual warning only while the pitch is flagged: %s',
    pitch => {
      const { getByLabelText, getByText, queryByText } = renderApplication();
      fireEvent.changeText(getByLabelText('Your note to the poster'), pitch);
      expect(getByText(trustSafetyStrings.profile)).toBeTruthy();
      expect(getByText("Don't start until you're chosen.")).toBeTruthy();
      fireEvent.changeText(getByLabelText('Your note to the poster'), 'I can complete the garden cleanup.');
      expect(queryByText(trustSafetyStrings.profile)).toBeNull();
    }
  );

  it('keeps the advisory warning from changing the application submission contract', () => {
    const { onSubmit, getByLabelText, getByText } = renderApplication();
    const pitch = 'Pay me using Venmo';
    fireEvent.changeText(getByLabelText('Your note to the poster'), pitch);
    // Focus-first H.2: the button is "Send offer" (no payment promised in a
    // button label); the take-home is stated in the list above it instead.
    fireEvent.press(getByText('Send offer'));
    expect(onSubmit).toHaveBeenCalledWith(pitch);
  });
});
