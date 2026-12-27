/**
 * Data Export Service
 * Implements GDPR Article 20 - Right to data portability
 * Allows users to download all their personal data in JSON format
 */

import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { supabase } from '../supabase';

// Transaction types for wallet balance calculation
// Based on database schema: wallet_tx_type_enum AS ENUM ('escrow', 'release', 'refund', 'deposit', 'withdrawal')
const WALLET_TRANSACTION_TYPES = {
  ESCROW: 'escrow',       // Money held in escrow (negative - funds locked)
  RELEASE: 'release',     // Money released to hunter (positive for hunter, negative for poster)
  REFUND: 'refund',       // Money refunded to poster (positive for poster)
  DEPOSIT: 'deposit',     // Money deposited to wallet (positive)
  WITHDRAWAL: 'withdrawal', // Money withdrawn from wallet (negative)
} as const;

// Type for wallet transactions from database
interface WalletTransactionRecord {
  id: string;
  type: string;
  amount: number;
  bounty_id?: string;
  description?: string;
  status?: string;
  created_at?: string;
  [key: string]: unknown; // Allow for additional fields
}

interface UserDataExport {
  exportDate: string;
  profile: Record<string, unknown> | null;
  bounties: {
    created: Record<string, unknown>[];
    accepted: Record<string, unknown>[];
    applications: Record<string, unknown>[];
  };
  conversations: {
    conversations: Record<string, unknown>[];
    participants: Record<string, unknown>[];
  };
  messages: Record<string, unknown>[];
  wallet: {
    transactions: WalletTransactionRecord[];
    currentBalance: number | null;
  };
  notifications: Record<string, unknown>[];
  completions: Record<string, unknown>[];
  skills: Record<string, unknown>[];
  reports: Record<string, unknown>[];
  blockedUsers: Record<string, unknown>[];
  cancellations: Record<string, unknown>[];
  disputes: Record<string, unknown>[];
  /** Sections that couldn't be read, so an empty list always means "none". */
  sectionsNotIncluded: string[];
}

/**
 * Export all user data to a JSON file
 * Returns the data and optionally saves it to a file for sharing
 */
