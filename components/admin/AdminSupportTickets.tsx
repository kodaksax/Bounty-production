// components/admin/AdminSupportTickets.tsx
//
// A user's support conversations (PostHog Support), for the admin user page.
// Rows come from public.support_tickets (admin-only RLS): which job each was
// about and that job's status now, where it was opened, the person's role,
// platform and app version, and when the team last replied. Tapping a row
// opens the ticket in PostHog, where the conversation itself lives.
//
// Tickets that started on email, Slack or GitHub are not here: they are not
// opened through the app or website, so nothing links them to an account.
import React, { useEffect, useState } from 'react';
import { Linking, Text } from 'react-native';
import { useAppTheme } from '../../hooks/use-app-theme';
import { supabase } from '../../lib/supabase';
import { AdminLinkRow, AdminPanel, AdminSection, formatRelative } from './AdminUI';

const POSTHOG_APP = process.env.EXPO_PUBLIC_POSTHOG_APP_URL || 'https://us.posthog.com';
const POSTHOG_PROJECT_ID = process.env.EXPO_PUBLIC_POSTHOG_PROJECT_ID || '461576';

export function posthogTicketUrl(ticketId: string): string {
  return `${POSTHOG_APP}/project/${POSTHOG_PROJECT_ID}/support/tickets/${ticketId}`;
}

interface TicketRow {
  posthog_ticket_id: string;
  channel: string;
  entry_point: string;
  bounty_id: string | null;
  bounty_status_at_open: string | null;
  bounty_relation: string | null;
  user_role: string | null;
  app_platform: string | null;
  app_version: string | null;
  team_reply_count: number;
  last_customer_message_at: string | null;
  last_team_reply_at: string | null;
  created_at: string;
  bounty: { title: string | null; status: string | null } | null;
}

const ENTRY_LABEL: Record<string, string> = {
  help_center: 'Help & Support',
  job_poster: 'their job (poster)',
  job_hunter: 'a job (hunter)',
  hunter_work: 'work in progress',
  hunter_payout: 'payout',
  dispute: 'a dispute',
  cancel: 'cancellation',
  wallet: 'wallet',
  verification: 'verification',
  account_status: 'account status',
  sign_in: 'sign-in (signed out)',
  notification: 'a notification',
  web_help: 'bountyfinder.net help',
  other: 'the app',
};

/** One line for the row: where it came from, the job and its status, and whether the team has answered. */
export function describeTicket(t: TicketRow): string {
  const parts: string[] = [`From ${ENTRY_LABEL[t.entry_point] ?? t.entry_point}`];
  if (t.bounty_id) {
    const title = t.bounty?.title?.trim() || 'untitled job';
    const now = t.bounty?.status ?? 'unknown';
    const then = t.bounty_status_at_open;
    parts.push(`“${title}” (${t.bounty_relation ?? 'participant'}) · ${then && then !== now ? `${then} → ${now}` : now}`);
  }
  if (t.user_role && t.user_role !== 'unknown') parts.push(t.user_role.replace(/_/g, ' '));
  const device = [t.app_platform, t.app_version ? `v${t.app_version}` : null].filter(Boolean).join(' ');
  if (device) parts.push(device);
  parts.push(
    t.team_reply_count > 0
      ? `${t.team_reply_count} team ${t.team_reply_count === 1 ? 'reply' : 'replies'}, last ${formatRelative(t.last_team_reply_at).toLowerCase()}`
      : 'No team reply yet'
  );
  return parts.join(' · ');
}

export function AdminSupportTickets({ userId }: { userId: string }) {
  const { theme } = useAppTheme();
  const [rows, setRows] = useState<TicketRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    supabase
      .from('support_tickets')
      .select(
        'posthog_ticket_id, channel, entry_point, bounty_id, bounty_status_at_open, bounty_relation, user_role, app_platform, app_version, team_reply_count, last_customer_message_at, last_team_reply_at, created_at, bounty:bounties(title, status)'
      )
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(20)
      .then(({ data, error: e }) => {
        if (!alive) return;
        if (e) setError(e.message);
        else setRows((data as unknown as TicketRow[]) ?? []);
      });
    return () => {
      alive = false;
    };
  }, [userId]);

  return (
    <AdminSection title="Support conversations">
      <AdminPanel style={{ paddingVertical: rows && rows.length ? 0 : undefined }}>
        {error ? (
          <Text style={{ color: theme.errorText, fontSize: 13 }}>Couldn’t load support conversations: {error}</Text>
        ) : rows === null ? (
          <Text style={{ color: theme.textSecondary, fontSize: 13 }}>Loading…</Text>
        ) : rows.length === 0 ? (
          <Text style={{ color: theme.textSecondary, fontSize: 13 }}>No support conversations from the app or website.</Text>
        ) : (
          rows.map((t, i) => (
            <AdminLinkRow
              key={t.posthog_ticket_id}
              icon={t.team_reply_count > 0 ? 'mark-chat-read' : 'mark-chat-unread'}
              label={`${t.channel === 'web' ? 'Website' : 'App'} · opened ${formatRelative(t.created_at).toLowerCase()}`}
              detail={describeTicket(t)}
              onPress={() => void Linking.openURL(posthogTicketUrl(t.posthog_ticket_id))}
              last={i === rows.length - 1}
            />
          ))
        )}
      </AdminPanel>
    </AdminSection>
  );
}
