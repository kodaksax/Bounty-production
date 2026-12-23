/**
 * `Alert.alert` for the web build.
 *
 * react-native-web's Alert is `class Alert { static alert() {} }`: on web every
 * alert is silently dropped, and so is every button handler behind it. A
 * screen that reports success with an alert whose OK navigates away (the
 * poster's "Job taken down", for one) leaves the person on the same page with
 * no message at all (#1245, seen in Shoal's staging-web runs). The app has
 * ~400 `Alert.alert` calls, so the fix is here, once, not at each call.
 *
 * The browser's own dialogs stand in:
 * - no buttons, or one: `window.alert`, then that button's handler;
 * - one action plus a cancel: `window.confirm`; OK runs the action, Cancel the
 *   cancel button's handler;
 * - two buttons with no cancel style: the first is treated as the way out
 *   (iOS puts the dismissing choice first), the second as the action;
 * - three or more: a browser dialog can't offer that choice, so it shows the
 *   message and runs only the cancel handler. Nothing is picked for the
 *   person.
 *
 * Native builds never install this (see install-web-alert.ts).
 */

export interface WebAlertButton {
  text?: string;
  style?: 'default' | 'cancel' | 'destructive';
  onPress?: (value?: string) => void;
}

export interface BrowserDialogs {
  alert?: (message?: string) => void;
  confirm?: (message?: string) => boolean;
}

function dialogText(title: string, message?: string | null): string {
  const head = (title ?? '').trim();
  const body = (message ?? '').trim();
  if (head && body) return `${head}\n\n${body}`;
  return head || body;
}

function run(button: WebAlertButton | undefined): void {
  try {
    button?.onPress?.();
  } catch (err) {
    // A throwing handler must not take the page down with it; native Alert
    // would surface it the same way, as an uncaught error in the console.
    console.error('[web-alert] button handler failed', err);
  }
}

export function webAlert(
  dialogs: BrowserDialogs | undefined,
  title: string,
  message?: string | null,
  buttons?: readonly WebAlertButton[] | null
): void {
  const text = dialogText(title, message);
  const list = (buttons ?? []).filter(Boolean);

  if (list.length <= 1) {
    dialogs?.alert?.(text);
    run(list[0]);
    return;
  }

  const cancel = list.find(b => b.style === 'cancel');
  const actions = list.filter(b => b !== cancel);

  if (list.length === 2) {
    const wayOut = cancel ?? list[0];
    const action = cancel ? actions[0] : list[1];
    const ok = dialogs?.confirm ? dialogs.confirm(text) : false;
    run(ok ? action : wayOut);
    return;
  }

  // Three or more choices: show what was said and pick nothing.
  const choices = list.map(b => b.text).filter(Boolean).join(' / ');
  dialogs?.alert?.(choices ? `${text}\n\n(${choices}: open this in the app to choose.)` : text);
  run(cancel);
}
