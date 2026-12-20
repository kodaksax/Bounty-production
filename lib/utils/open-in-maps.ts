import { Linking, Platform } from 'react-native';

/** The links to try for an address, best first. */
export function mapSearchUrls(address: string, os: string = Platform.OS): string[] {
  const q = encodeURIComponent(address);
  const web = `https://www.google.com/maps/search/?api=1&query=${q}`;
  // Apple's own link: the Maps app, or its website when the app was deleted.
  if (os === 'ios') return [`https://maps.apple.com/?q=${q}`, web];
  // geo: offers whichever maps apps the phone has, and fails when it has none.
  if (os === 'android') return [`geo:0,0?q=${q}`, web];
  return [web];
}

/** Opens an address in the phone's maps app. False when nothing could open it. */
export async function openInMaps(address: string): Promise<boolean> {
  for (const url of mapSearchUrls(address)) {
    try {
      await Linking.openURL(url);
      return true;
    } catch {
      // Nothing on this phone takes this link; the next one is a plain web page.
    }
  }
  return false;
}
