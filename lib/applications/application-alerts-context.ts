/**
 * Who has applied and not been looked at yet, for anything that shows it: the
 * My jobs badge, the poster's card on Home, "Who offered" and the banner.
 * Filled by providers/application-alerts-provider.tsx; kept apart from it so a
 * card doesn't import the services behind it.
 */
import { createContext, useContext } from 'react';
import type { ApplicationAlert } from './application-alerts';

export interface ApplicationAlertsValue {
  /** Applications the viewer hasn't looked at yet, across their open bounties. */
  newCount: number;
  newIds: ReadonlySet<string>;
  /** Everyone waiting for an answer, by bounty id. */
  applicantsByBounty: ReadonlyMap<string, number>;
  newByBounty: ReadonlyMap<string, number>;
  /** The banner to show now. */
  alert: ApplicationAlert | null;
  dismissAlert: () => void;
}

// A default rather than a throw: the cards that read this also render in
// places with no provider, where "nobody new" is the right answer.
export const ApplicationAlertsContext = createContext<ApplicationAlertsValue>({
  newCount: 0,
  newIds: new Set(),
  applicantsByBounty: new Map(),
  newByBounty: new Map(),
  alert: null,
  dismissAlert: () => {},
});

export const useApplicationAlerts = () => useContext(ApplicationAlertsContext);
