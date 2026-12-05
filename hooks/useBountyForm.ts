import { useRef, useState } from 'react'
import { Alert, Animated } from 'react-native'
import { BountyRefundFailedError, cancelAndRefundBounty } from 'lib/services/bounty-cancel-refund'
import { getBountyFundingRequirement } from 'lib/services/bounty-funding-service'
import { bountyService } from 'lib/services/bounty-service'
import { BountyPaymentError, bountyPaymentsService } from 'lib/services/bounty-payments-service'
import { isPaymentOutcomeUnknown, paymentOutcomeUnknownError, stripeService } from 'lib/services/stripe-service'
import { useStripe } from 'lib/stripe-context'
import type { Bounty } from 'lib/services/database.types'
import { logger } from 'lib/utils/error-logger'
import { shouldUseStripeNativeFunding } from 'lib/utils/payment-architecture'
import type { WalletTransactionRecord } from 'lib/wallet-context'
import { momentsService } from 'lib/moments/momentsService'
import { analyticsService } from 'lib/services/analytics-service'
import { failureEventProps } from 'lib/utils/stripe-error'

export interface BountyFormData {
  title: string
  description: string
  location: string
  amount: number
  timeline: string
  skills: string
  isForHonor: boolean
  workType: 'online' | 'in_person'
  isTimeSensitive: boolean
  deadline: string
  attachments: {
    id: string
    name: string
    uri: string
    mimeType?: string
    size?: number
    status?: 'pending' | 'uploading' | 'uploaded' | 'failed'
    progress?: number
    remoteUri?: string
  }[]
}

const AMOUNT_PRESETS = [5, 10, 25, 50, 100]

/** Shown when a posted bounty's money could be held, or not, and we can't tell. */
const UNCONFIRMED_TITLE = "We couldn't confirm this bounty"
const UNCONFIRMED_MESSAGE =
  "It may already be posted with its money held. Check My Postings and your wallet before posting it again."

/**
 * Whether the server holds money for this bounty. 'unknown' when it can't be
 * read: the caller must then neither delete the bounty nor say it is unfunded.
 */
async function readEscrowFunding(bountyId: string | number): Promise<'funded' | 'not_funded' | 'unknown'> {
  try {
    const { alreadyFunded, known } = await getBountyFundingRequirement(bountyId)
    // A read the server didn't answer comes back as "already funded"; that is
    // a fallback, not a reading.
    if (known === false) return 'unknown'
    return alreadyFunded ? 'funded' : 'not_funded'
  } catch {
    return 'unknown'
  }
}

const defaultFormData: BountyFormData = {
  title: '',
  description: '',
  location: '',
  amount: 0,
  timeline: '',
  skills: '',
  isForHonor: false,
  workType: 'in_person',
  isTimeSensitive: false,
  deadline: '',
  attachments: [],
}

interface UseBountyFormParams {
  currentUserId?: string
  balance: number
  createEscrow: (bountyId: string | number, amount: number, title: string, posterId: string) => Promise<WalletTransactionRecord>
  /** WalletContext.refundEscrow: undoes a bounty that was posted but not funded. */
  refundEscrow: (bountyId: string | number, title: string, refundPercentage: number) => Promise<boolean>
  /** Re-reads the wallet balance from the server after a funding call failed. */
  refreshWallet?: () => unknown
  isEmailVerified: boolean
  onBountyPosted?: () => void
  setActiveScreen: (screen: string) => void
  setMyBounties: React.Dispatch<React.SetStateAction<Bounty[]>>
  onError?: (message: string) => void
}

