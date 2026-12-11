// app/admin/bounty/[id]/requests.tsx — kept so old links still work.
//
// Offers (bounty_requests) moved into the bounty case file's "offers" tab
// (app/admin/bounty/[id]/index.tsx). This route only redirects there.
import { Redirect, useLocalSearchParams } from 'expo-router';
import React from 'react';
import { ROUTES } from '../../../../lib/routes';

export default function AdminBountyRequestsRedirect() {
  const { id } = useLocalSearchParams<{ id: string }>();
  if (!id) return <Redirect href={ROUTES.ADMIN.BOUNTIES as never} />;
  return <Redirect href={`${ROUTES.ADMIN.BOUNTY_DETAIL(id)}?tab=offers` as never} />;
}
