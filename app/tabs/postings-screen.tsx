import { Redirect } from 'expo-router';
import { bountyAppTabPath } from '../../lib/navigation/bounty-app-tab';

/**
 * Old links only. This was the combined Work / Posts / Requests / New screen;
 * posting is the Post tab's now and the rest is My jobs. It stayed reachable
 * from two prompts, which dropped people into an older app with no tab bar
 * (#1176).
 */
export default function OldPostingsRoute() {
  return <Redirect href={bountyAppTabPath('postings') as never} />;
}
