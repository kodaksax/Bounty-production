// app/admin/bounty/[id]/timeline.tsx — kept so old links still work.
//
// Lifecycle timeline moved into the bounty case file's "timeline" tab
// (app/admin/bounty/[id]/index.tsx). This route only redirects there.
import { Redirect, useLocalSearchParams } from 'expo-router';
import React from 'react';
import { ROUTES } from '../../../../lib/routes';

export default function AdminBountyTimelineRedirect() {
  const { id } = useLocalSearchParams<{ id: string }>();
  if (!id) return <Redirect href={ROUTES.ADMIN.BOUNTIES as never} />;
  return <Redirect href={`${ROUTES.ADMIN.BOUNTY_DETAIL(id)}?tab=timeline` as never} />;
}
