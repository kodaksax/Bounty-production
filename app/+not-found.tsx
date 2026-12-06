/**
 * Unmatched routes: an old or mistyped link. Without this file expo-router
 * shows its default page, which prints the raw URL and a sitemap of every
 * route in the app. This sends people somewhere useful instead.
 */
import { useRouter } from 'expo-router';
import React from 'react';

import { NotFoundScreen } from '../components/not-found-screen';

export default function UnmatchedRoute() {
  const router = useRouter();
  return (
    <NotFoundScreen
      title="This page doesn't exist"
      message="The link may be old or mistyped. Nothing about your account or jobs has changed."
      icon="search-off"
      actionText="Go to Bounty"
      onAction={() => router.replace('/')}
    />
  );
}
