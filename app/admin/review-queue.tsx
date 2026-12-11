// app/admin/review-queue.tsx — old link. The Review Queue is now a filter of
// Today (OPS-01); its per-item actions live at /admin/review-actions.
import { Redirect } from 'expo-router';
import React from 'react';
import { ROUTES } from '../../lib/routes';

export default function AdminReviewQueueRedirect() {
  return <Redirect href={ROUTES.ADMIN.TODAY_FILTERED('review') as never} />;
}
