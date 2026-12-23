"use client"

import { MaterialIcons } from "@expo/vector-icons"
import { BrandingLogo } from "components/ui/branding-logo"
import { useMemo, useState } from "react"
import { ActivityIndicator, Platform, ScrollView, StyleSheet, Text, TouchableOpacity, useWindowDimensions, View } from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { buildDepositSuccessMessage, isBlockedCardFailure, useWalletDeposit } from '../hooks/use-wallet-deposit'
import { SIZING, SPACING, TYPOGRAPHY } from '../lib/constants/accessibility'
import { getBottomNavBaseClearance } from '../lib/constants/navigation'
import { hapticFeedback } from '../lib/haptic-feedback'
import { useAppThemeContext } from '../lib/themes/AppThemeContext'
import type { AppTheme } from '../lib/themes/types'
import { getUserFriendlyError } from '../lib/utils/error-messages'
import { describePaymentFailure } from '../lib/utils/payment-failure-message'
import { WALLET_COPY } from '../lib/services/wallet-balance-split'
import { ErrorBanner } from './error-banner'
import { FeedbackModal } from './ui/feedback-modal'
import { PaymentMethodsModal } from './payment-methods-modal'

interface AddMoneyScreenProps {
  onBack?: () => void
  onAddMoney?: (amount: number) => void
  /** Pre-fills the amount field (e.g. to match a bounty price the caller wants funded). */
  initialAmount?: string
  /** Overrides the "ADD CASH" label above the amount, for callers with a more specific context (e.g. funding a bounty). */
  headerLabel?: string
  /** Overrides the default "Add Money" primary CTA text once a payment method exists, formatted from the live typed amount. */
  primaryCtaLabel?: (amount: number) => string
}

// Text color used on top of the bright brand-green primary CTA, matching the
// dark-on-green convention used across onboarding/wallet (see e.g.
// lib/onboarding/onboarding-details-styles.ts nextButtonText).
const ON_PRIMARY_TEXT = '#FFFFFF'

const KEYPAD_ROWS: number[][] = [[1, 2, 3], [4, 5, 6], [7, 8, 9]]

const clamp = (value: number, min: number, max: number) => Math.round(Math.min(max, Math.max(min, value)))

/**
 * Derives the amount/keypad/action sizes from the viewport instead of
 * hardcoding them, mirroring `getBottomNavCenterMetrics`. The same layout
 * has to fit a 320pt SE and a 430pt Pro Max: fixed 52pt keys plus a fixed 42pt
 * amount pushed the action buttons past the bottom of a short screen, while on
 * a tall one everything sat clustered in the middle.
 *
 * Keys are sized off BOTH axes — width so three keys plus their gaps always fit
 * inside the screen padding, height so four rows can't grow taller than the
 * room left over once the header, amount and action buttons have taken theirs.
 */
function getScreenMetrics(width: number, height: number) {
  const horizontalPadding = clamp(width * 0.07, SPACING.SCREEN_HORIZONTAL, 32)
  const keySize = clamp(Math.min(width * 0.17, height * 0.085), 44, 68)
  // Whatever horizontal room the three keys leave over, capped so the keypad
  // never spreads into a sparse grid on a wide device.
  const gapRoom = (width - horizontalPadding * 2 - keySize * 3) / 2
  const keyGap = clamp(Math.min(width * 0.06, gapRoom), 8, 28)
  return {
    horizontalPadding,
    keySize,
    keyGap,
    keyFontSize: clamp(keySize * 0.38, 18, 26),
    keyIconSize: clamp(keySize * 0.42, 20, 28),
    rowGap: clamp(height * 0.012, 6, 16),
    amountFontSize: clamp(Math.min(width * 0.12, height * 0.06), 32, 56),
    buttonHeight: clamp(height * 0.065, SIZING.BUTTON_HEIGHT_DEFAULT, SIZING.BUTTON_HEIGHT_LARGE),
  }
}

type ScreenMetrics = ReturnType<typeof getScreenMetrics>

