"use client"

import { MaterialIcons } from "@expo/vector-icons"
import { useEffect, useMemo, useState } from "react"
import { ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useAuthContext } from "../hooks/use-auth-context"
import { stripeService } from "../lib/services/stripe-service"
import { useStripe } from "../lib/stripe-context"
import { supabase } from "../lib/supabase"
import { useAppThemeContext } from "../lib/themes/AppThemeContext"
import type { AppTheme } from "../lib/themes/types"
import { withAlpha } from "../lib/utils"
import { FeedbackModal, type FeedbackVariant } from "./ui/feedback-modal"
import PaymentElementWrapper from "./payment-element-wrapper"

interface AddCardModalProps {
  onBack: () => void
  onSave?: (cardData?: CardData) => void
  /**
   * When embedded is true the component renders inline (no backdrop/sheet)
   * This is used when the AddCardModal is shown inside another modal
   * (e.g. PaymentMethodsModal). Default: false
   */
  embedded?: boolean
  /**
   * When usePaymentElement is true, uses Stripe's Payment Element
   * for better PCI compliance. Requires native SDK support.
   * Default: false (falls back to manual card input)
   */
  usePaymentElement?: boolean
}

interface CardData {
  cardNumber: string
  cardholderName: string
  expiryDate: string
  securityCode: string
}

