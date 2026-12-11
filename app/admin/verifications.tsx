// app/admin/verifications.tsx - Admin queue of pending ID verifications.
//
// LEGACY queue. Lists profiles where `id_verification_status = 'pending'`,
// i.e. people who uploaded ID photos under the old manual path. Stripe Identity
// replaced that path, so nothing new should arrive here; the screen exists to
// clear what is left (UX-01: 12 people had waited 118-175 days, 11 with no
// selfie, so Approve was disabled for them).
//
// Photos come as short-lived signed URLs from `admin-verifications-list`.
// Approve still goes through `admin-review-id`. "Reject legacy submission" goes
// through admin_reject_legacy_id_submission(): one transaction that marks the
// row reviewed, writes the audit row and sends the person a notice pointing to
// the in-app ID check -- the old Reject sent nobody anything.

import { MaterialIcons } from '@expo/vector-icons';
import { useAppTheme } from '../../hooks/use-app-theme';
import type { AppTheme } from '../../lib/themes/types';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Image,
  RefreshControl,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { AdminCard } from '../../components/admin/AdminCard';
import { AdminHeader } from '../../components/admin/AdminHeader';
import { errorMessage, useAdminSheet, type SheetTargetRow } from '../../components/admin/ConfirmSheet';
import { adminDataClient } from '../../lib/admin/adminDataClient';
import { supabase } from '../../lib/supabase';
import { withAlpha } from '../../lib/utils';

interface VerificationItem {
  id: string;
  username: string | null;
  display_name: string | null;
  id_submitted_at: string | null;
  selfie_submitted_at: string | null;
  id_front_url: string | null;
  id_back_url: string | null;
  selfie_url: string | null;
}

