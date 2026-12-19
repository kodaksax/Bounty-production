import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { Alert } from 'react-native';
import { chatContactAllowed } from '../lib/services/chat-contact-service';
import { messagingStrings } from '../lib/strings/messaging';
import { trustSafetyStrings } from '../lib/strings/trust-safety';
import { chatSendKinds, describeChatContactBlock, isContactOnly } from '../lib/utils/chat-contact-rules';
import { detectOffPlatformRisk } from '../lib/utils/off-platform-risk';

/** Capture a send's screen lifetime before awaiting, including benign messages. */
export function useChatSendScope(scopeId?: string) {
  const scope = useRef({ active: false });
  useLayoutEffect(() => {
    const current = { active: true };
    scope.current = current;
    return () => { current.active = false; };
  }, [scopeId]);
  return useCallback(() => {
    const captured = scope.current;
    return () => captured.active;
  }, []);
}

/**
 * Runs before any draft, reply, attachment, or send state is changed.
 *
 * 1. Phone number, email address, link or a staged photo/file, and the
 *    server says this chat isn't unlocked (no hired job with money held):
 *    blocked, with only "Edit".
 * 2. Otherwise the advisory warning (payment requests, and contact details
 *    when the server couldn't be asked): "Edit / Send anyway".
 *
 * `scopeId` resets a pending prompt when the screen changes; `conversationId`
 * is the chat to ask about (defaults to `scopeId`).
 */
export function useChatSendProtection(scopeId?: string, conversationId?: string) {
  const chatId = conversationId ?? scopeId;
  const pending = useRef<((approved: boolean) => void) | null>(null);
  useEffect(() => () => {
    pending.current?.(false);
    pending.current = null;
  }, [scopeId]);

  return useCallback(async (text: string, options?: { hasAttachment?: boolean }): Promise<boolean> => {
    if (pending.current) return false;

    let contactUnlocked = false;
    const kinds = chatSendKinds(text, options?.hasAttachment === true);
    if (kinds.length > 0 && chatId) {
      // Hold the slot while asking, so a double tap can't start a second send.
      const holder = () => {};
      pending.current = holder;
      const allowed = await chatContactAllowed(chatId);
      if (pending.current !== holder) return false; // screen changed meanwhile
      pending.current = null;
      if (allowed === false) {
        return new Promise<boolean>(resolve => {
          const finish = (approved: boolean) => {
            if (pending.current !== finish) return;
            pending.current = null;
            resolve(approved);
          };
          pending.current = finish;
          Alert.alert(
            isContactOnly(kinds) ? messagingStrings.contactBlockedTitle : messagingStrings.sharingBlockedTitle,
            describeChatContactBlock(kinds),
            [{ text: messagingStrings.edit, style: 'cancel', onPress: () => finish(false) }],
            { cancelable: true, onDismiss: () => finish(false) },
          );
        });
      }
      contactUnlocked = allowed === true;
    }

    const risk = detectOffPlatformRisk(text);
    if (!risk || (risk === 'contact' && contactUnlocked)) return true;
    return new Promise<boolean>(resolve => {
      const finish = (approved: boolean) => {
        if (pending.current !== finish) return;
        pending.current = null;
        resolve(approved);
      };
      pending.current = finish;
      Alert.alert(
        messagingStrings.confirmTitle,
        risk === 'payment' ? trustSafetyStrings.paymentRequest : trustSafetyStrings.contactRequest,
        [
          { text: messagingStrings.edit, style: 'cancel', onPress: () => finish(false) },
          { text: messagingStrings.sendAnyway, onPress: () => finish(true) },
        ],
        { cancelable: true, onDismiss: () => finish(false) },
      );
    });
  }, [chatId]);
}
