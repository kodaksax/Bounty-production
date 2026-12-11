/** Plain words for `profiles.stripe_identity_status` on the admin user screens. */
export function identityState(status?: string): {
  label: string;
  tone: 'success' | 'warning' | 'info' | 'neutral';
} {
  switch (status) {
    case 'verified':
      return { label: 'ID check: verified', tone: 'success' };
    case 'processing':
      return { label: 'ID check: processing', tone: 'info' };
    case 'requires_input':
      return { label: 'ID check: needs input', tone: 'warning' };
    case 'canceled':
      return { label: 'ID check: canceled', tone: 'neutral' };
    case 'unstarted':
      return { label: 'ID check: not started', tone: 'neutral' };
    default:
      return { label: "Couldn't check ID status", tone: 'neutral' };
  }
}
