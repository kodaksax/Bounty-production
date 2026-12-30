import { MaterialIcons } from '@expo/vector-icons';
import React, { useState, useMemo, useCallback } from 'react';
import { Modal, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useHapticFeedback } from '../../lib/haptic-feedback';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import { withAlpha } from '../../lib/utils';

interface ReputationScoreProps {
  averageRating: number;
  ratingCount: number;
  completedJobs?: number;
  showDetails?: boolean;
  size?: 'small' | 'medium' | 'large';
  variant?: 'default' | 'compact' | 'card';
}

/**
 * Calculate reputation level based on average rating and number of ratings.
 * The formula uses a weighted score that considers both rating quality and quantity.
 * Users need at least 5 ratings to achieve their full potential score.
 */
function getReputationLevel(averageRating: number, ratingCount: number, theme: AppTheme): {
  level: string;
  color: string;
  description: string;
} {
  if (ratingCount === 0) {
    return {
      level: 'New',
      color: theme.textSecondary,
      description: 'This user is new and has not yet received any ratings.',
    };
  }

  // Weight by both rating and count - users need 5+ ratings for full score potential
  const ratingMultiplier = Math.min(1, ratingCount / 5);
  const weightedScore = averageRating * ratingMultiplier;

  if (weightedScore >= 4.5) {
    return {
      level: 'Excellent',
      color: theme.primaryLight,
      description: 'Top-rated user with consistently excellent feedback from multiple transactions.',
    };
  } else if (weightedScore >= 4.0) {
    return {
      level: 'Great',
      color: theme.primaryLight,
      description: 'Highly rated user with very positive feedback from completed transactions.',
    };
  } else if (weightedScore >= 3.5) {
    return {
      level: 'Good',
      color: theme.warningText,
      description: 'Reliable user with generally positive feedback.',
    };
  } else if (weightedScore >= 2.5) {
    return {
      level: 'Fair',
      color: theme.warningText,
      description: 'User has received mixed feedback. Consider reviewing their history carefully.',
    };
  } else {
    return {
      level: 'Low',
      color: theme.errorText,
      description: 'This user has received negative feedback. Exercise caution when engaging.',
    };
  }
}

/**
 * ReputationScore - Prominently displays user reputation scores with context
 * 
 * @param averageRating - Average rating (0-5)
 * @param ratingCount - Total number of ratings received
 * @param completedJobs - Number of completed jobs (optional)
 * @param showDetails - Whether to show tap-to-explain functionality
 * @param size - Size variant
 * @param variant - Display variant
 */
