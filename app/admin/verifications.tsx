// app/admin/verifications.tsx — old link. The legacy ID review queue is now the
// ID reviews tab of the Trust & Safety queue (app/admin/trust-safety.tsx, UX-07).
import { Redirect } from 'expo-router';
import React from 'react';
import { ROUTES } from '../../lib/routes';

export default function AdminVerificationsRedirect() {
  return <Redirect href={ROUTES.ADMIN.TRUST_SAFETY_TAB('id_reviews') as never} />;
}