export function AddMoneyScreen({ onBack, onAddMoney, initialAmount, headerLabel, primaryCtaLabel }: AddMoneyScreenProps) {
  const [amount, setAmount] = useState<string>(initialAmount || "0")
  const {
    isProcessing,
    isApplePayAvailable,
    error, setError,
    successInfo, setSuccessInfo,
    pendingInfo, setPendingInfo,
    showPaymentMethodsModal, setShowPaymentMethodsModal,
    primaryCardPaymentMethod, stripeLoading, stripeError, loadPaymentMethods,
    payWithCard, payWithApplePay, walletName,
  } = useWalletDeposit({ flow: 'wallet_deposit' })
  const { theme } = useAppThemeContext()
  const insets = useSafeAreaInsets()
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const metrics = useMemo(() => getScreenMetrics(windowWidth, windowHeight), [windowWidth, windowHeight])
  const styles = useMemo(() => makeStyles(theme, metrics), [theme, metrics])

  const handleNumberPress = (num: number) => {
    hapticFeedback.selection()
    if (amount === "0") {
      setAmount(num.toString())
    } else {
      // Limit to 2 decimal places and reasonable length
      if (amount.includes(".")) {
        const parts = amount.split(".")
        if (parts[1].length < 2) {
          setAmount(amount + num.toString())
        }
      } else if (amount.length < 8) {
        setAmount(amount + num.toString())
      }
    }
  }

  const handleDecimalPress = () => {
    hapticFeedback.selection()
    if (!amount.includes(".")) {
      setAmount(amount + ".")
    }
  }

  const handleDeletePress = () => {
    hapticFeedback.selection()
    if (amount.length > 1) {
      setAmount(amount.slice(0, -1))
    } else {
      setAmount("0")
    }
  }

  const numericAmount = Number.parseFloat(amount)

  // A failed charge says exactly what happened (the same copy the hire sheet
  // shows), not a generic "check your payment details".
  const paymentFailure = error?.type === 'payment' ? error.failure : undefined
  const failureCopy =
    error?.type === 'payment' ? describePaymentFailure(paymentFailure, { walletName }) : null
  const canRetryPayment =
    !isBlockedCardFailure(paymentFailure) && failureCopy?.action !== 'check_status'
  const bannerError = failureCopy
    ? {
        type: 'payment' as const,
        title: failureCopy.title,
        message: failureCopy.message,
        action: 'Try Again',
        retryable: canRetryPayment,
      }
    : getUserFriendlyError(error || stripeError)
  // Retry the method that failed: "Try Again" after Apple Pay must not charge
  // the saved card instead.
  const retryPayment = canRetryPayment
    ? () =>
        paymentFailure?.payment_method_type === 'apple_pay'
          ? payWithApplePay(numericAmount)
          : payWithCard(numericAmount)
    : undefined

  const handleCardPayment = async () => {
    hapticFeedback.light()
    await payWithCard(numericAmount)
  }

  const handleApplePayPress = async () => {
    hapticFeedback.light()
    await payWithApplePay(numericAmount)
  }

  const hasPaymentMethod = !!primaryCardPaymentMethod
  // "Visually enabled" mirrors the tap-disabled condition below so the CTA's
  // color communicates whether tapping it will do something right now.
  const primaryVisuallyEnabled = (numericAmount > 0 || !hasPaymentMethod) && !isProcessing && !stripeLoading
  const primaryDisabled = (numericAmount <= 0 && hasPaymentMethod) || isProcessing || stripeLoading

  // Apple's HIG calls for a black Apple Pay button on light backgrounds and a
  // white one on dark backgrounds, so the mark stays crisp in both themes.
  const applePayBg = theme.isDark ? '#ffffff' : '#000000'
  const applePayFg = theme.isDark ? '#000000' : '#ffffff'

  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={[styles.header, { paddingTop: insets.top + 8 }]}>
        <TouchableOpacity
          onPress={onBack}
          style={styles.headerButton}
          accessibilityRole="button"
          accessibilityLabel="Close"
        >
          <MaterialIcons name="close" size={24} color={theme.text} />
        </TouchableOpacity>
        <BrandingLogo size="small" />
        <View style={styles.headerButton} />
      </View>

      {/* Amount + keypad. Scrolls instead of overlapping/clipping on short
          screens or with larger accessibility text sizes — the content
          below is fixed-size (64pt keys) and can't shrink to fit, so it must
          never be forced into a box smaller than its natural height. */}
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {/* Amount Display */}
        <View style={styles.amountSection}>
          <Text style={styles.amountLabel}>{headerLabel || 'ADD CASH'}</Text>
          <Text
            style={styles.amountText}
            accessibilityRole="text"
            accessibilityLabel={`Amount, $${amount}`}
          >
            ${amount}
          </Text>
          {/* Two balances: added money is for posting bounties; it can go back
              to the card, but only earned money can be cashed out. */}
          <Text style={styles.topUpNote} testID="add-money-topup-note">
            {WALLET_COPY.topUpNote}
          </Text>
        </View>

        {/* Error Display */}
        {(error || stripeError) && (
          <View style={styles.errorWrapper}>
            <ErrorBanner
              error={bannerError}
              onDismiss={() => {
                setError(null)
                if (stripeError) loadPaymentMethods().catch(() => { })
              }}
              onAction={error?.type === 'payment'
                ? retryPayment
                : (stripeError ? () => loadPaymentMethods() : undefined)}
            />
          </View>
        )}

        {/* Keypad */}
        <View style={styles.keypadSection}>
          {KEYPAD_ROWS.map((row, idx) => (
            <View key={idx} style={styles.keypadRow}>
              {row.map((num) => (
                <TouchableOpacity
                  key={num}
                  style={styles.keypadKey}
                  onPress={() => handleNumberPress(num)}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityLabel={`Enter ${num}`}
                >
                  <Text style={styles.keypadKeyText}>{num}</Text>
                </TouchableOpacity>
              ))}
            </View>
          ))}
          <View style={styles.keypadRow}>
            <TouchableOpacity
              style={styles.keypadKey}
              onPress={handleDecimalPress}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel="Enter decimal point"
            >
              <Text style={styles.keypadKeyText}>.</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.keypadKey}
              onPress={() => handleNumberPress(0)}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel="Enter 0"
            >
              <Text style={styles.keypadKeyText}>0</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.keypadKey}
              onPress={handleDeletePress}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel="Delete last digit"
            >
              <MaterialIcons name="backspace" size={metrics.keyIconSize} color={theme.textSecondary} />
            </TouchableOpacity>
          </View>
        </View>
      </ScrollView>

      {/* Actions. The floating BottomNav is position:absolute and overlays this
          screen, so the footer has to clear its visible height as well as the
          device safe area — same treatment as withdraw-with-bank-screen and
          instant-cash-out-screen. Padding it with only insets.bottom left both
          buttons hidden underneath the nav bar. */}
      <View style={[styles.actions, { paddingBottom: getBottomNavBaseClearance(insets.bottom, 16) }]}>
        {/* Apple Pay button (iOS only).
            Always rendered on iOS — even when no card is provisioned in the
            Wallet app — so the Apple Pay integration is discoverable (the tap
            handler re-checks availability and guides the user to set it up).
            This keeps the integration locatable for App Store review per
            Guideline 2.1. */}
        {Platform.OS === 'ios' && (
          <TouchableOpacity
            style={[styles.applePayButton, { backgroundColor: applePayBg }]}
            onPress={handleApplePayPress}
            disabled={numericAmount <= 0 || isProcessing}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel="Pay with Apple Pay"
            accessibilityState={{ disabled: numericAmount <= 0 || isProcessing, busy: isProcessing }}
          >
            {isProcessing ? (
              <>
                <ActivityIndicator size="small" color={applePayFg} style={styles.buttonSpinner} />
                <Text style={[styles.applePayButtonText, { color: applePayFg }]}>Processing...</Text>
              </>
            ) : (
              <>
                <MaterialIcons name="apple" size={22} color={applePayFg} />
                <Text style={[styles.applePayButtonText, { color: applePayFg, marginLeft: 6 }]}>Pay</Text>
              </>
            )}
          </TouchableOpacity>
        )}

        {/* Primary CTA: "Add Money" once a payment method exists, or
            "Link Payment Method" to set one up first. */}
        <TouchableOpacity
          style={[
            styles.primaryButton,
            !primaryVisuallyEnabled && styles.primaryButtonMuted,
          ]}
          disabled={primaryDisabled}
          onPress={!hasPaymentMethod ? () => setShowPaymentMethodsModal(true) : handleCardPayment}
          activeOpacity={0.85}
          accessibilityRole="button"
          accessibilityLabel={!hasPaymentMethod ? 'Link a payment method' : 'Add money to wallet'}
          accessibilityState={{ disabled: primaryDisabled, busy: isProcessing || stripeLoading }}
        >
          {isProcessing || stripeLoading ? (
            <>
              <ActivityIndicator size="small" color={ON_PRIMARY_TEXT} style={styles.buttonSpinner} />
              <Text style={styles.primaryButtonText}>
                {stripeLoading ? "Checking Methods..." : "Processing..."}
              </Text>
            </>
          ) : (
            <Text style={styles.primaryButtonText}>
              {!hasPaymentMethod
                ? "Link Payment Method"
                : primaryCtaLabel
                  ? primaryCtaLabel(numericAmount)
                  : "Add Money"}
            </Text>
          )}
        </TouchableOpacity>

        {/* Hint for new users */}
        {!hasPaymentMethod && !stripeLoading && !stripeError && (
          <Text style={styles.hintText}>
            Link a card to add funds to your wallet, or use Apple Pay on iPhone.
          </Text>
        )}
      </View>

      {/* Payment Methods Modal */}
      {showPaymentMethodsModal && (
        <PaymentMethodsModal
          isOpen={showPaymentMethodsModal}
          onClose={() => {
            setShowPaymentMethodsModal(false)
            // Refresh payment methods after closing
            loadPaymentMethods()
          }}
          onBackdropPress={() => {
            // If user taps the shaded area, close modal and return to wallet screen
            setShowPaymentMethodsModal(false)
            loadPaymentMethods()
            onBack?.()
          }}
        />
      )}

      {/* Success confirmation — blocks like the Alert.alert it replaced;
          onAddMoney only fires once the user acknowledges.
          Deliberately does NOT also call onBack here: onAddMoney is fully
          responsible for whatever happens next (every current caller already
          dismisses/transitions itself inside its own onAddMoney handler — see
          wallet-screen.tsx, postings-screen.tsx, CreateBounty/index.tsx).
          onBack is reserved for genuine cancel/close (the header button, the
          payment-methods-modal backdrop). Calling both here previously meant
          onBack's unconditional "go back to the insufficient-balance gate"
          would fire immediately after onAddMoney had already determined the
          bounty was fully funded, silently re-opening the gate every time a
          top-up fully funded the amount in one shot. */}
      <FeedbackModal
        visible={!!successInfo}
        variant="success"
        title="Success!"
        message={successInfo ? buildDepositSuccessMessage(successInfo) : ''}
        actionLabel="OK"
        onDismiss={() => {
          const info = successInfo
          setSuccessInfo(null)
          if (info) {
            onAddMoney?.(info.amount)
          }
        }}
      />

      {/* A charge whose result is unknown. No "Try again": paying again could
          charge twice. Leaving this screen is the way out; the wallet shows
          the money once Stripe confirms it. */}
      <FeedbackModal
        visible={!!pendingInfo}
        variant="warning"
        title="Not confirmed yet"
        message={`We couldn't confirm your $${(pendingInfo?.amount ?? 0).toFixed(2)} payment yet. Check your wallet before trying again.`}
        actionLabel="OK"
        onDismiss={() => {
          setPendingInfo(null)
          onBack?.()
        }}
      />
    </View>
  )
}

