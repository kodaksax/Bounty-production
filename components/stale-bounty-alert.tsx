import React from 'react';
import { View, Text, TouchableOpacity, Alert } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import type { Bounty } from '../lib/services/database.types';
import { useAppThemeContext } from '../lib/themes/AppThemeContext';

interface StaleBountyAlertProps {
  bounty: Bounty;
  onCancel: (bountyId: number | string) => void;
  onRepost: (bountyId: number | string) => void;
}

/**
 * StaleBountyAlert - Displays an alert banner for stale bounties
 * Shows when a hunter's account has been deleted and provides reconciliation options
 */
export const StaleBountyAlert: React.FC<StaleBountyAlertProps> = ({
  bounty,
  onCancel,
  onRepost,
}) => {
  const { theme } = useAppThemeContext();
  const handleCancel = () => {
    Alert.alert(
      'Cancel Bounty',
      'This will cancel the bounty and refund the escrowed funds to your wallet. Are you sure?',
      [
        { text: 'No', style: 'cancel' },
        {
          text: 'Yes, Cancel',
          style: 'destructive',
          onPress: () => onCancel(bounty.id),
        },
      ]
    );
  };

  const handleRepost = () => {
    Alert.alert(
      'Repost Bounty',
      'This will reset the bounty to open status so new hunters can apply. The escrow funds will remain locked until completion.',
      [
        { text: 'No', style: 'cancel' },
        {
          text: 'Yes, Repost',
          onPress: () => onRepost(bounty.id),
        },
      ]
    );
  };

  return (
    <View
      className="border rounded-lg p-4 mb-3"
      style={{ backgroundColor: theme.warningTint, borderColor: theme.warning }}
    >
      <View className="flex-row items-start mb-3">
        <MaterialIcons name="warning" size={24} color={theme.warningText} />
        <View className="flex-1 ml-3">
          <Text className="font-semibold text-base mb-1" style={{ color: theme.warningText }}>
            Action Required
          </Text>
          <Text className="text-sm" style={{ color: theme.text }}>
            The hunter who accepted this bounty has deleted their account. Please choose how to proceed:
          </Text>
        </View>
      </View>

      <View className="flex-row gap-2">
        <TouchableOpacity accessibilityRole="button"
          onPress={handleCancel}
          className="flex-1 rounded-lg py-3 px-4"
          style={{ backgroundColor: theme.error }}
        >
          <Text className="text-center font-semibold text-sm" style={{ color: theme.onPrimary }}>
            Cancel & Refund
          </Text>
        </TouchableOpacity>

        <TouchableOpacity accessibilityRole="button"
          onPress={handleRepost}
          className="flex-1 rounded-lg py-3 px-4"
          style={{ backgroundColor: theme.primary }}
        >
          <Text className="text-center font-semibold text-sm" style={{ color: theme.onPrimary }}>
            Repost Bounty
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  );
};