export function useBountyForm({
  currentUserId,
  balance,
  createEscrow,
  refundEscrow,
  refreshWallet,
  isEmailVerified,
  onBountyPosted,
  setActiveScreen,
  setMyBounties,
  onError,
}: UseBountyFormParams) {
  const [formData, setFormData] = useState<BountyFormData>(defaultFormData)
  const [showConfirmationCard, setShowConfirmationCard] = useState(false)
  const [showAddBountyAmount, setShowAddBountyAmount] = useState(false)
  const [showAddMoney, setShowAddMoney] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [postSuccess, setPostSuccess] = useState(false)
  const [validationError, setValidationError] = useState<string | null>(null)
  const postButtonRef = useRef<any>(null)
  const lowBalanceAnim = useRef(new Animated.Value(0)).current
  const { paymentMethods } = useStripe()

  const otherSelected = formData.amount !== 0 && !AMOUNT_PRESETS.includes(formData.amount)

  const handleChooseAmount = (val: number) => {
    setFormData((prev) => ({ ...prev, amount: val, isForHonor: false }))
  }

  const handleAddBountyAmount = (amount: number, isForHonor: boolean) => {
    setFormData((prev) => ({
      ...prev,
      amount,
      isForHonor,
    }))
    setShowAddBountyAmount(false)
  }

  // Show confirmation card instead of directly posting
  const handleShowConfirmation = () => {
    // Email verification gate: Block posting if email is not verified
    if (!isEmailVerified) {
      Alert.alert(
        'Email verification required',
        "Please verify your email to post bounties. We've sent a verification link to your inbox.",
        [{ text: 'OK', style: 'default' }]
      )
      return
    }
    setShowConfirmationCard(true)
  }

  // Handle the actual bounty posting after confirmation
  const handlePostBounty = async () => {
    // Email verification gate: Double-check before submitting
    if (!isEmailVerified) {
      Alert.alert(
        'Email verification required',
        "Please verify your email to post bounties. We've sent a verification link to your inbox.",
        [{ text: 'OK', style: 'default' }]
      )
      return
    }

    if (!currentUserId) {
      Alert.alert('Not signed in', 'You must be signed in to post a bounty.')
      return
    }

    try {
      setIsSubmitting(true)

      // Route new paid bounties to the Stripe-native escrow path (v2 capture
      // or v3 authorization) when enabled; existing/legacy bounties always
      // keep the custodial wallet flow they were created with (see
      // lib/utils/payment-architecture.ts). Either way the custodial wallet
      // balance is irrelevant, so the balance gate below is skipped.
      const useStripeNativePayments =
        !formData.isForHonor && formData.amount > 0 && shouldUseStripeNativeFunding()

      // Validate balance BEFORE posting bounty for paid, v1 bounties. The Stripe-native
      // path charges a card directly via Stripe, so the custodial wallet balance is not
      // relevant there.
      if (!useStripeNativePayments && !formData.isForHonor && formData.amount > 0) {
        if (balance < formData.amount) {
          // Real signal that the user needs funds right now — surface the
          // Moments Queue's fund_wallet prompt next time it's evaluated,
          // rather than only showing this one-off blocking alert.
          // moment_event_enqueued now fires from momentsService.enqueue()
          // itself, so every caller is tracked consistently — see the note
          // there for why a one-off call here undercounted.
          momentsService.enqueue(currentUserId, 'fund_wallet', {
            amountNeeded: formData.amount - balance,
            bountyTitle: formData.title,
          })
          Alert.alert(
            'Insufficient Balance',
            'You do not have enough balance to post this bounty. Please add funds to your wallet.',
            [{ text: 'OK' }]
          )
          setIsSubmitting(false)
          return
        }
      }

      // Prepare bounty data
      const bountyData: Omit<Bounty, 'id' | 'created_at'> & { attachments_json?: string } = {
        title: formData.title,
        description: formData.description,
        amount: formData.isForHonor ? 0 : formData.amount,
        is_for_honor: formData.isForHonor,
        location: formData.workType === 'in_person' ? formData.location : '',
        timeline: formData.timeline,
        skills_required: formData.skills,
        poster_id: currentUserId,
        status: 'open',
        work_type: formData.workType,
        is_time_sensitive: formData.isTimeSensitive,
        deadline: formData.isTimeSensitive ? formData.deadline : undefined,
        attachments_json: (() => {
          const uploaded = formData.attachments.filter(a => a.remoteUri || a.status === 'uploaded')
          return uploaded.length ? JSON.stringify(uploaded) : undefined
        })(),
      }

      // Debug: log exact payload being sent to create
      try {
        logger.info('[useBountyForm] Creating bounty with payload:', { payload: bountyData })
      } catch (e) {
        logger.warning('[useBountyForm] Creating bounty - could not stringify payload', { error: (e as any)?.message })
      }

      // Create the bounty using our service
      const bounty = await bountyService.create(bountyData)

      if (!bounty) {
        throw new Error('Failed to create bounty. The server returned an empty response.')
      }

      // Create escrow for paid bounties (funds are held when bounty is posted)
      if (bounty && !bounty.is_for_honor && bounty.amount > 0) {
        let paymentArchitectureVersion: 1 | 2 | 3 = useStripeNativePayments ? 2 : 1

        if (useStripeNativePayments) {
          try {
            const paymentResult = await bountyPaymentsService.createBountyPayment(String(bounty.id))
            const actualArchitectureVersion =
              (paymentResult as { architectureVersion?: number }).architectureVersion ?? 2
            paymentArchitectureVersion =
              actualArchitectureVersion === 3 ? 3 : actualArchitectureVersion === 2 ? 2 : 1

            try {
              await analyticsService.trackEvent('payment_architecture_routed', {
                bountyId: String(bounty.id),
                version: paymentArchitectureVersion,
                context: 'funding',
              })
            } catch {
              /* analytics is best-effort */
            }

            try {
              await analyticsService.trackEvent('payment_initiated', {
                bountyId: String(bounty.id),
                architecture: paymentArchitectureVersion === 3 ? 'v3' : 'v2',
                amount: bounty.amount,
              })
            } catch {
              /* analytics is best-effort */
            }

            // Confirm against the poster's saved payment method — this
            // codebase does not use Stripe's PaymentSheet UI component (see
            // lib/stripe-context.tsx / hooks/use-wallet-deposit.ts).
            const paymentMethodId = paymentMethods[0]?.id
            if (!paymentMethodId) {
              throw new Error('No payment method available. Please add a payment method first.')
            }
            const confirmedIntent = await stripeService.confirmPaymentSecure(
              paymentResult.clientSecret,
              paymentMethodId,
              undefined,
              { userId: currentUserId, flow: 'bounty_publish' }
            )
            // v2 captures immediately ('succeeded'); v3 only authorizes, so a
            // successful v3 confirmation lands on 'requires_capture'. Rejecting
            // that would roll back and delete every v3 bounty. The server
            // reports which path actually ran.
            const isV3Payment = paymentArchitectureVersion === 3
            const acceptableStatuses = isV3Payment
              ? ['requires_capture', 'succeeded']
              : ['succeeded']
            if (!acceptableStatuses.includes(confirmedIntent.status)) {
              // A decline means nothing was charged. Any other status
              // (processing, a hold, a bank check not finished) may still
              // become a charge, so it is not treated as a failure.
              throw ['requires_payment_method', 'canceled'].includes(confirmedIntent.status)
                ? new Error('Payment was not completed. Please try again.')
                : paymentOutcomeUnknownError(confirmedIntent.id)
            }

            try {
              await analyticsService.trackEvent('escrow_funded', {
                bountyId: String(bounty.id),
                architecture: paymentArchitectureVersion === 3 ? 'v3' : 'v2',
                amount: bounty.amount,
              })
            } catch {
              /* analytics is best-effort */
            }
          } catch (escrowError) {
            console.error('Error charging card for bounty:', escrowError)
            // The charge may have gone through and its result been lost.
            const chargeUnknown = isPaymentOutcomeUnknown(escrowError)
            if (!chargeUnknown) {
              try {
                await analyticsService.trackEvent('payment_failed', {
                  bountyId: String(bounty.id),
                  architecture: paymentArchitectureVersion === 3 ? 'v3' : 'v2',
                  stage: 'create_or_confirm',
                  ...failureEventProps(escrowError),
                })
              } catch {
                /* analytics is best-effort */
              }
            try {
              await analyticsService.trackEvent('payment_failed', {
                bountyId: String(bounty.id),
                architecture: paymentArchitectureVersion === 3 ? 'v3' : 'v2',
                stage: 'create_or_confirm',
                ...failureEventProps(escrowError, { flow: 'bounty_publish' }),
              })
            } catch {
              /* analytics is best-effort */
            }
            // Cancels the PaymentIntent, or refunds it if it was captured.
            let paymentReleased = false
            try {
              await bountyPaymentsService.cancelBountyPayment(String(bounty.id), { allowRefundPending: true })
              paymentReleased = true
            } catch (cancelError) {
              // No payment row: nothing was ever charged for this bounty.
              paymentReleased = cancelError instanceof BountyPaymentError && cancelError.code === 'no_payment'
            }
            if (chargeUnknown && !paymentReleased) {
              // The card may have been charged and nothing was undone: deleting
              // the bounty now would leave that money attached to nothing.
              Alert.alert(UNCONFIRMED_TITLE, UNCONFIRMED_MESSAGE, [{ text: 'OK' }])
              setIsSubmitting(false)
              return
            }
            await bountyService.delete(bounty.id)
            Alert.alert(
              chargeUnknown ? 'Bounty Not Posted' : 'Payment Failed',
              chargeUnknown
                ? "We couldn't confirm your payment, so the bounty was removed. If your card was charged, that charge has been cancelled or refunded."
                : 'Failed to charge your card for this bounty. The bounty has been removed.',
              [{ text: 'OK' }]
            )
            setIsSubmitting(false)
            return
          }
        } else {
          try {
            await createEscrow(
              bounty.id,
              bounty.amount,
              bounty.title,
              currentUserId
            )
            try {
              await analyticsService.trackEvent('escrow_funded', {
                bountyId: String(bounty.id),
                architecture: 'v1',
                amount: bounty.amount,
              })
            } catch {
              /* analytics is best-effort */
            }
          } catch (escrowError) {
            console.error('Error creating escrow:', escrowError)
            // The bounty INSERT trigger (20260518) holds the escrow in the same
            // transaction as the bounty row, so a failed or timed-out escrow
            // call does not mean the money is still in the wallet. Deleting the
            // bounty then would strand the held funds. Ask the server first.
            const funding = await readEscrowFunding(bounty.id)
            if (funding !== 'funded') {
              try {
                await analyticsService.trackEvent('payment_failed', {
                  bountyId: String(bounty.id),
                  architecture: 'v1',
                  stage: 'create_escrow',
                  ...failureEventProps(escrowError),
                })
              } catch {
                /* analytics is best-effort */
              }
            try {
              await analyticsService.trackEvent('payment_failed', {
                bountyId: String(bounty.id),
                architecture: 'v1',
                stage: 'create_escrow',
                ...failureEventProps(escrowError, { flow: 'bounty_publish' }),
              })
            } catch {
              /* analytics is best-effort */
            }
            if (funding === 'not_funded') {
              // Nothing is held: undo the post through the same path as a
              // poster's own cancel, which refunds anything it finds first.
              try {
                await cancelAndRefundBounty(bounty, { refundEscrow })
                Alert.alert(
                  'Escrow Failed',
                  'Failed to create escrow for this bounty. The bounty has been removed.',
                  [{ text: 'OK' }]
                )
                setIsSubmitting(false)
                return
              } catch (rollbackError) {
                // Left in place (a refund that did not complete keeps it on
                // purpose); the poster is told to check below.
                console.error(
                  rollbackError instanceof BountyRefundFailedError
                    ? 'Escrow refund did not complete; bounty kept:'
                    : 'Could not remove the unfunded bounty:',
                  rollbackError
                )
              }
            }
            void refreshWallet?.()
            if (funding !== 'funded') {
              Alert.alert(UNCONFIRMED_TITLE, UNCONFIRMED_MESSAGE, [{ text: 'OK' }])
              setIsSubmitting(false)
              return
            }
            // Funded after all: the money is held, so the bounty is posted.
          }
        }
      }

      // Update local state with the new bounty
      if (bounty) {
        setMyBounties((prevBounties) => [bounty, ...prevBounties])

        // Set success state to trigger animations and UI updates
        setPostSuccess(true)

        // Notify parent to refresh public feed
        onBountyPosted?.()

        // Reset form
        setFormData(defaultFormData)

        // Close confirmation card
        setShowConfirmationCard(false)

        // Navigate to the main bounty feed so the new bounty is visible
        setActiveScreen('bounty')

        // Reset success state after a delay
        setTimeout(() => {
          setPostSuccess(false)
        }, 3000)
      }
    } catch (err: any) {
      console.error('Error posting bounty:', err)
      const msg = err instanceof Error ? err.message : (err?.message || 'Failed to post bounty')
      setShowConfirmationCard(false)
      onError?.(msg)
    } finally {
      setIsSubmitting(false)
    }
  }

  return {
    formData,
    setFormData,
    showConfirmationCard,
    setShowConfirmationCard,
    showAddBountyAmount,
    setShowAddBountyAmount,
    showAddMoney,
    setShowAddMoney,
    isSubmitting,
    postSuccess,
    validationError,
    setValidationError,
    postButtonRef,
    lowBalanceAnim,
    otherSelected,
    AMOUNT_PRESETS,
    handleChooseAmount,
    handleAddBountyAmount,
    handleShowConfirmation,
    handlePostBounty,
  }
}