function makeStyles(theme: AppTheme, metrics: ScreenMetrics) {
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.background,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: SPACING.SCREEN_HORIZONTAL,
      paddingBottom: SPACING.COMPACT_GAP,
    },
    headerButton: {
      width: SIZING.MIN_TOUCH_TARGET,
      height: SIZING.MIN_TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
    },
    scroll: {
      flex: 1,
    },
    scrollContent: {
      flexGrow: 1,
      justifyContent: 'center',
      paddingBottom: SPACING.COMPACT_GAP,
    },
    amountSection: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: SPACING.COMPACT_GAP,
      gap: 4,
    },
    amountLabel: {
      color: theme.primaryLight,
      fontSize: TYPOGRAPHY.SIZE_XSMALL,
      fontWeight: 'bold',
      letterSpacing: TYPOGRAPHY.LETTER_SPACING_WIDER,
      textTransform: 'uppercase',
    },
    amountText: {
      color: theme.text,
      fontSize: metrics.amountFontSize,
      fontWeight: '800',
    },
    errorWrapper: {
      paddingHorizontal: SPACING.SCREEN_HORIZONTAL,
      marginBottom: SPACING.COMPACT_GAP,
    },
    // Note: no flex:1 / justifyContent:'center' here — this section's content
    // (four rows of fixed keys) can't shrink to fit a squeezed box, and a
    // shrunk flex box with overflow:'visible' (RN's default) lets fixed-size
    // children spill into neighboring sections instead of resizing. Centering
    // is handled by the parent ScrollView's contentContainerStyle instead,
    // which centers when there's extra room and scrolls when there isn't.
    keypadSection: {
      paddingHorizontal: metrics.horizontalPadding,
      paddingVertical: SPACING.COMPACT_GAP,
      gap: metrics.rowGap,
    },
    // Centered with a fixed inter-key gap (not space-between) so key spacing
    // stays proportional to key size regardless of screen width — on a wide
    // device space-between would stretch the gaps disproportionately instead
    // of just giving the centered group more side margin.
    keypadRow: {
      flexDirection: 'row',
      justifyContent: 'center',
      gap: metrics.keyGap,
    },
    keypadKey: {
      width: metrics.keySize,
      height: metrics.keySize,
      borderRadius: metrics.keySize / 2,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.surfaceSecondary,
    },
    keypadKeyText: {
      color: theme.text,
      fontSize: metrics.keyFontSize,
      fontWeight: '600',
    },
    actions: {
      paddingHorizontal: metrics.horizontalPadding,
      paddingTop: SPACING.COMPACT_GAP,
    },
    applePayButton: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: metrics.buttonHeight,
      borderRadius: 999,
      marginBottom: SPACING.ELEMENT_GAP,
    },
    applePayButtonText: {
      fontSize: TYPOGRAPHY.SIZE_BODY,
      fontWeight: '600',
    },
    primaryButton: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: metrics.buttonHeight,
      borderRadius: 999,
      backgroundColor: theme.primary,
    },
    primaryButtonMuted: {
      opacity: 0.45,
    },
    primaryButtonText: {
      color: ON_PRIMARY_TEXT,
      fontSize: TYPOGRAPHY.SIZE_BODY,
      fontWeight: 'bold',
    },
    buttonSpinner: {
      marginRight: 8,
    },
    hintText: {
      color: theme.textSecondary,
      fontSize: TYPOGRAPHY.SIZE_XSMALL,
      textAlign: 'center',
      marginTop: SPACING.ELEMENT_GAP,
      paddingHorizontal: SPACING.SECTION_GAP,
    },
    topUpNote: {
      color: theme.textSecondary,
      fontSize: TYPOGRAPHY.SIZE_SMALL,
      textAlign: 'center',
      marginTop: SPACING.COMPACT_GAP,
      paddingHorizontal: SPACING.SECTION_GAP,
    },
  })
}
