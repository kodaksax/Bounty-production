import { act, renderHook } from '@testing-library/react-native';
import { Alert } from 'react-native';
import { useChatSendProtection } from '../../../hooks/use-chat-send-protection';
import { trustSafetyStrings } from '../../../lib/strings/trust-safety';
import { chatContactAllowed } from '../../../lib/services/chat-contact-service';

jest.mock('../../../lib/services/chat-contact-service', () => ({
  chatContactAllowed: jest.fn(),
}));
const allowed = chatContactAllowed as jest.Mock;

describe('chat pre-send confirmation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    allowed.mockResolvedValue('unknown');
  });
  afterEach(() => jest.restoreAllMocks());

  it('passes ordinary messages without confirmation', async () => {
    const { result } = renderHook(() => useChatSendProtection('a'));
    expect(await result.current('Here is my portfolio https://example.com')).toBe(true);
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it.each([
    ['Pay me via Venmo', trustSafetyStrings.paymentRequest],
    ['Text me', trustSafetyStrings.contactRequest],
  ])('offers accessible native Edit and Send anyway choices for %s', async (text, copy) => {
    const { result } = renderHook(() => useChatSendProtection('a'));
    let decision!: Promise<boolean>;
    act(() => { decision = result.current(text); });
    const [, message, buttons] = (Alert.alert as jest.Mock).mock.calls[0];
    expect(message).toBe(copy);
    expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Edit', 'Send anyway']);
    await act(async () => { buttons[0].onPress(); expect(await decision).toBe(false); });
    act(() => { decision = result.current(text); });
    await act(async () => {
      (Alert.alert as jest.Mock).mock.calls[1][2][1].onPress();
      expect(await decision).toBe(true);
    });
  });

  it('cancels on native dismissal, ignores repeated taps, and accepts only once', async () => {
    const { result } = renderHook(() => useChatSendProtection('a'));
    const decision = result.current('Pay via Zelle');
    expect(await result.current('Pay via Zelle')).toBe(false);
    expect(Alert.alert).toHaveBeenCalledTimes(1);
    const call = (Alert.alert as jest.Mock).mock.calls[0];
    call[3].onDismiss();
    call[2][1].onPress();
    expect(await decision).toBe(false);
  });

  it('cancels stale confirmations when the conversation changes or unmounts', async () => {
    const { result, rerender, unmount } = renderHook(({ id }: { id: string }) => useChatSendProtection(id),
      { initialProps: { id: 'a' } });
    const decision = result.current('Text me');
    rerender({ id: 'b' });
    (Alert.alert as jest.Mock).mock.calls[0][2][1].onPress();
    expect(await decision).toBe(false);
    const next = result.current('Text me');
    unmount();
    expect(await next).toBe(false);
  });

  describe('phone numbers and email addresses before money is held', () => {
    it.each([
      'call me at 415-555-0123',
      'my email is sam@gmail.com',
      'sam at gmail dot com',
      'four one five 5 five 5 0 one two three',
    ])('blocks %s with only an Edit button when the chat is not unlocked', async (text) => {
      allowed.mockResolvedValue(false);
      const { result } = renderHook(() => useChatSendProtection('a'));
      let decision!: Promise<boolean>;
      await act(async () => { decision = result.current(text); await Promise.resolve(); });
      expect(allowed).toHaveBeenCalledWith('a');
      const [title, message, buttons] = (Alert.alert as jest.Mock).mock.calls[0];
      expect(title).toBe("Contact details can’t be sent yet");
      expect(message).toMatch(/^Remove the (phone number|email address)/);
      expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Edit']);
      await act(async () => { buttons[0].onPress(); expect(await decision).toBe(false); });
    });

    it('sends without any prompt once the job is hired and its money is held', async () => {
      allowed.mockResolvedValue(true);
      const { result } = renderHook(() => useChatSendProtection('a'));
      expect(await result.current('text me on 415 555 0123')).toBe(true);
      expect(Alert.alert).not.toHaveBeenCalled();
    });

    it('still warns about payment requests when contact is unlocked', async () => {
      allowed.mockResolvedValue(true);
      const { result } = renderHook(() => useChatSendProtection('a'));
      let decision!: Promise<boolean>;
      await act(async () => { decision = result.current('pay me on venmo, 415 555 0123'); await Promise.resolve(); });
      const [, message, buttons] = (Alert.alert as jest.Mock).mock.calls[0];
      expect(message).toBe(trustSafetyStrings.paymentRequest);
      await act(async () => { buttons[0].onPress(); expect(await decision).toBe(false); });
    });

    it('falls back to the warning when the server cannot be asked', async () => {
      allowed.mockResolvedValue('unknown');
      const { result } = renderHook(() => useChatSendProtection('a'));
      let decision!: Promise<boolean>;
      await act(async () => { decision = result.current('email sam@gmail.com'); await Promise.resolve(); });
      const [, , buttons] = (Alert.alert as jest.Mock).mock.calls[0];
      expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Edit', 'Send anyway']);
      await act(async () => { buttons[1].onPress(); expect(await decision).toBe(true); });
    });

    it('asks about the conversation id when it differs from the scope id', async () => {
      allowed.mockResolvedValue(true);
      const { result } = renderHook(() => useChatSendProtection('notification-1', 'conv-9'));
      expect(await result.current('sam@gmail.com')).toBe(true);
      expect(allowed).toHaveBeenCalledWith('conv-9');
    });

    it('does not ask the server about Bounty support contact details', async () => {
      const { result } = renderHook(() => useChatSendProtection('a'));
      await result.current('You can reach support@bountyfinder.app or +1 (949) 370-0909');
      expect(allowed).not.toHaveBeenCalled();
    });

    it('drops the send if the screen changes while the server is asked', async () => {
      let resolveAllowed!: (v: boolean) => void;
      allowed.mockReturnValue(new Promise<boolean>(r => { resolveAllowed = r; }));
      const { result, rerender } = renderHook(({ id }: { id: string }) => useChatSendProtection(id),
        { initialProps: { id: 'a' } });
      const decision = result.current('sam@gmail.com');
      expect(await result.current('hello')).toBe(false); // second tap while asking
      rerender({ id: 'b' });
      resolveAllowed(true);
      expect(await decision).toBe(false);
    });
  });
});
