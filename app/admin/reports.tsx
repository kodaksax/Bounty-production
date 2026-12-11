// app/admin/reports.tsx — old link. User reports are now the Reports tab of the
// Trust & Safety queue (app/admin/trust-safety.tsx, UX-07); this screen and
// /admin/moderation were both titled "Moderation Queue".
import { Redirect } from 'expo-router';
import React from 'react';
import { ROUTES } from '../../lib/routes';

export default function AdminReportsRedirect() {
  return <Redirect href={ROUTES.ADMIN.TRUST_SAFETY_TAB('reports') as never} />;
}
