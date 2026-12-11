// app/admin/bounty/[id]/completions.tsx — kept so old links still work.
//
// Completion submissions moved into the bounty case file's "work" tab
// (app/admin/bounty/[id]/index.tsx). This route only redirects there.
import { Redirect, useLocalSearchParams } from 'expo-router';
import React from 'react';
import { ROUTES } from '../../../../lib/routes';

export default function AdminBountyCompletionsRedirect() {
  const { id } = useLocalSearchParams<{ id: string }>();
  if (!id) return <Redirect href={ROUTES.ADMIN.BOUNTIES as never} />;
  return <Redirect href={`${ROUTES.ADMIN.BOUNTY_DETAIL(id)}?tab=work` as never} />;
}