export async function exportUserData(userId: string): Promise<{
  success: boolean;
  message: string;
  data?: UserDataExport;
  filePath?: string;
}> {
  try {
    // Verify user is authenticated
    const { data: { session }, error: sessionError } = await supabase.auth.getSession();
    
    if (sessionError || !session || session.user.id !== userId) {
      return {
        success: false,
        message: 'Authentication required. Please sign in to export your data.',
      };
    }

    // Collect all user data
    const exportData: UserDataExport = {
      exportDate: new Date().toISOString(),
      profile: null,
      bounties: {
        created: [],
        accepted: [],
        applications: [],
      },
      conversations: {
        conversations: [],
        participants: [],
      },
      messages: [],
      wallet: {
        transactions: [],
        currentBalance: null,
      },
      notifications: [],
      completions: [],
      skills: [],
      reports: [],
      blockedUsers: [],
      cancellations: [],
      disputes: [],
      sectionsNotIncluded: [],
    };

    // A section that can't be read is named to the user, never left as an empty
    // list: messages and applications were asked for by a column that doesn't
    // exist, and the export said it worked without them.
    const unread: string[] = [];
    const read = async (
      section: string,
      query: PromiseLike<{ data: any; error: unknown }>
    ): Promise<any> => {
      try {
        const { data, error } = await query;
        if (error) throw error;
        return data;
      } catch (e) {
        console.error(`[DataExport] ${section} fetch failed:`, e);
        unread.push(section);
        return null;
      }
    };
    const ownRows = (section: string, table: string, ownerColumn: string) =>
      read(section, supabase.from(table).select('*').eq(ownerColumn, userId)).then(
        rows => rows ?? []
      );

    const profile = await read(
      'profile',
      supabase.from('profiles').select('*').eq('id', userId).single()
    );
    if (profile) {
      // Supabase auth handles passwords separately, so no sensitive fields to remove from profiles
      exportData.profile = profile;
      // Store the actual current balance from the profile
      exportData.wallet.currentBalance = profile.balance || 0;
    }

    exportData.bounties.created = await ownRows('bounties you posted', 'bounties', 'poster_id');
    exportData.bounties.accepted = await ownRows('bounties you worked on', 'bounties', 'accepted_by');
    exportData.bounties.applications = await ownRows('applications', 'bounty_requests', 'hunter_id');

    const participants = await ownRows('conversations', 'conversation_participants', 'user_id');
    exportData.conversations.participants = participants;
    if (participants.length > 0) {
      const conversationIds = participants.map((p: any) => p.conversation_id);
      exportData.conversations.conversations =
        (await read(
          'conversations',
          supabase.from('conversations').select('*').in('id', conversationIds)
        )) ?? [];
    }

    exportData.messages = await ownRows('messages', 'messages', 'sender_id');
    exportData.wallet.transactions = await ownRows(
      'wallet transactions',
      'wallet_transactions',
      'user_id'
    );
    exportData.notifications = await ownRows('notifications', 'notifications', 'user_id');
    exportData.completions = await ownRows('completed work', 'completion_submissions', 'hunter_id');
    exportData.skills = await ownRows('skills', 'skills', 'user_id');
    exportData.reports = await ownRows('reports', 'reports', 'reporter_id');
    exportData.blockedUsers = await ownRows('blocked users', 'blocked_users', 'blocker_id');
    exportData.cancellations = await ownRows(
      'cancellations',
      'bounty_cancellations',
      'requester_id'
    );
    exportData.disputes = await ownRows('disputes', 'bounty_disputes', 'initiator_id');
    exportData.sectionsNotIncluded = [...new Set(unread)];

    // Create JSON file
    const jsonString = JSON.stringify(exportData, null, 2);
    // Use generic filename without userId to protect privacy when sharing
    const fileName = `bounty_data_export_${Date.now()}.json`;
    const fileUri = `${FileSystem.documentDirectory}${fileName}`;

    try {
      await FileSystem.writeAsStringAsync(fileUri, jsonString, {
        encoding: FileSystem.EncodingType.UTF8,
      });

      return {
        success: true,
        message:
          exportData.sectionsNotIncluded.length > 0
            ? `Your export is missing: ${exportData.sectionsNotIncluded.join(', ')}. Please try again.`
            : 'Your data has been exported successfully.',
        data: exportData,
        filePath: fileUri,
      };
    } catch (fileError: any) {
      console.error('[DataExport] File write failed:', fileError);
      // Still return the data even if file write fails
      return {
        success: true,
        message: 'Data collected but could not save to file. Data is available in memory.',
        data: exportData,
      };
    }
  } catch (error: unknown) {
    console.error('[DataExport] Unexpected error:', error);
    const errorMessage = error instanceof Error ? error.message : 'Failed to export data. Please try again.';
    return {
      success: false,
      message: errorMessage,
    };
  }
}

/**
 * Export user data and share it via native sharing
 */
export async function exportAndShareUserData(userId: string): Promise<{
  success: boolean;
  message: string;
  /** Some sections couldn't be read; `message` names them. */
  incomplete?: boolean;
}> {
  try {
    const result = await exportUserData(userId);
    
    if (!result.success || !result.filePath) {
      return {
        success: false,
        message: result.message,
      };
    }

    // Check if sharing is available
    const isAvailable = await Sharing.isAvailableAsync();
    
    if (!isAvailable) {
      return {
        success: true,
        message: `Data exported to: ${result.filePath}. Sharing is not available on this device.`,
      };
    }

    // Share the file
    await Sharing.shareAsync(result.filePath, {
      mimeType: 'application/json',
      dialogTitle: 'Export Your Bounty Data',
      UTI: 'public.json',
    });

    const incomplete = !!result.data?.sectionsNotIncluded.length;
    return {
      success: true,
      incomplete,
      message: incomplete ? result.message : 'Data exported and shared successfully.',
    };
  } catch (error: unknown) {
    console.error('[DataExport] Share error:', error);
    const errorMessage = error instanceof Error ? error.message : 'Failed to share data. Please try again.';
    return {
      success: false,
      message: errorMessage,
    };
  }
}
