import { useRouter } from 'expo-router';
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useAuthContext } from '../hooks/use-auth-context';
import { bountyService } from 'lib/services/bounty-service';
import type { Bounty } from 'lib/services/database.types';
import { formatPublicLocation } from 'lib/utils/public-location';
import { BountyRowsSkeleton } from './ui/skeleton-loaders';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';
import type { AppTheme } from '../lib/themes/types';
import { BountyCompactItem } from './bounty-compact-item';

const VISIBLE_LIMIT = 5;
// Only bounties still visibly "posted" — excludes archived/deleted/cancelled/
// cancellation_requested so an admin-removed listing never resurfaces here.
// See supabase/migrations/20260905000000_profile_overhaul_banner_and_stats.sql.
const POSTED_STATUSES = ['open', 'in_progress', 'completed'];

interface ProfileBountyHistorySectionProps {
  userId?: string;
  isOwnProfile?: boolean;
}

export function ProfileBountyHistorySection({
  userId,
  isOwnProfile = false,
}: ProfileBountyHistorySectionProps) {
  const { theme } = useAppThemeContext();
  const styles = makeStyles(theme);
  const [bounties, setBounties] = useState<Bounty[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  // Ownership is decided by the signed-in user's id against the bounty's
  // poster id, never by isOwnProfile or a display name. /postings/[bountyId]
  // re-checks it and redirects anyone else, so this only picks the screen.
  const { session } = useAuthContext();
  const currentUserId = session?.user?.id ?? null;

  useEffect(() => {
    let cancelled = false;
    if (!userId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    bountyService
      .getByUserId(userId, {
        statuses: POSTED_STATUSES,
        limit: VISIBLE_LIMIT,
        // "Hasn't posted any bounties yet" is a claim about a person: only a
        // read that worked may make it.
        throwOnError: true,
      })
      .then((result) => {
        if (!cancelled) setBounties(result);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load bounty history');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  if (!userId) return null;

  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>Bounties Posted</Text>
      {loading ? (
        <BountyRowsSkeleton count={2} />
      ) : error ? (
        <View style={styles.emptyBox}>
          <Text style={styles.emptyText}>Couldn&apos;t load bounty history. Pull to refresh.</Text>
        </View>
      ) : bounties.length === 0 ? (
        <View style={styles.emptyBox}>
          <Text style={styles.emptyText}>
            {isOwnProfile
              ? 'Your posted bounties will appear here.'
              : "Hasn't posted any bounties yet."}
          </Text>
        </View>
      ) : (
        bounties.map((bounty) => {
          const posterId = bounty.poster_id || bounty.user_id;
          const isMine = !!currentUserId && !!posterId && String(posterId) === String(currentUserId);
          return (
            <BountyCompactItem
              key={String(bounty.id)}
              id={bounty.id}
              title={bounty.title}
              username={bounty.username}
              price={bounty.amount}
              distance={bounty.distance ?? null}
              location={formatPublicLocation(bounty) ?? undefined}
              isForHonor={bounty.is_for_honor}
              user_id={bounty.poster_id || bounty.user_id}
              work_type={bounty.work_type}
              poster_avatar={bounty.poster_avatar}
              // Your own job opens its management screen, not the worker-facing
              // detail dialog with "Apply for Bounty".
              onPress={
                isMine
                  ? () =>
                      router.push({
                        pathname: '/postings/[bountyId]',
                        params: { bountyId: String(bounty.id) },
                      } as never)
                  : undefined
              }
            />
          );
        })
      )}
    </View>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    section: {
      marginBottom: 16,
      paddingHorizontal: 16,
    },
    sectionTitle: {
      fontSize: 14,
      fontWeight: '600',
      color: theme.text,
      marginBottom: 12,
    },
    loadingIndicator: {
      marginVertical: 16,
    },
    emptyBox: {
      padding: 16,
      borderRadius: 12,
      backgroundColor: theme.surface,
      borderWidth: 1,
      borderColor: theme.border,
    },
    emptyText: {
      fontSize: 13,
      color: theme.textSecondary,
      textAlign: 'center',
    },
  });
}