export default function AdminVerificationsScreen() {
  const { theme } = useAppTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const [items, setItems] = useState<VerificationItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actingOn, setActingOn] = useState<string | null>(null);
  const sheet = useAdminSheet();

  const loadQueue = useCallback(async () => {
    setError(null);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData?.session?.access_token;
      const { data, error: fnError } = await supabase.functions.invoke('admin-verifications-list', {
        headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
      });
      if (fnError) throw new Error(fnError.message || 'Failed to load verification queue');
      const list = (data?.items ?? []) as VerificationItem[];
      setItems(list);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load verification queue';
      setError(msg);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadQueue();
  }, [loadQueue]);

  const rejectLegacy = async (userId: string) => {
    setActingOn(userId);
    try {
      await adminDataClient.rejectLegacyIdSubmission(userId);
      // Optimistically remove from queue (the RPC is idempotent either way).
      setItems((prev) => prev.filter((i) => i.id !== userId));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Reject failed';
      Alert.alert('Action Failed', msg);
    } finally {
      setActingOn(null);
    }
  };

  const review = async (userId: string, decision: 'approved') => {
    setActingOn(userId);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData?.session?.access_token;
      const { error: fnError } = await supabase.functions.invoke('admin-review-id', {
        body: { userId, decision },
        headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
      });
      if (fnError) throw new Error(fnError.message || 'Review failed');

      // TODO: approving does not notify the user yet. (Rejecting a legacy
      // submission does, via admin_reject_legacy_id_submission.)

      // Optimistically remove from queue.
      setItems((prev) => prev.filter((i) => i.id !== userId));
      sheet.notify({ tone: 'success', title: decision === 'approved' ? 'Verification approved' : 'Verification rejected' });
    } catch (err) {
      sheet.notify({
        tone: 'error',
        title: decision === 'approved' ? "Couldn't approve" : "Couldn't reject",
        message: errorMessage(err, 'Review failed'),
      });
    } finally {
      setActingOn(null);
    }
  };

  const reviewTarget = (userId: string, label: string, becomes: string): SheetTargetRow[] => [
    { label: 'User', value: label },
    { label: 'Account', value: userId, mono: true },
    { label: 'Becomes', value: becomes, tone: becomes === 'Rejected' ? 'danger' : 'success' },
  ];

  const confirmReject = async (userId: string, label: string) => {
    const ok = await sheet.confirm({
      title: 'Reject verification?',
      body: 'They are marked as rejected and can submit again.',
      target: reviewTarget(userId, label, 'Rejected'),
      confirmLabel: 'Reject',
      destructive: true,
    });
    if (ok) await review(userId, 'rejected');
  const confirmReject = (userId: string, label: string) => {
    Alert.alert(
      'Reject legacy submission?',
      `Reject ${label}'s old ID submission? They will get a notice pointing them to the ID check in the app, and can verify there.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Reject and notify', style: 'destructive', onPress: () => rejectLegacy(userId) },
      ],
    );
  };

  const confirmApprove = async (userId: string, label: string) => {
    const ok = await sheet.confirm({
      title: 'Approve verification?',
      body: 'Only approve after the ID and selfie match.',
      target: reviewTarget(userId, label, 'Verified'),
      confirmLabel: 'Approve',
    });
    if (ok) await review(userId, 'approved');
  };

  const renderEmpty = () => (
    <View style={styles.emptyContainer}>
      <MaterialIcons name="verified-user" size={48} color={theme.textDisabled} />
      <Text style={styles.emptyText}>No legacy submissions waiting</Text>
      <Text style={styles.emptySubtext}>The queue is empty. Pull to refresh.</Text>
    </View>
  );

  const renderItem = ({ item }: { item: VerificationItem }) => {
    const label = item.display_name || item.username || item.id.slice(0, 8);
    const acting = actingOn === item.id;
    // Require both ID front and selfie to approve. `review-id` marks a
    // profile `pending` even when only the ID is uploaded, so we guard the
    // approve action here to avoid verifying a user without a selfie.
    const hasRequiredEvidence = !!item.id_front_url && !!item.selfie_url;
    const canApprove = !acting && hasRequiredEvidence;
    return (
      <AdminCard style={styles.card}>
        <View style={styles.cardHeader}>
          <View style={{ flex: 1 }}>
            <Text style={styles.userName}>{label}</Text>
            {item.username && item.display_name ? (
              <Text style={styles.userHandle}>@{item.username}</Text>
            ) : null}
            {item.id_submitted_at ? (
              <Text style={styles.submittedAt}>
                Submitted {new Date(item.id_submitted_at).toLocaleString()}
              </Text>
            ) : null}
          </View>
        </View>

        <View style={styles.imagesRow}>
          <View style={styles.imageBlock}>
            <Text style={styles.imageLabel}>ID Front</Text>
            {item.id_front_url ? (
              <Image source={{ uri: item.id_front_url }} style={styles.docImage} resizeMode="contain" />
            ) : (
              <View style={[styles.docImage, styles.missingImage]}>
                <MaterialIcons name="image-not-supported" size={24} color="rgba(255,255,255,0.4)" />
              </View>
            )}
          </View>
          <View style={styles.imageBlock}>
            <Text style={styles.imageLabel}>Selfie</Text>
            {item.selfie_url ? (
              <Image source={{ uri: item.selfie_url }} style={styles.docImage} resizeMode="contain" />
            ) : (
              <View style={[styles.docImage, styles.missingImage]}>
                <MaterialIcons name="image-not-supported" size={24} color="rgba(255,255,255,0.4)" />
              </View>
            )}
          </View>
        </View>

        {item.id_back_url && (
          <View style={styles.backRow}>
            <Text style={styles.imageLabel}>ID Back</Text>
            <Image source={{ uri: item.id_back_url }} style={styles.backImage} resizeMode="contain" />
          </View>
        )}

        {!hasRequiredEvidence && (
          <View style={styles.warningBox}>
            <MaterialIcons name="warning-amber" size={16} color={theme.warning} />
            <Text style={styles.warningText}>
              {!item.id_front_url && !item.selfie_url
                ? 'ID and selfie are missing. Reject it: they will be sent to the ID check in the app.'
                : !item.id_front_url
                  ? 'ID image is missing. Approval is disabled.'
                  : 'Selfie is missing. Approval is disabled.'}
            </Text>
          </View>
        )}

        <View style={styles.actions}>
          <TouchableOpacity
            style={[styles.actionButton, styles.rejectButton, acting && styles.disabled]}
            onPress={() => confirmReject(item.id, label)}
            disabled={acting}
            accessibilityRole="button"
            accessibilityLabel={`Reject legacy submission for ${label}`}
          >
            <MaterialIcons name="close" size={18} color={theme.error} />
            <Text style={styles.rejectText}>Reject legacy submission</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.actionButton, styles.approveButton, !canApprove && styles.disabled]}
            onPress={() => confirmApprove(item.id, label)}
            disabled={!canApprove}
            accessibilityRole="button"
            accessibilityLabel={`Approve verification for ${label}`}
            accessibilityState={{ disabled: !canApprove }}
          >
            {acting ? (
              <ActivityIndicator size="small" color='#FFFFFF' />
            ) : (
              <>
                <MaterialIcons name="check" size={18} color='#FFFFFF' />
                <Text style={styles.approveText}>Approve</Text>
              </>
            )}
          </TouchableOpacity>
        </View>
      </AdminCard>
    );
  };

  return (
    <View style={styles.container}>
      <AdminHeader title="ID Verifications (legacy)" />

      {isLoading ? (
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color={theme.primary} />
          <Text style={styles.loadingText}>Loading queue…</Text>
        </View>
      ) : (
        <FlatList
          data={items}
          keyExtractor={(item) => item.id}
          renderItem={renderItem}
          contentContainerStyle={styles.scrollContent}
          refreshControl={<RefreshControl refreshing={false} onRefresh={loadQueue} tintColor={theme.primary} />}
          ListHeaderComponent={
            error ? (
              <View style={styles.errorBox}>
                <MaterialIcons name="error-outline" size={20} color={theme.error} />
                <Text style={styles.errorText}>{error}</Text>
                <TouchableOpacity onPress={loadQueue}>
                  <Text style={styles.retryText}>Retry</Text>
                </TouchableOpacity>
              </View>
            ) : null
          }
          ListEmptyComponent={!error ? renderEmpty : null}
          initialNumToRender={4}
          maxToRenderPerBatch={4}
          windowSize={5}
          removeClippedSubviews
        />
      )}
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: theme.background,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 100,
    gap: 16,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 12,
  },
  loadingText: {
    color: theme.textSecondary,
    fontSize: 14,
  },
  emptyContainer: {
    alignItems: 'center',
    paddingVertical: 64,
    gap: 8,
  },
  emptyText: {
    color: theme.text,
    fontSize: 16,
    fontWeight: '600',
  },
  emptySubtext: {
    color: theme.textDisabled,
    fontSize: 13,
  },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: 'rgba(127,29,29,0.6)',
    borderRadius: 10,
    padding: 12,
    borderWidth: 1,
    borderColor: 'rgba(252,165,165,0.3)',
  },
  errorText: {
    flex: 1,
    color: theme.error,
    fontSize: 13,
  },
  retryText: {
    color: theme.error,
    fontWeight: '600',
  },
  card: {
    gap: 12,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  userName: {
    color: theme.text,
    fontSize: 16,
    fontWeight: '700',
  },
  userHandle: {
    color: theme.textSecondary,
    fontSize: 13,
    marginTop: 2,
  },
  submittedAt: {
    color: theme.textDisabled,
    fontSize: 12,
    marginTop: 4,
  },
  imagesRow: {
    flexDirection: 'row',
    gap: 12,
  },
  imageBlock: {
    flex: 1,
    gap: 6,
  },
  imageLabel: {
    color: theme.textSecondary,
    fontSize: 12,
    fontWeight: '600',
  },
  docImage: {
    width: '100%',
    aspectRatio: 1,
    borderRadius: 8,
    backgroundColor: 'rgba(0,0,0,0.3)',
  },
  missingImage: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  backRow: {
    gap: 6,
  },
  backImage: {
    width: '100%',
    height: 160,
    borderRadius: 8,
    backgroundColor: 'rgba(0,0,0,0.3)',
  },
  warningBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: 'rgba(120,53,15,0.4)',
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderColor: withAlpha(theme.warning, 0.3),
  },
  warningText: {
    flex: 1,
    color: theme.warning,
    fontSize: 12,
    lineHeight: 16,
  },
  actions: {
    flexDirection: 'row',
    gap: 12,
  },
  actionButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: 999,
    gap: 6,
  },
  rejectButton: {
    backgroundColor: 'rgba(127,29,29,0.4)',
    borderWidth: 1,
    borderColor: 'rgba(252,165,165,0.4)',
  },
  rejectText: {
    color: theme.error,
    fontWeight: '600',
  },
  approveButton: {
    backgroundColor: theme.primaryLight,
  },
  approveText: {
    color: '#FFFFFF',
    fontWeight: '700',
  },
  disabled: {
    opacity: 0.6,
  },
});
