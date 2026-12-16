/**
 * What the app says the moment someone applies to the viewer's bounty, or the
 * viewer is chosen for one. Pure: the provider
 * (providers/application-alerts-provider.tsx) reads the records and decides
 * when, the banner (components/applications/application-alert-banner.tsx)
 * draws it.
 *
 * Every item here comes from a saved `bounty_requests` row and is keyed by its
 * id, so a repeated event, a reconnect or a restart can't announce it twice.
 */
import { bountyAppTabPath } from '../navigation/bounty-app-tab';

/** A pending application on one of the viewer's open bounties. */
export interface PendingApplication {
  id: string;
  bountyId: string;
  bountyTitle: string | null;
  hunterId: string | null;
  createdAt: string;
  /** The poster has already written to this person, so it isn't news. */
  answered: boolean;
}

/** The viewer's own application that a poster just accepted. */
export interface ChosenApplication {
  id: string;
  bountyId: string;
  bountyTitle: string | null;
  posterId: string | null;
}

/** One person to show in a banner. */
export interface AlertItem {
  id: string;
  bountyId: string;
  bountyTitle: string | null;
  /** Null when the profile has no usable name. */
  name: string | null;
  avatar: string | null;
}

export type ApplicationAlert =
  | { kind: 'applications'; items: AlertItem[] }
  | { kind: 'chosen'; items: [AlertItem] };

export interface AlertContent {
  title: string;
  body: string;
  /** The bounty it is about; null when it is about several. */
  detail: string | null;
  action: string;
  path: string;
  /** Whose picture to show; null shows an icon instead. */
  person: AlertItem | null;
}

/** Applications the poster hasn't looked at or answered yet. */
export function newApplications(
  pending: readonly PendingApplication[],
  seen: ReadonlySet<string>
): PendingApplication[] {
  return pending.filter(p => !p.answered && !seen.has(p.id));
}

export function countByBounty(applications: readonly PendingApplication[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const a of applications) counts.set(a.bountyId, (counts.get(a.bountyId) ?? 0) + 1);
  return counts;
}

/**
 * Adds an alert to the ones waiting to be shown. Applications that land close
 * together join the banner already up (or waiting) rather than queueing one
 * banner each.
 */
export function enqueueAlert(
  queue: readonly ApplicationAlert[],
  next: ApplicationAlert
): ApplicationAlert[] {
  const known = new Set(queue.flatMap(a => a.items.map(i => i.id)));
  const items = next.items.filter(i => !known.has(i.id));
  if (items.length === 0) return queue as ApplicationAlert[];
  if (next.kind === 'applications') {
    const at = queue.findIndex(a => a.kind === 'applications');
    if (at >= 0) {
      const merged: ApplicationAlert = {
        kind: 'applications',
        items: [...items, ...queue[at].items],
      };
      return queue.map((a, i) => (i === at ? merged : a));
    }
    return [...queue, { kind: 'applications', items }];
  }
  return [...queue, next];
}

/**
 * Drops people who stopped being news while their banner was up or waiting:
 * looked at elsewhere, answered, or withdrawn. Returns the same array when
 * nothing changed.
 */
export function pruneAlerts(
  queue: readonly ApplicationAlert[],
  stillNew: ReadonlySet<string>
): ApplicationAlert[] {
  let changed = false;
  const kept: ApplicationAlert[] = [];
  for (const alert of queue) {
    if (alert.kind !== 'applications') {
      kept.push(alert);
      continue;
    }
    const items = alert.items.filter(i => stillNew.has(i.id));
    if (items.length === alert.items.length) {
      kept.push(alert);
      continue;
    }
    changed = true;
    if (items.length > 0) kept.push({ kind: 'applications', items });
  }
  return changed ? kept : (queue as ApplicationAlert[]);
}

/** The poster's page for one person, with everyone else who applied beside them. */
export function applicantPath(bountyId: string, requestId: string): string {
  return `/postings/${encodeURIComponent(bountyId)}?person=${encodeURIComponent(requestId)}`;
}

function whoIsInterested(items: readonly AlertItem[]): string {
  const first = items[0].name ?? 'Someone';
  if (items.length === 1) return `${first} is interested in your bounty.`;
  if (items.length === 2 && items[0].name && items[1].name) {
    return `${first} and ${items[1].name} are interested in your bounty.`;
  }
  const others = items.length - 1;
  return `${first} and ${others} ${others === 1 ? 'other' : 'others'} are interested in your bounty.`;
}

export function alertContent(alert: ApplicationAlert): AlertContent {
  const newest = alert.items[0];
  if (alert.kind === 'chosen') {
    return {
      title: 'You got the job',
      body: `${newest.name ?? 'The poster'} chose you.`,
      detail: newest.bountyTitle,
      action: 'Open',
      path: `/in-progress/${encodeURIComponent(newest.bountyId)}/hunter`,
      person: newest,
    };
  }
  const { items } = alert;
  const title = items.length === 1 ? 'New application' : `${items.length} new applications`;
  const bounties = new Set(items.map(i => i.bountyId));
  if (bounties.size > 1) {
    return {
      title,
      body: `On ${bounties.size} of your bounties.`,
      detail: null,
      action: 'Review',
      path: bountyAppTabPath('messages', 'requests'),
      person: null,
    };
  }
  return {
    title,
    body: whoIsInterested(items),
    detail: newest.bountyTitle,
    action: 'Review',
    path: applicantPath(newest.bountyId, newest.id),
    person: newest,
  };
}
