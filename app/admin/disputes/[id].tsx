// app/admin/disputes/[id].tsx - Admin dispute detail and resolution screen
import { MaterialIcons } from '@expo/vector-icons';
import { useAppTheme } from '../../../hooks/use-app-theme';
import type { AppTheme } from '../../../lib/themes/types';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
    ActivityIndicator,
    StyleSheet,
    Text,
    TextInput,
    TouchableOpacity,
    View,
} from 'react-native';
import { AdminCard } from '../../../components/admin/AdminCard';
import { AdminHeader } from '../../../components/admin/AdminHeader';
import { AdminStatusBadge } from '../../../components/admin/AdminStatusBadge';
import {
  errorMessage,
  useAdminSheet,
  type AdminNoticeTone,
  type SheetTargetRow,
} from '../../../components/admin/ConfirmSheet';
import { EvidenceContent } from '../../../components/disputes/evidence-content';
import { ROUTES } from '../../../lib/routes';
import { calculateHunterEarnings, PLATFORM_FEE_PERCENT } from '../../../lib/constants/fees';
import { useAdmin } from '../../../lib/admin-context';
import { bountyService } from '../../../lib/services/bounty-service';
import { cancellationService } from '../../../lib/services/cancellation-service';
import type { Bounty } from '../../../lib/services/database.types';
import { disputeService, type DisputeSettlement } from '../../../lib/services/dispute-service';
import type { BountyCancellation, BountyDispute, DisputeEvidence } from '../../../lib/types';
import { getDisputeStatusColor, getDisputeStatusIcon } from '../../../lib/utils/dispute-helpers';
import { KeyboardAwareScrollView } from '../../../components/ui/keyboard-avoiding';
import { AdminLoading } from '../../../components/admin/AdminUI';

/**
 * Admin-facing copy for what happened to the money. Never claims funds moved
 * unless the settlement step says so.
 */
function describeSettlement(
  settlement: DisputeSettlement,
  winner: 'hunter' | 'poster'
): { title: string; message: string } {
  return describeSettlementCopy(settlement, winner);
}

/** How loudly to report a settlement: a failed or unconfirmed one must not auto-dismiss. */
function settlementTone(settlement: DisputeSettlement): AdminNoticeTone {
  switch (settlement.status) {
    case 'released':
    case 'refunded':
      return 'success';
    case 'already_settled':
    case 'not_applicable':
    case 'nothing_held':
    case 'canceled':
      return 'info';
    case 'pending_confirmation':
      return 'warning';
    case 'failed':
    case 'unknown':
    default:
      return 'error';
  }
}

function describeSettlementCopy(
  settlement: DisputeSettlement,
  winner: 'hunter' | 'poster'
): { title: string; message: string } {
  switch (settlement.status) {
    case 'released':
      return { title: 'Resolved and paid', message: 'The escrow was released to the helper.' };
    case 'refunded':
      return { title: 'Resolved and refunded', message: 'The escrow was refunded to the poster.' };
    case 'already_settled':
      return {
        title: 'Already settled',
        message: 'A release or refund for this bounty was already recorded, so nothing moved again.',
      };
    case 'pending_confirmation':
      return {
        title: 'Awaiting Stripe confirmation',
        message: settlement.detail ?? 'The transfer was requested but is not confirmed yet. Wait for Stripe confirmation before taking another action.',
      };
    case 'canceled':
      return {
        title: 'Payment authorization canceled',
        message: settlement.detail ?? 'The payment authorization was canceled before capture; no refund was needed.',
      };
    case 'not_applicable':
      return { title: 'Resolved', message: 'There was no escrow to settle for this bounty.' };
    case 'nothing_held':
      return {
        title: 'Resolved, nothing moved',
        message: settlement.detail ?? 'No escrow record was found, so no money moved.',
      };
    case 'failed':
      return {
        title: 'Decision saved, money NOT moved',
        message:
          `The dispute is recorded as decided for the ${winner === 'hunter' ? 'helper' : 'poster'}, but the ${winner === 'hunter' ? 'release' : 'refund'} was rejected before money moved.

${settlement.detail ?? 'No money moved.'}

Resolve the reason for the rejection before trying settlement again.`,
      };
    case 'unknown':
    default:
      return {
        title: 'Settlement needs reconciliation',
        message: settlement.detail ?? 'The settlement outcome could not be confirmed. Contact support for reconciliation; do not retry.',
      };
  }
}