export function ReputationScore({
  averageRating,
  ratingCount,
  completedJobs = 0,
  showDetails = true,
  size = 'medium',
  variant = 'default',
}: ReputationScoreProps) {
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const [showModal, setShowModal] = useState(false);
  const { triggerHaptic } = useHapticFeedback();
  
  // Memoize reputation calculation
  const reputation = useMemo(
    () => getReputationLevel(averageRating, ratingCount, theme),
    [averageRating, ratingCount, theme]
  );
  
  // Memoize size-based values
  const iconSize = useMemo(() => size === 'small' ? 14 : size === 'large' ? 24 : 18, [size]);
  const scoreFontSize = useMemo(() => size === 'small' ? 16 : size === 'large' ? 28 : 22, [size]);
  const labelFontSize = useMemo(() => size === 'small' ? 10 : size === 'large' ? 14 : 12, [size]);

  // Memoize star rendering function
  const renderStars = useCallback((starSize: number = iconSize) => {
    const stars = [];
    const fullStars = Math.floor(averageRating);
    const hasHalfStar = averageRating - fullStars >= 0.5;
    
    for (let i = 0; i < 5; i++) {
      if (i < fullStars) {
        stars.push(
          <MaterialIcons key={i} name="star" size={starSize} color={theme.warningText} />
        );
      } else if (i === fullStars && hasHalfStar) {
        stars.push(
          <MaterialIcons key={i} name="star-half" size={starSize} color={theme.warningText} />
        );
      } else {
        stars.push(
          <MaterialIcons key={i} name="star-border" size={starSize} color={withAlpha(theme.warning, 0.3)} />
        );
      }
    }
    return stars;
  }, [averageRating, iconSize]);

  const handlePress = useCallback(() => {
    triggerHaptic('light');
    setShowModal(true);
  }, [triggerHaptic]);

  const Content = (
    <View style={[
      styles.container,
      variant === 'card' && styles.cardContainer,
      variant === 'compact' && styles.compactContainer,
    ]}>
      {/* Main Score Display */}
      <View style={styles.scoreSection}>
        <Text style={[styles.scoreValue, { fontSize: scoreFontSize }]}>
          {ratingCount > 0 ? averageRating.toFixed(1) : '—'}
        </Text>
        <View style={styles.starsRow}>
          {renderStars()}
        </View>
        <Text style={[styles.ratingCount, { fontSize: labelFontSize }]}>
          {ratingCount === 0 
            ? 'No ratings yet' 
            : `${ratingCount} rating${ratingCount !== 1 ? 's' : ''}`}
        </Text>
      </View>

      {/* Reputation Level Badge */}
      <View style={[styles.levelBadge, { backgroundColor: `${reputation.color}20` }]}>
        <MaterialIcons 
          name={reputation.level === 'Excellent' ? 'emoji-events' : 'trending-up'} 
          size={iconSize} 
          color={reputation.color} 
        />
        <Text style={[styles.levelText, { color: reputation.color, fontSize: labelFontSize }]}>
          {reputation.level}
        </Text>
      </View>

      {/* Completed Jobs (if variant is card and completedJobs provided) */}
      {variant === 'card' && completedJobs > 0 && (
        <View style={styles.statsRow}>
          <View style={styles.statItem}>
            <MaterialIcons name="check-circle" size={14} color={theme.primaryLight} />
            <Text style={styles.statText}>{completedJobs} completed</Text>
          </View>
        </View>
      )}

      {/* Info icon for tap hint */}
      {showDetails && (
        <View style={styles.infoHint}>
          <MaterialIcons name="info-outline" size={12} color={theme.primaryLight} style={{ opacity: 0.6 }} />
        </View>
      )}
    </View>
  );

  if (!showDetails) {
    return Content;
  }

  return (
    <>
      <TouchableOpacity
        onPress={handlePress}
        accessibilityRole="button"
        accessibilityLabel={`Reputation score: ${averageRating.toFixed(1)} stars, ${reputation.level}. Tap for details.`}
      >
        {Content}
      </TouchableOpacity>

      {/* Details Modal */}
      <Modal
        visible={showModal}
        transparent
        animationType="fade"
        onRequestClose={() => setShowModal(false)}
        accessible={true}
        accessibilityLabel="Reputation score details"
      >
        <Pressable accessibilityRole="button" 
          style={styles.modalOverlay}
          onPress={() => setShowModal(false)}
        >
          <Pressable accessibilityRole="button" style={styles.modalContent} onPress={() => {}}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Reputation Score</Text>
              <View style={styles.modalScoreDisplay}>
                <Text style={styles.modalScore}>
                  {ratingCount > 0 ? averageRating.toFixed(1) : '—'}
                </Text>
                <View style={styles.modalStars}>
                  {renderStars(24)}
                </View>
              </View>
            </View>

            <View style={[styles.modalLevelBadge, { backgroundColor: `${reputation.color}20` }]}>
              <MaterialIcons 
                name={reputation.level === 'Excellent' ? 'emoji-events' : 'trending-up'} 
                size={24} 
                color={reputation.color} 
              />
              <View>
                <Text style={[styles.modalLevelText, { color: reputation.color }]}>
                  {reputation.level} Reputation
                </Text>
                <Text style={styles.modalLevelDescription}>{reputation.description}</Text>
              </View>
            </View>

            {/* Stats Summary */}
            <View style={styles.modalStats}>
              <View style={styles.modalStatItem}>
                <Text style={styles.modalStatValue}>{ratingCount}</Text>
                <Text style={styles.modalStatLabel}>Total Ratings</Text>
              </View>
              {completedJobs > 0 && (
                <View style={styles.modalStatItem}>
                  <Text style={styles.modalStatValue}>{completedJobs}</Text>
                  <Text style={styles.modalStatLabel}>Jobs Completed</Text>
                </View>
              )}
            </View>

            {/* How Reputation Works */}
            <View style={styles.infoBox}>
              <Text style={styles.infoTitle}>How Reputation Works</Text>
              <Text style={styles.infoText}>
                Reputation is calculated based on average ratings and the number of ratings received. 
                Users need at least 5 ratings to reach their full reputation potential. Consistently 
                high ratings lead to better reputation levels.
              </Text>
            </View>

            <TouchableOpacity 
              style={styles.closeButton}
              onPress={() => setShowModal(false)}
              accessibilityRole="button"
              accessibilityLabel="Close"
            >
              <Text style={styles.closeButtonText}>Close</Text>
            </TouchableOpacity>
          </Pressable>
        </Pressable>
      </Modal>
    </>
  );
}

