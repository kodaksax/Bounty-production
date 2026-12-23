/**
 * Side-effect module: on web, replaces react-native-web's no-op `Alert.alert`
 * with the browser-dialog version in web-alert.ts (#1245). Imported once, at
 * the top of app/_layout.tsx. Does nothing on iOS and Android, where the
 * native Alert already works.
 */
import { Alert, Platform } from 'react-native';
import { webAlert, type WebAlertButton } from './web-alert';

export function installWebAlert(
  os: string = Platform.OS,
  target: { alert: (...args: any[]) => void } = Alert as unknown as { alert: (...args: any[]) => void },
  dialogs: () => { alert?: (m?: string) => void; confirm?: (m?: string) => boolean } | undefined = () =>
    typeof window === 'undefined' ? undefined : window
): boolean {
  if (os !== 'web') return false;
  target.alert = (title: string, message?: string, buttons?: WebAlertButton[]) =>
    webAlert(dialogs(), title, message, buttons);
  return true;
}

installWebAlert();