interface DisputeDetailData {
  dispute: BountyDispute;
  bounty: Bounty | null;
  cancellation: BountyCancellation | null;
}

export default function AdminDisputeDetailScreen() {
  const { theme } = useAppTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { isAdmin, isLoading: isAdminLoading } = useAdmin();

  const [data, setData] = useState<DisputeDetailData | null>(null);
  /** Null when it couldn't be read, which is not the same as there being none. */
  const [evidence, setEvidence] = useState<DisputeEvidence[] | null>([]);
  const [loading, setLoading] = useState(true);
  const [resolving, setResolving] = useState(false);
  const [resolution, setResolution] = useState('');
  const [winner, setWinner] = useState<'hunter' | 'poster' | null>(null);
  const [showResolveForm, setShowResolveForm] = useState(false);
  const [settling, setSettling] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const sheet = useAdminSheet();

  const loadEvidence = useCallback(async () => {
    setEvidence(await disputeService.loadDisputeEvidence(id).catch(() => null));
  }, [id]);

  const loadDisputeDetails = useCallback(async () => {
    if (!isAdmin || isAdminLoading) {
      setLoading(false);
      return;
    }
    
    try {
      setLoading(true);
      setLoadError(null);
      const dispute = await disputeService.getDisputeById(id);
      
      if (!dispute) {
        // The screen says "Dispute not found" in place; it no longer pops
        // back, which on web left the operator with no explanation.
        setData(null);
        return;
      }

      const [bounty, cancellation] = await Promise.all([
        bountyService.getById(dispute.bountyId, { includeDeleted: true }),
        dispute.cancellationId
          ? cancellationService.getCancellationById(dispute.cancellationId)
          : Promise.resolve(null) as Promise<BountyCancellation | null>,
        loadEvidence(),
      ]);

      setData({ dispute, bounty, cancellation });
    } catch (error) {
      console.error('Error loading dispute details:', error);
      setLoadError(errorMessage(error, 'Failed to load dispute details'));
    } finally {
      setLoading(false);
    }
  }, [id, isAdmin, isAdminLoading, loadEvidence]);

  const evidenceFrom = (userId: string): string => {
    if (userId === data?.bounty?.accepted_by) return 'the helper';
    if (userId === (data?.bounty?.poster_id ?? data?.bounty?.user_id)) return 'the poster';
    return 'someone no longer on this job';
  };

  /** Who and what a money confirm is about: the job, the amount, the side. */
  const disputeTarget = (side: 'hunter' | 'poster'): SheetTargetRow[] => {
    const amount = data?.bounty?.amount;
    return [
      { label: 'Job', value: data?.bounty?.title || 'Unknown job' },
      {
        label: 'Amount',
        value: data?.bounty?.is_for_honor
          ? 'For honor (no money)'
          : amount != null
            ? `$${Number(amount).toFixed(2)}`
            : 'Unknown',
      },
      {
        label: 'Money goes to',
        // A helper win is paid like an approval: the amount less the platform
        // fee (#1181, 20261223200000). Say what they actually receive.
        value:
          side === 'hunter'
            ? amount != null && !data?.bounty?.is_for_honor
              ? `The helper: $${calculateHunterEarnings(Number(amount)).net.toFixed(2)} after the ${PLATFORM_FEE_PERCENT}% fee (release)`
              : 'The helper (release)'
            : 'The poster (refund)',
        tone: 'warning',
      },
      { label: 'Dispute', value: String(data?.dispute.id ?? ''), mono: true },
    ];
  };

  useEffect(() => {
    loadDisputeDetails();
  }, [loadDisputeDetails]);

  const handleUpdateStatus = async (status: 'open' | 'under_review' | 'resolved' | 'closed') => {
    if (!data) return;

    if (status === 'closed') {
      // Ending a dispute with no decision is a trust action: confirm it.
      const ok = await sheet.confirm({
        title: 'Close without a decision?',
        body: 'The dispute is closed with no winner. No money moves, and any held escrow stays held until it is settled another way.',
        target: [
          { label: 'Job', value: data.bounty?.title || 'Unknown job' },
          { label: 'Dispute', value: String(data.dispute.id), mono: true },
          { label: 'Becomes', value: 'Closed', tone: 'warning' },
        ],
        confirmLabel: 'Close dispute',
        destructive: true,
      });
      if (!ok) return;
    }

    try {
      const success = await disputeService.updateDisputeStatus(data.dispute.id, status);
      if (success) {
        sheet.notify({ tone: 'success', title: `Dispute marked as ${status.replace('_', ' ')}` });
        loadDisputeDetails();
      } else {
        sheet.notify({ tone: 'error', title: "Couldn't update the dispute", message: 'The status was not changed.' });
      }
    } catch (error) {
      console.error('Error updating status:', error);
      sheet.notify({
        tone: 'error',
        title: "Couldn't update the dispute",
        message: errorMessage(error, 'An unexpected error occurred.'),
      });
    }
  };

  const handleManualEscalate = async () => {
    if (!data) return;
    try {
      const success = await disputeService.escalateDispute(data.dispute.id, 'Escalated by admin via UI');
      if (success) {
        // The page to admins is sent by the trigger on bounty_disputes.escalated
        // (20261208130000), not by this screen, so the copy stays about the flag.
        sheet.notify({ tone: 'success', title: 'Escalated', message: 'Dispute marked as escalated.' });
        loadDisputeDetails();
      } else {
        sheet.notify({ tone: 'error', title: "Couldn't escalate the dispute" });
      }
    } catch (err) {
      console.error('Error escalating dispute:', err);
      sheet.notify({
        tone: 'error',
        title: "Couldn't escalate the dispute",
        message: errorMessage(err, 'An unexpected error occurred.'),
      });
    }
  };

  const handleResolveDispute = async () => {
    if (!data) {
      sheet.notify({ tone: 'error', title: "Can't resolve yet", message: 'The dispute has not loaded.' });
      return;
    }

    if (!resolution.trim()) {
      sheet.notify({ tone: 'error', title: "Can't resolve yet", message: 'Describe how this dispute was resolved.' });
      return;
    }

    if (!winner) {
      sheet.notify({
        tone: 'error',
        title: "Can't resolve yet",
        message: 'Choose who wins: release to the helper or refund the poster.',
      });
      return;
    }

    const isRelease = winner === 'hunter';
    const ok = await sheet.confirm({
      title: isRelease ? 'Release the money to the helper?' : 'Refund the poster?',
      body: 'This records the decision and moves the escrow. It cannot be undone from here.',
      target: disputeTarget(winner),
      confirmLabel: isRelease ? 'Resolve and release' : 'Resolve and refund',
      destructive: true,
      typedPhrase: isRelease ? 'RELEASE' : 'REFUND',
    });
    if (!ok) return;

    try {
      setResolving(true);
      const outcome = await disputeService.resolveDisputeWithOutcome(
        data.dispute.id,
        resolution,
        winner
      );

      if (outcome.resolved) {
        const { title, message } = describeSettlement(outcome.settlement, winner);
        sheet.notify({ tone: settlementTone(outcome.settlement), title, message });
        setShowResolveForm(false);
        setWinner(null);
        loadDisputeDetails();
      } else {
        sheet.notify({
          tone: 'error',
          title: 'Not resolved',
          message: outcome.error ?? 'The dispute could not be resolved. Nothing changed.',
        });
      }
    } catch (error) {
      console.error('Error resolving dispute:', error);
      sheet.notify({
        tone: 'error',
        title: 'Not resolved',
        message: errorMessage(error, 'An unexpected error occurred.'),
      });
    } finally {
      setResolving(false);
    }
  };

  const handleRetrySettlement = async () => {
    const decided = data?.dispute.winner;
    if (!data || (decided !== 'hunter' && decided !== 'poster')) return;
    // This button had no confirmation at all before; it moves money.
    const isRelease = decided === 'hunter';
    const ok = await sheet.confirm({
      title: isRelease ? 'Settle: release to the helper?' : 'Settle: refund the poster?',
      body: 'This retries moving the escrow for the decision already recorded. It will not settle twice.',
      target: disputeTarget(decided),
      confirmLabel: isRelease ? 'Release' : 'Refund',
      destructive: true,
      typedPhrase: isRelease ? 'RELEASE' : 'REFUND',
    });
    if (!ok) return;
    try {
      setSettling(true);
      const settlement = await disputeService.retryDisputeSettlement(String(data.dispute.id));
      const { title, message } = describeSettlement(settlement, decided);
      sheet.notify({ tone: settlementTone(settlement), title, message });
      loadDisputeDetails();
    } catch (error) {
      console.error('Error settling dispute:', error);
      sheet.notify({
        tone: 'error',
        title: 'Settlement needs reconciliation',
        message: 'The settlement outcome could not be confirmed. Contact support for reconciliation; do not retry.',
      });
    } finally {
      setSettling(false);
    }
  };

  // Helper functions for status display (commented out for future use)
  // const getStatusColor = (status: string) => {
  //   switch (status) {
  //     case 'open':
  //       return theme.warning;
  //     case 'under_review':
  //       return theme.info;
  //     case 'resolved':
  //       return theme.success;
  //     case 'closed':
  //       return theme.textDisabled;
  //     default:
  //       return theme.textDisabled;
  //   }
  // };

  // const getStatusIcon = (status: string) => {
  //   switch (status) {
  //     case 'open':
  //       return 'error-outline';
  //     case 'under_review':
  //       return 'visibility';
  //     case 'resolved':
  //       return 'check-circle';
  //     case 'closed':
  //       return 'cancel';
  //     default:
  //       return 'help-outline';
  //   }
  // };


  if (isAdminLoading) {
    return (
      <View style={styles.container}>
        <AdminHeader title="Dispute Details" showBack backFallback={ROUTES.ADMIN.DISPUTES} />
        <AdminLoading label="Checking permissions…" />
      </View>
    );
  }

  if (!isAdmin) {
    return (
      <View style={styles.container}>
        <AdminHeader title="Dispute Details" showBack backFallback={ROUTES.ADMIN.DISPUTES} />
        <View style={styles.errorContainer}>
          <MaterialIcons name="block" size={48} color={theme.textSecondary} />
          <Text style={styles.errorText}>Access denied. Admin privileges required.</Text>
        </View>
      </View>
    );
  }

  if (loading) {
    return (
      <View style={styles.container}>
        <AdminHeader title="Dispute Details" showBack backFallback={ROUTES.ADMIN.DISPUTES} />
        <AdminLoading label="Loading dispute…" />
      </View>
    );
  }

  if (!data) {
    return (
      <View style={styles.container}>
        <AdminHeader title="Dispute Details" showBack backFallback={ROUTES.ADMIN.DISPUTES} />
        <View style={styles.errorContainer}>
          <MaterialIcons name="error-outline" size={48} color={theme.textSecondary} />
          <Text style={styles.errorText}>
            {loadError ? "Couldn't load this dispute" : 'Dispute not found'}
          </Text>
          {loadError ? <Text style={styles.errorText}>{loadError}</Text> : null}
          {loadError ? (
            <TouchableOpacity
              onPress={loadDisputeDetails}
              style={styles.actionButton}
              accessibilityRole="button"
            >
              <MaterialIcons name="refresh" size={18} color='#FFFFFF' />
              <Text style={styles.actionButtonText}>Retry</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      </View>
    );
  }

  const { dispute, bounty, cancellation } = data;

  return (
    <View style={styles.container}>
      <AdminHeader title="Dispute Details" showBack backFallback={ROUTES.ADMIN.DISPUTES} />
      
      <KeyboardAwareScrollView style={styles.scrollView} contentContainerStyle={styles.content}>
        {/* Status Banner */}
        <View
          style={[
            styles.statusBanner,
            { backgroundColor: `${getDisputeStatusColor(dispute.status, theme)}20` },
          ]}
        >
          <MaterialIcons
            name={getDisputeStatusIcon(dispute.status) as any}
            size={24}
            color={getDisputeStatusColor(dispute.status, theme)}
          />
          <Text style={[styles.statusBannerText, { color: getDisputeStatusColor(dispute.status, theme) }]}>
            Status: {dispute.status.replace('_', ' ').toUpperCase()}
          </Text>
        </View>

        {/* Bounty Information */}
        <AdminCard>
          <View style={styles.sectionHeader}>
            <MaterialIcons name="work" size={20} color={theme.primary} />
            <Text style={styles.sectionTitle}>Bounty Information</Text>
          </View>
          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>Title</Text>
            <Text style={styles.infoValue}>{bounty?.title || 'Unknown'}</Text>
          </View>
          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>Amount</Text>
            <Text style={styles.infoValue}>
              ${bounty?.amount?.toFixed(2) || '0.00'}
            </Text>
          </View>
          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>Status</Text>
            {/* The badge every other admin screen uses, not the raw enum ("in_progress", #1081). */}
            {bounty?.status ? (
              <View style={styles.infoBadge} testID="dispute-bounty-status">
                <AdminStatusBadge status={bounty.status} type="bounty" />
              </View>
            ) : (
              <Text style={styles.infoValue}>Unknown</Text>
            )}
          </View>
          {/* The job's case file has the timeline, messages, offers and money
              an admin needs before deciding (#1081). */}
          {bounty?.id ? (
            <TouchableOpacity
              style={styles.caseFileLink}
              onPress={() => router.push(ROUTES.ADMIN.BOUNTY_DETAIL(bounty.id) as never)}
              accessibilityRole="link"
              accessibilityLabel="Open the job's case file"
              testID="dispute-open-case-file"
            >
              <Text style={styles.caseFileLinkText}>{"Open the job's case file"}</Text>
              <MaterialIcons name="chevron-right" size={20} color={theme.primaryLight} />
            </TouchableOpacity>
          ) : null}
        </AdminCard>

        {/* Dispute Details */}
        <AdminCard>
          <View style={styles.sectionHeader}>
            <MaterialIcons name="report-problem" size={20} color={theme.primary} />
            <Text style={styles.sectionTitle}>Dispute Details</Text>
          </View>
          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>Created</Text>
            <Text style={styles.infoValue}>
              {new Date(dispute.createdAt).toLocaleString()}
            </Text>
          </View>
          <View style={styles.textSection}>
            <Text style={styles.textLabel}>Reason</Text>
            <Text style={styles.textContent}>{dispute.reason}</Text>
          </View>
        </AdminCard>

        {/* Evidence */}
        {evidence === null ? (
          <AdminCard>
            <View style={styles.sectionHeader}>
              <MaterialIcons name="attach-file" size={20} color={theme.primary} />
              <Text style={styles.sectionTitle}>Evidence</Text>
            </View>
            <Text style={styles.evidenceMissing}>
              {"The evidence didn't load, so there may be photos or statements you can't see here. Load it before you decide."}
            </Text>
            <TouchableOpacity accessibilityRole="button" onPress={loadEvidence} style={styles.evidenceRetry}>
              <Text style={styles.evidenceRetryText}>Load evidence again</Text>
            </TouchableOpacity>
          </AdminCard>
        ) : evidence.length > 0 ? (
          <AdminCard>
            <View style={styles.sectionHeader}>
              <MaterialIcons name="attach-file" size={20} color={theme.primary} />
              <Text style={styles.sectionTitle}>
                Evidence ({evidence.length})
              </Text>
            </View>
            {evidence.map((item) => (
              <View key={item.id} style={styles.evidenceItem}>
                <View style={styles.evidenceHeader}>
                  <MaterialIcons
                    name={
                      item.type === 'image'
                        ? 'image'
                        : item.type === 'document'
                        ? 'description'
                        : item.type === 'link'
                        ? 'link'
                        : 'text-fields'
                    }
                    size={16}
                    color={theme.primary}
                  />
                  <Text style={styles.evidenceType}>{`From ${evidenceFrom(item.uploadedBy)}`}</Text>
                  <Text style={styles.evidenceDate}>
                    {new Date(item.uploadedAt).toLocaleDateString()}
                  </Text>
                </View>
                <EvidenceContent item={item} />
              </View>
            ))}
          </AdminCard>
        ) : (
          <AdminCard>
            <View style={styles.sectionHeader}>
              <MaterialIcons name="attach-file" size={20} color={theme.primary} />
              <Text style={styles.sectionTitle}>Evidence</Text>
            </View>
            <Text style={styles.evidenceMissing}>Neither side has added any.</Text>
          </AdminCard>
        )}

        {/* Cancellation Context */}
        {cancellation && (
          <AdminCard>
            <View style={styles.sectionHeader}>
              <MaterialIcons name="info-outline" size={20} color={theme.primary} />
              <Text style={styles.sectionTitle}>Cancellation Context</Text>
            </View>
            <View style={styles.infoRow}>
              <Text style={styles.infoLabel}>Requester Type</Text>
              <Text style={styles.infoValue}>{cancellation.requesterType}</Text>
            </View>
            <View style={styles.infoRow}>
              <Text style={styles.infoLabel}>Status</Text>
              <Text style={styles.infoValue}>{cancellation.status}</Text>
            </View>
            <View style={styles.textSection}>
              <Text style={styles.textLabel}>Cancellation Reason</Text>
              <Text style={styles.textContent}>{cancellation.reason}</Text>
            </View>
            {cancellation.responseMessage && (
              <View style={styles.textSection}>
                <Text style={styles.textLabel}>Response</Text>
                <Text style={styles.textContent}>{cancellation.responseMessage}</Text>
              </View>
            )}
          </AdminCard>
        )}

        {/* Resolution */}
        {dispute.resolution && (
          <AdminCard>
            <View style={styles.sectionHeader}>
              <MaterialIcons name="check-circle" size={20} color={theme.success} />
              <Text style={styles.sectionTitle}>Resolution</Text>
            </View>
            <View style={styles.infoRow}>
              <Text style={styles.infoLabel}>Resolved At</Text>
              <Text style={styles.infoValue}>
                {dispute.resolvedAt
                  ? new Date(dispute.resolvedAt).toLocaleString()
                  : 'N/A'}
              </Text>
            </View>
            {dispute.winner && (
              <View style={styles.infoRow}>
                <Text style={styles.infoLabel}>Decided for</Text>
                <Text style={[styles.infoValue, { color: theme.success }]}>
                  {/* The decision, not proof that money moved: settlement is a
                      separate step that can fail (see Settle money below). */}
                  {dispute.winner === 'hunter' ? 'Helper' : 'Poster'}
                </Text>
              </View>
            )}
            <View style={styles.textSection}>
              <Text style={styles.textLabel}>Resolution Details</Text>
              <Text style={styles.textContent}>{dispute.resolution}</Text>
            </View>
            {dispute.winner && (
              <TouchableOpacity
                onPress={handleRetrySettlement}
                disabled={settling}
                style={[styles.actionButton, settling && styles.actionButtonDisabled]}
                accessibilityRole="button"
                accessibilityLabel="Settle money for this dispute"
              >
                {settling ? (
                  <ActivityIndicator size="small" color={theme.text} />
                ) : (
                  <Text style={styles.actionButtonText}>
                    Settle money ({dispute.winner === 'hunter' ? 'release to helper' : 'refund the poster'})
                  </Text>
                )}
              </TouchableOpacity>
            )}
          </AdminCard>
        )}

        {/* Admin Actions */}
        {!['resolved', 'closed', 'resolved_hunter_wins', 'resolved_poster_wins', 'cancelled'].includes(dispute.status) && (
          <AdminCard>
            <View style={styles.sectionHeader}>
              <MaterialIcons name="admin-panel-settings" size={20} color={theme.primary} />
              <Text style={styles.sectionTitle}>Admin Actions</Text>
            </View>

            {/* Status Update Buttons */}
            {dispute.status === 'open' && (
              <TouchableOpacity
                onPress={() => handleUpdateStatus('under_review')}
                style={styles.actionButton}
              >
                <MaterialIcons name="visibility" size={18} color='#FFFFFF' />
                <Text style={styles.actionButtonText}>Mark Under Review</Text>
              </TouchableOpacity>
            )}

            {/* Resolve Form */}
            {!showResolveForm ? (
              <TouchableOpacity
                onPress={() => setShowResolveForm(true)}
                style={[styles.actionButton, styles.resolveButton]}
              >
                <MaterialIcons name="check-circle" size={18} color='#FFFFFF' />
                <Text style={styles.actionButtonText}>Resolve Dispute</Text>
              </TouchableOpacity>
            ) : (
              <View style={styles.resolveForm}>
                <Text style={styles.resolveFormTitle}>Resolution Details</Text>
                <Text style={styles.resolveFormHint}>
                  Select a winner and describe how this dispute was resolved.
                </Text>

                {/* Winner Selection */}
                <Text style={styles.winnerLabel}>Winner *</Text>
                <View style={styles.winnerSelection}>
                  <TouchableOpacity
                    onPress={() => setWinner('hunter')}
                    disabled={resolving}
                    style={[
                      styles.winnerButton,
                      winner === 'hunter' && styles.winnerButtonActive,
                    ]}
                  >
                    <MaterialIcons
                      name="arrow-forward"
                      size={18}
                      color={winner === 'hunter' ? '#FFFFFF' : theme.success}
                    />
                    <Text
                      style={[
                        styles.winnerButtonText,
                        winner === 'hunter' && styles.winnerButtonTextActive,
                      ]}
                    >
                      Release to helper
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => setWinner('poster')}
                    disabled={resolving}
                    style={[
                      styles.winnerButton,
                      winner === 'poster' && styles.winnerButtonActivePoster,
                    ]}
                  >
                    <MaterialIcons
                      name="reply"
                      size={18}
                      color={winner === 'poster' ? '#FFFFFF' : theme.warning}
                    />
                    <Text
                      style={[
                        styles.winnerButtonText,
                        winner === 'poster' && styles.winnerButtonTextActive,
                      ]}
                    >
                      Refund the poster
                    </Text>
                  </TouchableOpacity>
                </View>

                <TextInput
                  value={resolution}
                  onChangeText={setResolution}
                  placeholder="Enter resolution details..."
                  placeholderTextColor={theme.textDisabled}
                  multiline
                  numberOfLines={6}
                  textAlignVertical="top"
                  style={styles.resolutionInput}
                  editable={!resolving}
                />
                <View style={styles.resolveFormActions}>
                  <TouchableOpacity
                    onPress={handleResolveDispute}
                    disabled={resolving || !resolution.trim() || !winner}
                    style={[
                      styles.actionButton,
                      styles.resolveButton,
                      (resolving || !resolution.trim() || !winner) && styles.actionButtonDisabled,
                    ]}
                  >
                    {resolving ? (
                      <ActivityIndicator color='#FFFFFF' size="small" />
                    ) : (
                      <>
                        <MaterialIcons name="check" size={18} color='#FFFFFF' />
                        <Text style={styles.actionButtonText}>Confirm Resolution</Text>
                      </>
                    )}
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => {
                      setShowResolveForm(false);
                      setResolution('');
                      setWinner(null);
                    }}
                    disabled={resolving}
                    style={[styles.actionButton, styles.cancelButton]}
                  >
                    <Text style={[styles.actionButtonText, styles.cancelButtonText]}>
                      Cancel
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>
            )}

            {/* Close Dispute */}
            <TouchableOpacity
              onPress={() => handleUpdateStatus('closed')}
              style={[styles.actionButton, styles.closeButton]}
            >
              <MaterialIcons name="cancel" size={18} color='#FFFFFF' />
              <Text style={styles.actionButtonText}>Close Without Resolution</Text>
            </TouchableOpacity>
            {/* Escalation (manual) */}
            {(dispute as any).escalated ? (
              <TouchableOpacity style={[styles.actionButton, styles.actionButtonDisabled]} disabled>
                <MaterialIcons name="priority-high" size={18} color='#FFFFFF' />
                <Text style={styles.actionButtonText}>Already Escalated</Text>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity
                onPress={handleManualEscalate}
                style={[styles.actionButton, { backgroundColor: theme.warning }]}
              >
                <MaterialIcons name="priority-high" size={18} color='#FFFFFF' />
                <Text style={styles.actionButtonText}>Escalate & Notify Admins</Text>
              </TouchableOpacity>
            )}
          </AdminCard>
        )}

        {/* Bottom Padding */}
        <View style={{ height: 40 }} />
      </KeyboardAwareScrollView>
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: theme.background,
  },
  scrollView: {
    flex: 1,
  },
  content: {
    padding: 16,
  },
  errorContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 16,
    padding: 32,
  },
  errorText: {
    fontSize: 16,
    color: theme.textSecondary,
  },
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 16,
    borderRadius: 12,
    marginBottom: 16,
    gap: 12,
  },
  statusBannerText: {
    fontSize: 16,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 16,
    gap: 8,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: theme.text,
  },
  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: theme.surfaceSecondary,
  },
  infoLabel: {
    fontSize: 14,
    color: theme.textSecondary,
  },
  infoValue: {
    fontSize: 14,
    fontWeight: '600',
    color: theme.text,
    textAlign: 'right',
    flex: 1,
    marginLeft: 16,
  },
  infoBadge: {
    flex: 1,
    marginLeft: 16,
    alignItems: 'flex-end',
  },
  caseFileLink: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 44,
    paddingTop: 8,
  },
  caseFileLinkText: {
    fontSize: 14,
    fontWeight: '600',
    color: theme.primaryLight,
  },
  textSection: {
    marginTop: 12,
  },
  textLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: theme.textSecondary,
    marginBottom: 6,
  },
  textContent: {
    fontSize: 14,
    color: theme.text,
    lineHeight: 20,
  },
  evidenceItem: {
    backgroundColor: theme.surfaceSecondary,
    padding: 12,
    borderRadius: 8,
    marginBottom: 12,
  },
  evidenceHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 8,
    gap: 8,
  },
  evidenceType: {
    fontSize: 11,
    fontWeight: '700',
    color: theme.primaryLight,
  },
  evidenceDate: {
    fontSize: 11,
    color: theme.textDisabled,
    marginLeft: 'auto',
  },
  evidenceMissing: {
    fontSize: 14,
    lineHeight: 20,
    color: theme.textSecondary,
  },
  evidenceRetry: {
    alignSelf: 'flex-start',
    minHeight: 44,
    justifyContent: 'center',
  },
  evidenceRetryText: {
    fontSize: 14,
    fontWeight: '600',
    color: theme.primary,
  },
  actionButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.primary,
    padding: 14,
    borderRadius: 8,
    marginBottom: 12,
    gap: 8,
  },
  actionButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#FFFFFF',
  },
  actionButtonDisabled: {
    backgroundColor: theme.primary,
  },
  resolveButton: {
    backgroundColor: theme.success,
  },
  closeButton: {
    backgroundColor: theme.error,
  },
  cancelButton: {
    backgroundColor: 'transparent',
    borderWidth: 1,
    borderColor: theme.textDisabled,
  },
  cancelButtonText: {
    color: theme.textSecondary,
  },
  resolveForm: {
    marginBottom: 12,
  },
  resolveFormTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: theme.text,
    marginBottom: 4,
  },
  resolveFormHint: {
    fontSize: 13,
    color: theme.textSecondary,
    marginBottom: 12,
  },
  winnerLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: theme.textSecondary,
    marginBottom: 8,
  },
  winnerSelection: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 12,
  },
  winnerButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.textDisabled,
    backgroundColor: 'transparent',
    gap: 6,
  },
  winnerButtonActive: {
    backgroundColor: theme.primary,
    borderColor: theme.primary,
  },
  winnerButtonActivePoster: {
    backgroundColor: theme.warning,
    borderColor: theme.warning,
  },
  winnerButtonText: {
    fontSize: 13,
    fontWeight: '600',
    color: theme.textSecondary,
  },
  winnerButtonTextActive: {
    color: '#FFFFFF',
  },
  resolutionInput: {
    backgroundColor: theme.surfaceSecondary,
    borderRadius: 8,
    padding: 12,
    color: theme.text,
    fontSize: 14,
    minHeight: 120,
    textAlignVertical: 'top',
    marginBottom: 12,
  },
  resolveFormActions: {
    gap: 8,
  },
});