export function AddCardModal({ onBack, onSave, embedded = false, usePaymentElement = false }: AddCardModalProps) {
  const [cardNumber, setCardNumber] = useState("")
  const [cardholderName, setCardholderName] = useState("")
  const [expiryDate, setExpiryDate] = useState("")
  const [securityCode, setSecurityCode] = useState("")
  const [isLoading, setIsLoading] = useState(false)
  const [cardErrors, setCardErrors] = useState<{ [key: string]: string }>({})
  const [setupIntentSecret, setSetupIntentSecret] = useState<string | null>(null)
  const [isCreatingSetupIntent, setIsCreatingSetupIntent] = useState(false)
  const [isSDKAvailable, setIsSDKAvailable] = useState<boolean>(false)
  const [sdkChecked, setSdkChecked] = useState<boolean>(false)
  // Why the secure card form could not be opened. Shown with "Try again";
  // there is no fallback form, because a card typed into one is never saved.
  const [setupError, setSetupError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ variant: FeedbackVariant; title: string; message: string; onOk?: () => void } | null>(null)

  const { createPaymentMethod, loadPaymentMethods, error: stripeError } = useStripe()
  const { session, isAuthStale, attemptRefresh, isLoading: isAuthLoading } = useAuthContext()
  const { theme } = useAppThemeContext()
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const insets = useSafeAreaInsets()
  // Guarantee the action button / form bottom clears the home indicator and
  // the rounded sheet edge on larger devices (e.g. iPad), where the modal is
  // taller and the bottom controls were previously clipped (App Review 4).
  const bottomInset = Math.max(insets.bottom, 16)

  // Refresh payment methods with retry logic
  // Let Stripe SDK and network stack handle timeouts naturally
  const refreshPaymentMethodsWithRetry = async (totalAttempts = 3, baseDelayMs = 600): Promise<void> => {
    let lastErr: any
    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      try {
        await loadPaymentMethods()
        return
      } catch (e) {
        lastErr = e
        // Skip backoff after the last attempt
        if (attempt < totalAttempts - 1) {
          // brief backoff using provided base delay
          const backoff = Math.min(baseDelayMs * Math.pow(2, attempt), 4000)
          await new Promise(r => setTimeout(r, backoff))
        }
      }
    }
    // Swallow final error but log for diagnostics
    console.warn('[AddCardModal] loadPaymentMethods failed after all attempts:', lastErr)
  }

  // Determine if native Stripe SDK is available; prefer Payment Element when available
  useEffect(() => {
    let mounted = true
    const init = async () => {
      try {
        await stripeService.initialize()
        if (mounted) setIsSDKAvailable(stripeService.isSDKAvailable())
      } catch (e) {
        if (mounted) setIsSDKAvailable(false)
      } finally {
        if (mounted) setSdkChecked(true)
      }
    }
    init()
    return () => { mounted = false }
  }, [])

  const shouldUsePaymentElement = usePaymentElement || isSDKAvailable

  // Create SetupIntent for Payment Element mode.
  // Wait for auth to finish loading and for the session token to be valid before
  // making the request — avoids a 401 from a stale/wrong-project JWT on first render.
  // Adding session?.access_token to deps ensures an automatic retry after token refresh.
  // Clearing setupError ("Try again") runs it again.
  useEffect(() => {
    if (
      shouldUsePaymentElement &&
      !setupError &&
      !setupIntentSecret &&
      !isAuthLoading &&
      !isAuthStale &&
      session?.access_token
    ) {
      // Guard: if the session token is already expired, skip this render and wait
      // for supabase-js to auto-refresh and fire onAuthStateChange → state update,
      // which will re-run this effect with the new session?.access_token value.
      if (session.expires_at !== undefined && Math.floor(Date.now() / 1000) >= session.expires_at - 30) {
        return;
      }
      createSetupIntent()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldUsePaymentElement, setupError, isAuthLoading, isAuthStale, session?.access_token])

  const createSetupIntent = async () => {
    console.log('Session before createSetupIntent:', {
      hasSession: !!session,
      hasToken: !!session?.access_token,
      expiresAt: session?.expires_at,
    });
    
    if (!session?.access_token) {
      setFeedback({ variant: 'error', title: 'Error', message: 'Please sign in to add a payment method' })
      return
    }

    setIsCreatingSetupIntent(true)
    try {
      // If the session token is expired or within 30 s of expiry, pass undefined so
      // invokePayments calls supabase.auth.getSession() internally to get a fresh token.
      // Otherwise pass the React-state token directly to bypass the supabase-js
      // internal lock (which can block getSession() for up to 5 s under race conditions).
      const tokenIsStale =
        session.expires_at !== undefined &&
        Math.floor(Date.now() / 1000) >= session.expires_at - 30

      let setupIntent
      try {
        setupIntent = await stripeService.createSetupIntent(
          tokenIsStale ? undefined : (session?.access_token || undefined)
        )
      } catch (firstErr: any) {
        // On 401 (expired/invalid token), refresh the session and retry once.
        // Use refreshSession() directly and take the token from its result —
        // getSession() can return a stale cached token from the supabase-js
        // internal session lock, while refreshSession() makes a real server
        // call and returns the guaranteed-fresh token.
        if (firstErr?.code === '401') {
          const { data: refreshData } = await supabase.auth.refreshSession()
          const freshToken = refreshData?.session?.access_token
          if (!freshToken) {
            console.warn('[AddCardModal] Token refresh returned no session')
            setSetupError('Please sign in again to add a card.')
            return
          }
          try {
            setupIntent = await stripeService.createSetupIntent(freshToken)
          } catch (retryErr: any) {
            // Second 401 even with a fresh token — the edge function may be
            // temporarily unavailable (cold start, Supabase auth service hiccup).
            console.warn('[AddCardModal] Setup intent failed after token refresh', retryErr)
            setSetupError("We couldn't open the secure card form. Please try again.")
            return
          }
        } else {
          throw firstErr
        }
      }
      const clientSecret = setupIntent.client_secret

      // Log detected key mode for debugging
      // This helps diagnose configuration issues during development
      // Note: __DEV__ is a React Native global constant that is true in development mode
      if (__DEV__) {
        const publishableKeyMode = stripeService.getPublishableKeyMode()
        console.log('[AddCardModal] Publishable key mode:', publishableKeyMode)
        if (publishableKeyMode === 'unknown') {
          console.warn('[AddCardModal] Could not detect publishable key mode. Please verify EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY is set correctly.')
        }
      }

      setSetupIntentSecret(clientSecret)
    } catch (error) {
      console.error('[AddCardModal] SetupIntent creation error:', error)

      // Parse error for better user messaging. Configuration problems keep
      // their own explanation; anything else gets plain copy, never raw text.
      const errorMessage = stripeService.parseStripeError(error)
      const isConfigError = errorMessage.toLowerCase().includes('configuration') ||
        errorMessage.toLowerCase().includes('publishable key') ||
        errorMessage.toLowerCase().includes('secret key') ||
        errorMessage.toLowerCase().includes('different modes')
      const isConnectionError = /connect|connection|timed out|unavailable/i.test(errorMessage)

      setSetupError(
        isConfigError || isConnectionError
          ? errorMessage
          : "We couldn't open the secure card form. Please try again."
      )
    } finally {
      setIsCreatingSetupIntent(false)
    }
  }

  const handlePaymentElementSuccess = async () => {
    // Brief delay to allow Stripe's backend to make the new payment method available
    await new Promise(r => setTimeout(r, 500))
    // Refresh payment methods after successful save
    await refreshPaymentMethodsWithRetry(3, 1000)

    setFeedback({
      variant: 'success',
      title: 'Success',
      message: 'Payment method added successfully!',
      onOk: () => {
        // Notify parent so it can trigger its own refresh and close the add-card view
        if (onSave) onSave()
        else onBack()
      },
    })
  }

  const handlePaymentElementError = (error: any) => {
    if (error.type === 'canceled') {
      // User cancelled, just go back
      return
    }
    setFeedback({ variant: 'error', title: 'Error', message: error.message || 'Failed to add payment method' })
  }

  const formatCardNumber = (value: string) => {
    const digits = value.replace(/\D/g, "")
    const groups = []

    for (let i = 0; i < digits.length && i < 16; i += 4) {
      groups.push(digits.slice(i, i + 4))
    }

    return groups.join(" ")
  }

  const handleCardNumberChange = (value: string) => {
    const formatted = formatCardNumber(value)
    setCardNumber(formatted)

    // Clear error when user starts typing
    if (cardErrors.cardNumber) {
      setCardErrors(prev => {
        const { cardNumber, ...rest } = prev
        return rest
      })
    }

    // Basic validation
    const cleanNumber = value.replace(/\s/g, '')
    if (cleanNumber.length > 0 && !stripeService.validateCardNumber(cleanNumber)) {
      setCardErrors(prev => ({ ...prev, cardNumber: 'Invalid card number' }))
    }
  }

  const handleExpiryDateChange = (value: string) => {
    const digitsOnly = value.replace(/\D/g, "")
    if (digitsOnly.length <= 4) {
      const month = digitsOnly.slice(0, 2)
      const year = digitsOnly.slice(2, 4)

      if (digitsOnly.length <= 2) {
        setExpiryDate(digitsOnly)
      } else {
        setExpiryDate(`${month}/${year}`)
      }

      // Clear error when user starts typing
      if (cardErrors.expiryDate) {
        setCardErrors(prev => {
          const { expiryDate, ...rest } = prev
          return rest
        })
      }

      // Validate expiry date
      if (digitsOnly.length === 4) {
        const monthNum = parseInt(month)
        const yearNum = parseInt('20' + year)
        const currentYear = new Date().getFullYear()
        const currentMonth = new Date().getMonth() + 1

        if (monthNum < 1 || monthNum > 12) {
          setCardErrors(prev => ({ ...prev, expiryDate: 'Invalid month' }))
        } else if (yearNum < currentYear || (yearNum === currentYear && monthNum < currentMonth)) {
          setCardErrors(prev => ({ ...prev, expiryDate: 'Card has expired' }))
        }
      }
    }
  }

  const handleSave = async () => {
    setIsLoading(true)
    setCardErrors({})

    try {
      // Validate all fields
      const errors: { [key: string]: string } = {}

      if (!cardNumber || cardNumber.length < 19) {
        errors.cardNumber = 'Please enter a valid card number'
      }

      if (!cardholderName.trim()) {
        errors.cardholderName = 'Please enter the cardholder name'
      }

      if (!expiryDate || expiryDate.length < 5) {
        errors.expiryDate = 'Please enter a valid expiry date'
      }

      if (!securityCode || securityCode.length < 3) {
        errors.securityCode = 'Please enter a valid security code'
      }

      if (Object.keys(errors).length > 0) {
        setCardErrors(errors)
        return
      }

      // Create payment method through Stripe
      const paymentMethod = await createPaymentMethod({
        cardNumber,
        cardholderName,
        expiryDate,
        securityCode,
      })

      // Call onSave callback
      if (onSave) {
        onSave({
          cardNumber,
          cardholderName,
          expiryDate,
          securityCode,
        })
      }

      // Show success and close modal
      setFeedback({ variant: 'success', title: 'Success', message: 'Payment method added successfully!', onOk: onBack })

    } catch (error) {
      setFeedback({ variant: 'error', title: 'Error', message: error instanceof Error ? error.message : 'Failed to add payment method' })
    } finally {
      setIsLoading(false)
    }
  }

  const isFormValid =
    cardNumber.length >= 19 &&
    cardholderName.trim() !== "" &&
    expiryDate.length >= 5 &&
    securityCode.length >= 3 &&
    Object.keys(cardErrors).length === 0

  // Outside development there is no way to save a card without the native
  // SDK, so no form is offered rather than one that only looks like it works.
  const cardEntryUnavailable = sdkChecked && !shouldUsePaymentElement && !__DEV__
  const statusError =
    setupError ??
    (cardEntryUnavailable ? "Adding a card isn't available on this device right now. Nothing was saved." : null)

  // Render the loading or error state around the Payment Element
  if (
    !sdkChecked ||
    statusError ||
    (shouldUsePaymentElement && (isCreatingSetupIntent || !setupIntentSecret))
  ) {
    return (
      <View style={embedded ? [embeddedStyles.container, { backgroundColor: theme.background }] : styles.overlayContainer}>
        {embedded ? (
          <View style={embeddedStyles.navBar}>
            <TouchableOpacity onPress={onBack} style={embeddedStyles.backButton} accessibilityRole="button" accessibilityLabel="Back">
              <MaterialIcons name="arrow-back" size={22} color={theme.text} />
            </TouchableOpacity>
            <Text style={[embeddedStyles.title, { color: theme.text }]}>Add Card</Text>
            <View style={{ width: 44 }} />
          </View>
        ) : (
          <View style={styles.sheet}>
            <View style={styles.navBar}>
              <TouchableOpacity
                accessibilityRole="button"
                accessibilityLabel="Close add card"
                onPress={onBack}
                style={styles.navButton}
              >
                <MaterialIcons name="close" size={24} color={theme.text} />
              </TouchableOpacity>
              <Text style={styles.navTitle}>Add Card</Text>
              <View style={styles.navButtonPlaceholder} />
            </View>
          </View>
        )}
        {statusError ? (
          <View style={[embedded ? null : { flex: 1 }, { justifyContent: 'center', alignItems: 'center', padding: 40 }]} accessibilityRole="alert">
            <MaterialIcons name="error-outline" size={36} color={theme.error} />
            <Text style={{ color: theme.text, marginTop: 16, fontSize: 16, textAlign: 'center' }}>
              {statusError}
            </Text>
            {setupError ? (
              <TouchableOpacity
                onPress={() => setSetupError(null)}
                style={[styles.primaryButton, { alignSelf: 'stretch', marginTop: 24 }]}
                accessibilityRole="button"
                accessibilityLabel="Try again"
              >
                <Text style={styles.primaryButtonText}>Try again</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        ) : (
          <View style={[embedded ? null : { flex: 1 }, { justifyContent: 'center', alignItems: 'center', padding: 40 }]}>
            <ActivityIndicator size="large" color={theme.primary} />
            <Text style={{ color: theme.textSecondary, marginTop: 16, fontSize: 16 }}>
              Preparing secure payment form...
            </Text>
          </View>
        )}
      </View>
    )
  }

  // Render Payment Element mode
  if (shouldUsePaymentElement) {
    // Render with PaymentElementWrapper
    const paymentElementContent = (
      <PaymentElementWrapper
        clientSecret={setupIntentSecret!}
        mode="setup"
        onSuccess={handlePaymentElementSuccess}
        onError={handlePaymentElementError}
        onCancel={onBack}
        showApplePay={true}
        showGooglePay={true}
        buttonText="Save Card"
        merchantDisplayName="BountyExpo"
      />
    )

    if (embedded) {
      return (
        <View style={[embeddedStyles.container, { backgroundColor: theme.background }]}>
          <View style={embeddedStyles.navBar}>
            <TouchableOpacity onPress={onBack} style={embeddedStyles.backButton} accessibilityRole="button" accessibilityLabel="Back">
              <MaterialIcons name="arrow-back" size={22} color={theme.text} />
            </TouchableOpacity>
            <Text style={[embeddedStyles.title, { color: theme.text }]}>Add Card</Text>
            <View style={{ width: 44 }} />
          </View>
          <ScrollView
            style={embeddedStyles.scroll}
            contentContainerStyle={{ paddingBottom: bottomInset }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <View style={{ marginHorizontal: theme.spacing.lg, marginTop: theme.spacing.md }}>
              {paymentElementContent}
            </View>
          </ScrollView>
          <FeedbackModal
            visible={!!feedback}
            variant={feedback?.variant ?? 'success'}
            title={feedback?.title ?? ''}
            message={feedback?.message ?? ''}
            onDismiss={() => {
              const onOk = feedback?.onOk
              setFeedback(null)
              onOk?.()
            }}
          />
        </View>
      )
    }

    return (
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.overlayContainer}
      >
        <View style={styles.sheet}>
          <View style={styles.navBar}>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="Close add card"
              onPress={onBack}
              style={styles.navButton}
            >
              <MaterialIcons name="close" size={24} color={theme.text} />
            </TouchableOpacity>
            <Text style={styles.navTitle}>Add Card</Text>
            <View style={styles.navButtonPlaceholder} />
          </View>
          <ScrollView
            style={styles.contentScroll}
            contentContainerStyle={{ paddingBottom: bottomInset }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <View style={{ marginHorizontal: theme.spacing.lg, marginTop: theme.spacing.md }}>
              {paymentElementContent}
            </View>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    )
  }

  if (embedded) {
    // Render inline when embedded inside another modal
    return (
      <View style={[embeddedStyles.container, { backgroundColor: theme.background }]}>
        <View style={embeddedStyles.navBar}>
          <TouchableOpacity onPress={onBack} style={embeddedStyles.backButton} accessibilityRole="button" accessibilityLabel="Back">
            <MaterialIcons name="arrow-back" size={22} color={theme.text} />
          </TouchableOpacity>
          <Text style={[embeddedStyles.title, { color: theme.text }]}>Add Card</Text>
          <View style={{ width: 44 }} />
        </View>

        <ScrollView style={embeddedStyles.scroll} contentContainerStyle={[styles.contentContainer, { paddingBottom: 40 + bottomInset }]} keyboardShouldPersistTaps="handled">
          <Text style={styles.instructions}>Enter your card details. Data updates as you type.</Text>

          <View style={styles.previewCard}>
            <View style={styles.previewLogosRow}>
              <View style={styles.brandLogoPrimary} />
              <View style={styles.brandLogoSecondary} />
            </View>
            <Text style={styles.previewNumber}>{cardNumber || '1244 1234 1345 3255'}</Text>
            <View style={styles.previewFooterRow}>
              <View style={styles.previewMetaBlock}>
                <Text style={styles.previewMetaLabel}>Name</Text>
                <Text style={styles.previewMetaValue}>{cardholderName || 'Yessie'}</Text>
              </View>
              <View style={styles.previewMetaBlock}>
                <Text style={styles.previewMetaLabel}>Expires</Text>
                <Text style={styles.previewMetaValue}>{expiryDate || 'MM/YY'}</Text>
              </View>
            </View>
          </View>

          <View style={styles.formFieldBlock}>
            <Text style={styles.fieldLabel}>Card Number</Text>
            <TextInput
              value={cardNumber}
              onChangeText={handleCardNumberChange}
              placeholder="1244 1234 1345 3255"
              maxLength={19}
              keyboardType="numeric"
              style={[styles.textInput, cardErrors.cardNumber && styles.textInputError]}
              placeholderTextColor={theme.textDisabled}
            />
            {cardErrors.cardNumber && <Text style={styles.errorText}>{cardErrors.cardNumber}</Text>}
          </View>

          <View style={styles.formFieldBlock}>
            <Text style={styles.fieldLabel}>Cardholder Name</Text>
            <TextInput
              value={cardholderName}
              onChangeText={(text) => {
                setCardholderName(text)
                if (cardErrors.cardholderName) setCardErrors(prev => {
                  const { cardholderName, ...rest } = prev
                  return rest
                })
              }}
              placeholder="Yessie"
              style={[styles.textInput, cardErrors.cardholderName && styles.textInputError]}
              placeholderTextColor={theme.textDisabled}
            />
            {cardErrors.cardholderName && <Text style={styles.errorText}>{cardErrors.cardholderName}</Text>}
          </View>

          <View style={styles.inlineRow}>
            <View style={[styles.formFieldBlock, styles.inlineHalf]}>
              <Text style={styles.fieldLabel}>Expiry Date</Text>
              <TextInput
                value={expiryDate}
                onChangeText={handleExpiryDateChange}
                placeholder="MM/YY"
                maxLength={5}
                keyboardType="numeric"
                style={[styles.textInput, cardErrors.expiryDate && styles.textInputError]}
                placeholderTextColor={theme.textDisabled}
              />
              {cardErrors.expiryDate && <Text style={styles.errorText}>{cardErrors.expiryDate}</Text>}
            </View>
            <View style={[styles.formFieldBlock, styles.inlineHalf]}>
              <Text style={styles.fieldLabel}>Security Code</Text>
              <TextInput
                value={securityCode}
                onChangeText={(text) => {
                  const cleaned = text.replace(/\D/g, '').slice(0, 4)
                  setSecurityCode(cleaned)
                  if (cardErrors.securityCode) setCardErrors(prev => {
                    const { securityCode, ...rest } = prev
                    return rest
                  })
                }}
                placeholder="•••"
                maxLength={4}
                secureTextEntry
                keyboardType="numeric"
                style={[styles.textInput, cardErrors.securityCode && styles.textInputError]}
                placeholderTextColor={theme.textDisabled}
              />
              {cardErrors.securityCode && <Text style={styles.errorText}>{cardErrors.securityCode}</Text>}
            </View>
          </View>

          <TouchableOpacity
            onPress={handleSave}
            disabled={!isFormValid || isLoading}
            style={[styles.primaryButton, (!isFormValid || isLoading) && styles.primaryButtonDisabled]}
            accessibilityRole="button"
            accessibilityLabel="Save card"
          >
            {isLoading ? (
              <>
                <ActivityIndicator size="small" color={theme.background} style={{ marginRight: 8 }} />
                <Text style={styles.primaryButtonText}>Adding Card...</Text>
              </>
            ) : (
              <Text style={styles.primaryButtonText}>Save Card</Text>
            )}
          </TouchableOpacity>
          {stripeError && (
            <View style={styles.inlineErrorBanner}>
              <Text style={styles.inlineErrorText}>{stripeError}</Text>
            </View>
          )}
        </ScrollView>
        <FeedbackModal
          visible={!!feedback}
          variant={feedback?.variant ?? 'success'}
          title={feedback?.title ?? ''}
          message={feedback?.message ?? ''}
          onDismiss={() => {
            const onOk = feedback?.onOk
            setFeedback(null)
            onOk?.()
          }}
        />
      </View>
    )
  }

  // Non-embedded: render as overlay bottom sheet
  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      style={styles.overlayContainer}
    >
      <View style={styles.sheet}>
        {/* iOS-style nav bar */}
        <View style={styles.navBar}>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="Close add card"
            onPress={onBack}
            style={styles.navButton}
          >
            <MaterialIcons name="close" size={24} color={theme.text} />
          </TouchableOpacity>
          <Text style={styles.navTitle}>Add Card</Text>
          <View style={styles.navButtonPlaceholder} />
        </View>

        <ScrollView
          style={styles.contentScroll}
          contentContainerStyle={[styles.contentContainer, { paddingBottom: 40 + bottomInset }]}
          keyboardShouldPersistTaps="handled"
        >
          <Text style={styles.instructions}>Enter your card details. Data updates as you type.</Text>

          <View style={styles.previewCard}>
            <View style={styles.previewLogosRow}>
              <View style={styles.brandLogoPrimary} />
              <View style={styles.brandLogoSecondary} />
            </View>
            <Text style={styles.previewNumber}>{cardNumber || '1244 1234 1345 3255'}</Text>
            <View style={styles.previewFooterRow}>
              <View style={styles.previewMetaBlock}>
                <Text style={styles.previewMetaLabel}>Name</Text>
                <Text style={styles.previewMetaValue}>{cardholderName || 'Yessie'}</Text>
              </View>
              <View style={styles.previewMetaBlock}>
                <Text style={styles.previewMetaLabel}>Expires</Text>
                <Text style={styles.previewMetaValue}>{expiryDate || 'MM/YY'}</Text>
              </View>
            </View>
          </View>

          <View style={styles.formFieldBlock}>
            <Text style={styles.fieldLabel}>Card Number</Text>
            <TextInput
              value={cardNumber}
              onChangeText={handleCardNumberChange}
              placeholder="1244 1234 1345 3255"
              maxLength={19}
              keyboardType="numeric"
              style={[styles.textInput, cardErrors.cardNumber && styles.textInputError]}
              placeholderTextColor={theme.textDisabled}
            />
            {cardErrors.cardNumber && <Text style={styles.errorText}>{cardErrors.cardNumber}</Text>}
          </View>

          <View style={styles.formFieldBlock}>
            <Text style={styles.fieldLabel}>Cardholder Name</Text>
            <TextInput
              value={cardholderName}
              onChangeText={(text) => {
                setCardholderName(text)
                if (cardErrors.cardholderName) setCardErrors(prev => {
                  const { cardholderName, ...rest } = prev
                  return rest
                })
              }}
              placeholder="Yessie"
              style={[styles.textInput, cardErrors.cardholderName && styles.textInputError]}
              placeholderTextColor={theme.textDisabled}
            />
            {cardErrors.cardholderName && <Text style={styles.errorText}>{cardErrors.cardholderName}</Text>}
          </View>

          <View style={styles.inlineRow}>
            <View style={[styles.formFieldBlock, styles.inlineHalf]}>
              <Text style={styles.fieldLabel}>Expiry Date</Text>
              <TextInput
                value={expiryDate}
                onChangeText={handleExpiryDateChange}
                placeholder="MM/YY"
                maxLength={5}
                keyboardType="numeric"
                style={[styles.textInput, cardErrors.expiryDate && styles.textInputError]}
                placeholderTextColor={theme.textDisabled}
              />
              {cardErrors.expiryDate && <Text style={styles.errorText}>{cardErrors.expiryDate}</Text>}
            </View>
            <View style={[styles.formFieldBlock, styles.inlineHalf]}>
              <Text style={styles.fieldLabel}>Security Code</Text>
              <TextInput
                value={securityCode}
                onChangeText={(text) => {
                  const cleaned = text.replace(/\D/g, '').slice(0, 4)
                  setSecurityCode(cleaned)
                  if (cardErrors.securityCode) setCardErrors(prev => {
                    const { securityCode, ...rest } = prev
                    return rest
                  })
                }}
                placeholder="•••"
                maxLength={4}
                secureTextEntry
                keyboardType="numeric"
                style={[styles.textInput, cardErrors.securityCode && styles.textInputError]}
                placeholderTextColor={theme.textDisabled}
              />
              {cardErrors.securityCode && <Text style={styles.errorText}>{cardErrors.securityCode}</Text>}
            </View>
          </View>

          <TouchableOpacity
            onPress={handleSave}
            disabled={!isFormValid || isLoading}
            style={[styles.primaryButton, (!isFormValid || isLoading) && styles.primaryButtonDisabled]}
            accessibilityRole="button"
            accessibilityLabel="Save card"
          >
            {isLoading ? (
              <>
                <ActivityIndicator size="small" color={theme.background} style={{ marginRight: 8 }} />
                <Text style={styles.primaryButtonText}>Adding Card...</Text>
              </>
            ) : (
              <Text style={styles.primaryButtonText}>Save Card</Text>
            )}
          </TouchableOpacity>
          {stripeError && (
            <View style={styles.inlineErrorBanner}>
              <Text style={styles.inlineErrorText}>{stripeError}</Text>
            </View>
          )}
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  )
}

const embeddedStyles = StyleSheet.create({
  // The host sheet has no fixed height (only min/max), so `flex: 1` in here
  // resolves to zero height and hides the form. Size to the content instead,
  // and shrink to scroll once the sheet reaches its maxHeight.
  container: { flexShrink: 1, paddingBottom: 24 },
  scroll: { flexGrow: 0, flexShrink: 1 },
  navBar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, paddingVertical: 12 },
  backButton: { padding: 8, minWidth: 44, minHeight: 44, justifyContent: 'center', alignItems: 'center' },
  // Color applied inline from theme at each call site.
  title: { fontSize: 18, fontWeight: '600', textAlign: 'center', flex: 1 },
})

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    overlayContainer: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.55)',
      justifyContent: 'flex-end',
    },
    sheet: {
      backgroundColor: theme.background,
      borderTopLeftRadius: theme.radius['2xl'],
      borderTopRightRadius: theme.radius['2xl'],
      paddingBottom: 12,
      maxHeight: '92%',
    },
    navBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 20,
      paddingTop: Platform.OS === 'ios' ? 20 : 12,
      paddingBottom: 12,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.border,
    },
    navButton: {
      padding: 8,
      minWidth: 44,
      minHeight: 44,
      justifyContent: 'center',
      alignItems: 'center',
    },
    navButtonPlaceholder: { width: 44, height: 44 },
    navTitle: { color: theme.text, fontSize: 18, fontWeight: '600', letterSpacing: 0.5 },
    contentScroll: { flex: 1 },
    contentContainer: { paddingHorizontal: 20, paddingBottom: 40 },
    instructions: { color: theme.textSecondary, fontSize: 13, marginBottom: 16 },
    // Card-face mockup — intentionally stays a fixed dark navy regardless of app
    // theme (like the face of a physical card), so its accent text below is
    // fixed-light rather than theme-derived to guarantee contrast against it.
    previewCard: {
      backgroundColor: theme.background,
      borderRadius: 16,
      padding: 16,
      marginBottom: 24,
      ...theme.shadows.sm,
    },
    previewLogosRow: { flexDirection: 'row', marginBottom: 12 },
    brandLogoPrimary: { height: 32, width: 32, borderRadius: 16, backgroundColor: theme.error },
    brandLogoSecondary: { height: 32, width: 32, borderRadius: 16, backgroundColor: theme.warning, marginLeft: -10 },
    previewNumber: { color: theme.text, fontSize: 18, letterSpacing: 2, fontWeight: '600', marginBottom: 20 },
    previewFooterRow: { flexDirection: 'row', justifyContent: 'space-between' },
    previewMetaBlock: {},
    previewMetaLabel: { color: theme.primaryLight, fontSize: 12, marginBottom: 4 },
    previewMetaValue: { color: theme.text, fontSize: 14, fontWeight: '600' },
    formFieldBlock: { marginBottom: 18 },
    fieldLabel: { color: theme.textSecondary, fontSize: 13, marginBottom: 6, fontWeight: '500' },
    textInput: {
      backgroundColor: theme.surfaceSecondary,
      borderRadius: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
      color: theme.text,
      fontSize: 15,
    },
    textInputError: { borderWidth: 1, borderColor: theme.error },
    errorText: { color: theme.error, fontSize: 12, marginTop: 6 },
    inlineRow: { flexDirection: 'row', gap: 16 },
    inlineHalf: { flex: 1 },
    primaryButton: {
      flexDirection: 'row',
      justifyContent: 'center',
      alignItems: 'center',
      backgroundColor: theme.text,
      borderRadius: 28,
      paddingVertical: 14,
      marginTop: 8,
      ...theme.shadows.brand,
    },
    primaryButtonDisabled: { opacity: 0.55 },
    primaryButtonText: { color: theme.background, fontSize: 16, fontWeight: '600' },
    inlineErrorBanner: { marginTop: 10, padding: 10, backgroundColor: withAlpha(theme.error, theme.isDark ? 0.18 : 0.1), borderRadius: 12 },
    inlineErrorText: { color: theme.error, textAlign: 'center', fontSize: 13 },
  });
}
