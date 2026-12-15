// app/admin/disputes/index.tsx — disputes for one person (?userId=, from the
// user page). With no person, the dispute queue is the Disputes tab of the
// Trust & Safety queue (UX-07), so this redirects there.
import { Redirect, useLocalSearchParams } from 'expo-router';
import React from 'react';
import { DisputesQueue } from '../../../components/admin/trust-safety/DisputesQueue';
import { ROUTES } from '../../../lib/routes';

export default function AdminDisputesRoute() {
  const params = useLocalSearchParams<{ userId?: string }>();
  if (typeof params.userId === 'string' && params.userId) return <DisputesQueue />;
  return <Redirect href={ROUTES.ADMIN.TRUST_SAFETY_TAB('disputes') as never} />;
}
