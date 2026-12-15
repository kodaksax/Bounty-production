// app/admin/trust-safety.tsx — one Trust & Safety queue (UX-07).
//
// Replaces two screens that were both titled "Moderation Queue" (flagged
// listings at /admin/moderation and user reports at /admin/reports), and
// gathers the dispute list and the legacy ID review queue next to them. Each
// source is a tab; the old URLs redirect to their tab, so links from Today,
// the dashboard and notifications keep working.
//
//   Listings    detection-flagged listings      admin_moderation_* RPCs
//   Reports     reports people filed            admin_decide_report (who, when, why)
//   Disputes    open disputes                    dispute-service
//   ID reviews  legacy ID uploads left to clear  admin-verifications-list / admin-review-id
import { MaterialIcons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useState } from 'react';
import { TouchableOpacity, View } from 'react-native';
import { AdminHeader } from '../../components/admin/AdminHeader';
import { AdminFilterChips, AdminScreen } from '../../components/admin/AdminUI';
import { DisputesQueue } from '../../components/admin/trust-safety/DisputesQueue';
import { IdReviewsQueue } from '../../components/admin/trust-safety/IdReviewsQueue';
import { ListingsQueue } from '../../components/admin/trust-safety/ListingsQueue';
import { ReportsQueue } from '../../components/admin/trust-safety/ReportsQueue';
import { useAppTheme } from '../../hooks/use-app-theme';
import { ROUTES } from '../../lib/routes';

export type TrustSafetyTab = 'listings' | 'reports' | 'disputes' | 'id_reviews';
export const TRUST_SAFETY_TABS: readonly TrustSafetyTab[] = ['listings', 'reports', 'disputes', 'id_reviews'];
const TAB_LABEL: Record<TrustSafetyTab, string> = {
  listings: 'Listings',
  reports: 'Reports',
  disputes: 'Disputes',
  id_reviews: 'ID reviews',
};
const TAB_SUBTITLE: Record<TrustSafetyTab, string> = {
  listings: 'Listings detection flagged for a look',
  reports: 'Reports people filed about jobs, profiles and messages',
  disputes: 'Disputes between posters and helpers',
  id_reviews: 'Old ID uploads still waiting for a decision',
};

export function parseTrustSafetyTab(value: unknown): TrustSafetyTab {
  return (TRUST_SAFETY_TABS as readonly string[]).includes(String(value)) ? (value as TrustSafetyTab) : 'listings';
}

export default function AdminTrustSafetyScreen() {
  const { theme } = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ tab?: string }>();
  const [tab, setTab] = useState<TrustSafetyTab>(parseTrustSafetyTab(params.tab));

  const choose = (next: TrustSafetyTab) => {
    setTab(next);
    // Keep the URL in step so back/forward and shared links land on the same tab.
    (router as unknown as { setParams?: (p: Record<string, string>) => void }).setParams?.({ tab: next });
  };

  return (
    <AdminScreen>
      <AdminHeader
        title="Trust & Safety"
        subtitle={TAB_SUBTITLE[tab]}
        backFallback={ROUTES.ADMIN.INDEX}
        actions={
          <TouchableOpacity
            onPress={() => router.push(ROUTES.ADMIN.AUDIT_LOGS as never)}
            accessibilityRole="button"
            accessibilityLabel="Open the Audit Log"
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <MaterialIcons name="history" size={22} color={theme.primary} />
          </TouchableOpacity>
        }
      />
      <View style={{ paddingTop: 8 }}>
        <AdminFilterChips<TrustSafetyTab>
          options={TRUST_SAFETY_TABS}
          value={tab}
          onChange={choose}
          labelFor={(t) => TAB_LABEL[t]}
        />
      </View>
      <View style={{ flex: 1 }}>
        {tab === 'listings' ? (
          <ListingsQueue />
        ) : tab === 'reports' ? (
          <ReportsQueue />
        ) : tab === 'disputes' ? (
          <DisputesQueue embedded />
        ) : (
          <IdReviewsQueue />
        )}
      </View>
    </AdminScreen>
  );
}
