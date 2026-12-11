// app/admin/moderation.tsx — old link. Flagged listings are now the Listings tab
// of the Trust & Safety queue (app/admin/trust-safety.tsx, UX-07); this screen
// and /admin/reports were both titled "Moderation Queue". The listing review
// itself stays at /admin/moderation/<id>.
import { Redirect } from 'expo-router';
import React from 'react';
import { ROUTES } from '../../lib/routes';

export default function AdminModerationRedirect() {
  return <Redirect href={ROUTES.ADMIN.TRUST_SAFETY_TAB('listings') as never} />;
}
