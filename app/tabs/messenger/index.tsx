import { Redirect } from 'expo-router';
import { ROUTES } from '../../../lib/routes';

/**
 * Old links, and web addresses shortened from a conversation's. The inbox is
 * /tabs/messenger-screen; this was a second one, all green, with text nobody
 * could read (#1204).
 */
export default function OldMessengerRoute() {
  return <Redirect href={ROUTES.TABS.MESSENGER as never} />;
}