/**
 * ReputationScoreCompact - Minimal inline reputation display
 */
export function ReputationScoreCompact({ 
  averageRating, 
  ratingCount 
}: { 
  averageRating: number; 
  ratingCount: number 
}) {
  const { theme } = useAppThemeContext();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  // Memoize reputation calculation
  const reputation = useMemo(
    () => getReputationLevel(averageRating, ratingCount, theme),
    [averageRating, ratingCount, theme]
  );
  
  return (
    <View style={styles.compactInline}>
      <MaterialIcons name="star" size={14} color={theme.warningText} />
      <Text style={styles.compactScore}>
        {ratingCount > 0 ? averageRating.toFixed(1) : '—'}
      </Text>
      <View style={[styles.compactDot, { backgroundColor: reputation.color }]} />
    </View>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
  container: {
    backgroundColor: theme.primaryTint,
    borderRadius: 12,
    padding: 12,
    alignItems: 'center',
  },
  cardContainer: {
    padding: 16,
  },
  compactContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 8,
    gap: 12,
  },
  scoreSection: {
    alignItems: 'center',
    marginBottom: 8,
  },
  scoreValue: {
    fontWeight: '800',
    color: theme.text,
    marginBottom: 4,
  },
  starsRow: {
    flexDirection: 'row',
    gap: 2,
    marginBottom: 4,
  },
  ratingCount: {
    color: theme.textSecondary,
  },
  levelBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 16,
    gap: 6,
  },
  levelText: {
    fontWeight: '700',
  },
  statsRow: {
    flexDirection: 'row',
    marginTop: 8,
    gap: 16,
  },
  statItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  statText: {
    fontSize: 12,
    color: theme.textSecondary,
  },
  infoHint: {
    position: 'absolute',
    top: 8,
    right: 8,
  },
  compactInline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  compactScore: {
    fontSize: 13,
    fontWeight: '600',
    color: theme.text,
  },
  compactDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  modalContent: {
    backgroundColor: theme.surface,
    borderRadius: 16,
    padding: 24,
    width: '100%',
    maxWidth: 360,
  },
  modalHeader: {
    alignItems: 'center',
    marginBottom: 20,
  },
  modalTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: theme.textSecondary,
    textTransform: 'uppercase',
    letterSpacing: 1,
    marginBottom: 12,
  },
  modalScoreDisplay: {
    alignItems: 'center',
  },
  modalScore: {
    fontSize: 48,
    fontWeight: '800',
    color: theme.text,
  },
  modalStars: {
    flexDirection: 'row',
    gap: 4,
    marginTop: 4,
  },
  modalLevelBadge: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    padding: 16,
    borderRadius: 12,
    marginBottom: 20,
    gap: 12,
  },
  modalLevelText: {
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 4,
  },
  modalLevelDescription: {
    fontSize: 12,
    color: theme.text,
    lineHeight: 18,
    flex: 1,
  },
  modalStats: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 24,
    marginBottom: 20,
  },
  modalStatItem: {
    alignItems: 'center',
  },
  modalStatValue: {
    fontSize: 24,
    fontWeight: '700',
    color: theme.text,
  },
  modalStatLabel: {
    fontSize: 12,
    color: theme.textSecondary,
    marginTop: 2,
  },
  infoBox: {
    backgroundColor: theme.primaryTint,
    borderRadius: 12,
    padding: 12,
    marginBottom: 20,
  },
  infoTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: theme.primaryLight,
    marginBottom: 6,
  },
  infoText: {
    fontSize: 12,
    color: theme.text,
    lineHeight: 18,
  },
  closeButton: {
    backgroundColor: theme.primary,
    paddingVertical: 12,
    borderRadius: 8,
    alignItems: 'center',
  },
  closeButtonText: {
    color: theme.onPrimary,
    fontSize: 16,
    fontWeight: '600',
  },
});
}
