/**
 * The offer message (GitHub #1078): up to 1,000 characters with a live
 * counter, and no phone numbers, emails or links before the poster chooses
 * someone. The sheet says what to remove, keeps every character they typed,
 * and never sends a message the server would refuse.
 */
import { fireEvent, render } from '@testing-library/react-native';
import { ApplicationPitchModal } from '../../components/application-pitch-modal';
import { APPLICATION_MESSAGE_MAX_LENGTH } from '../../lib/utils/application-message-rules';

const SMALL_JOB = { amount: 20, is_for_honor: false, category: 'labor' };

function renderSheet(overrides: Partial<React.ComponentProps<typeof ApplicationPitchModal>> = {}) {
  const props = {
    visible: true,
    bounty: SMALL_JOB,
    netEarnings: 18.4,
    grossAmount: 20,
    isSubmitting: false,
    onCancel: jest.fn(),
    onSubmit: jest.fn(),
    onPitchBlocked: jest.fn(),
    ...overrides,
  };
  return { props, ...render(<ApplicationPitchModal {...props} />) };
}

describe('offer message length', () => {
  it('states the limit and the contact rule before anything is typed', () => {
    const { getByTestId } = renderSheet();
    expect(getByTestId('offer-message-rules').props.children).toBe(
      "Up to 1,000 characters. No phone numbers, emails or links until you're chosen."
    );
    expect(getByTestId('offer-message-counter').props.children).toBe('0 / 1,000');
  });

  it('counts as they type', () => {
    const { getByTestId } = renderSheet();
    fireEvent.changeText(getByTestId('offer-message-input'), 'I have done this kind of job many times.');
    expect(getByTestId('offer-message-counter').props.children).toBe('40 / 1,000');
  });

  it('sends a message of exactly 1,000 characters', () => {
    const { getByTestId, getByText, props } = renderSheet();
    const text = 'a'.repeat(APPLICATION_MESSAGE_MAX_LENGTH);
    fireEvent.changeText(getByTestId('offer-message-input'), text);
    fireEvent.press(getByText('Send offer'));
    expect(props.onSubmit).toHaveBeenCalledWith(text);
  });

  it('does not cut a longer message; it says how much to trim and does not send', () => {
    const { getByTestId, getByText, props } = renderSheet();
    const text = 'a'.repeat(APPLICATION_MESSAGE_MAX_LENGTH + 12);
    fireEvent.changeText(getByTestId('offer-message-input'), text);
    expect(getByTestId('offer-message-input').props.value).toBe(text);
    expect(getByTestId('offer-message-input').props.maxLength).toBeUndefined();
    expect(getByTestId('offer-message-error').props.children).toBe(
      'Your message is 12 characters too long. Keep it to 1,000.'
    );
    fireEvent.press(getByText('Send offer'));
    expect(props.onSubmit).not.toHaveBeenCalled();
    // Not counted as a "too short" block.
    expect(props.onPitchBlocked).not.toHaveBeenCalled();
  });
});

describe('contact details before hiring', () => {
  it.each([
    ['(443) 547-5892', 'Remove the phone number from your message.'],
    ['name@example.com', 'Remove the email address from your message.'],
    ['see www.example.com', 'Remove the website link from your message.'],
    ['example dot com', 'Remove the website link from your message.'],
  ])('%s is named and blocked, and the text stays', (text, start) => {
    const { getByTestId, getByText, props } = renderSheet();
    fireEvent.changeText(getByTestId('offer-message-input'), `Hi! ${text}`);
    expect(String(getByTestId('offer-message-error').props.children)).toContain(start);
    fireEvent.press(getByText('Send offer'));
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(getByTestId('offer-message-input').props.value).toBe(`Hi! ${text}`);
  });

  it('lets prices and measurements through', () => {
    const { getByTestId, getByText, queryByTestId, props } = renderSheet();
    const text = 'I can match the $218 repair quote and I have a 14-foot trailer.';
    fireEvent.changeText(getByTestId('offer-message-input'), text);
    expect(queryByTestId('offer-message-error')).toBeNull();
    fireEvent.press(getByText('Send offer'));
    expect(props.onSubmit).toHaveBeenCalledWith(text);
  });

  it("shows the server's reason (errorMessage) without clearing the text", () => {
    const { getByTestId, getByText, rerender, props } = renderSheet();
    fireEvent.changeText(getByTestId('offer-message-input'), 'Ready when you are');
    rerender(<ApplicationPitchModal {...props} errorMessage="Remove the website link from your message." />);
    expect(getByText('Remove the website link from your message.')).toBeTruthy();
    expect(getByTestId('offer-message-input').props.value).toBe('Ready when you are');
  });
});
