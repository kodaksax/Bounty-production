// Supabase Edge Function: bounty-payments
//
// Phase 2 Stripe-native per-bounty escrow (payment_architecture_version = 2).
// Isolated from the legacy wallet/payments/connect functions so the existing
// custodial-wallet flow (version 1) keeps working unchanged.
//
// Money flow:
//   Poster --PaymentIntent(transfer_group=bounty_<id>, capture=automatic)--> platform balance (Charge)
//   platform balance --Transfer(source_transaction=charge, destination=hunter)--> Hunter's Connect acct
//
// Routes:
//   POST /bounty-payments/create   — poster funds a bounty (creates PaymentIntent)
//   POST /bounty-payments/release  — release captured funds to the hunter (Transfer)
//   POST /bounty-payments/cancel   — cancel (pre-capture) or refund (post-capture)
//
// Lifecycle is tracked in public.bounty_payments; the webhooks function
// advances status on payment_intent.succeeded / .canceled / charge.refunded /
// transfer.failed. This function performs the synchronous state transitions.

// Local type shims so `tsc --noEmit` (Node tooling) doesn't error on Deno
// runtime imports/globals. Intentionally loose so the repo can typecheck
// without pulling runtime deps into the monorepo build.
// @ts-ignore: Allow runtime URL import for Deno/edge function.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
// @ts-ignore: Allow runtime npm import for Deno/edge function.
import Stripe from 'npm:stripe@14';
import {
  PLATFORM_FEE_REFUSAL_MESSAGE,
  readPlatformFeeSetting,
  splitPlatformFeeCents,
  splitPlatformFeeDollars,
} from '../_shared/platform-fee.ts';
import {
  checkOwnerRefundGate,
  releaseOwnerRefundClaim,
} from '../_shared/owner-refund-gate.ts';
import { authorizeRelease } from '../_shared/release-authorization.ts';
import {
  approveReleaseReview,
  checkRefundNotHeld,
  checkReleaseHold,
  finishReviewedRelease,
  type HoldLookupClient,
  type HoldRpcClient,
} from '../_shared/release-hold.ts';
import { radarOutcomeArgs } from '../_shared/radar-outcome.ts';
import { reserveAccountOperation, finishAccountOperation, isDefinitiveStripeRejection } from '../_shared/connect-account-operations.ts';
import { summarizeRefundCoverage } from '../_shared/refund-reflection.ts';
import {
  priorV3ReleaseTransfer,
  recordV3ReleaseFinding,
  v3ReleaseAmounts,
  type PriorV3ReleaseTransfer,
  type TransferLike,
} from '../_shared/v3-release-transfer.ts';
import { refuseConnectedApp } from '../_shared/connected-app.ts';

declare const Deno: any;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, x-request-id',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function generateRequestId(prefix = 'bounty_payments'): string {
  try {
    return `${prefix}_${crypto.randomUUID()}`;
  } catch {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  }
}

function jsonResponse(data: unknown, status = 200, requestId?: string) {
  const body =
    requestId && data && typeof data === 'object' && !Array.isArray(data)
      ? { ...(data as Record<string, unknown>), requestId }
      : data;
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json',
      ...(requestId ? { 'X-Request-Id': requestId } : {}),
    },
  });
}

// Wrap DB queries in a timeout so a paused/cold-starting DB returns a fast 503
// instead of hanging (mirrors payments/wallet functions).
const DB_TIMEOUT_MS = 8000;
function withDbTimeout<T>(query: PromiseLike<T>): Promise<T> {
  return Promise.race([
    Promise.resolve(query),
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(Object.assign(new Error('DB_TIMEOUT'), { code: 'DB_TIMEOUT' })),
        DB_TIMEOUT_MS
      )
    ),
  ]);
}

function sanitizeText(input: unknown): string {
  if (!input) return '';
  return String(input).replace(/[<>]/g, '').trim().slice(0, 1000);
}

function isValidEmail(email: string): boolean {
  const emailRegex = /^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9\-]+(\.[a-zA-Z0-9\-]+)*\.[a-zA-Z]{2,}$/;
  return emailRegex.test(email);
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function listPaymentIntentRefunds(stripe: any, paymentIntentId: string): Promise<any[]> {
  const refunds: any[] = [];
  let startingAfter: string | undefined;
  do {
    const page = await stripe.refunds.list({
      payment_intent: paymentIntentId,
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    refunds.push(...page.data);
    if (!page.has_more || page.data.length === 0) break;
    startingAfter = page.data[page.data.length - 1].id;
  } while (startingAfter);
  return refunds;
}

// Resolve (or lazily create) the poster's Stripe Customer. Mirrors the exact
// approach used by the payments function: reuse profiles.stripe_customer_id,
// recreate on stale (resource_missing), persist via .update() (never .upsert(),
// which would try an INSERT and trip NOT NULL columns like username).
async function resolveStripeCustomerForUser(params: {
  supabaseAdmin: any;
  stripe: any;
  userId: string;
  userEmail?: string;
}): Promise<{ customerId?: string; error?: string; status?: number }> {
  const { supabaseAdmin, stripe, userId, userEmail } = params;

  const profileRes = (await withDbTimeout(
    supabaseAdmin
      .from('profiles')
      .select('id, stripe_customer_id, email')
      .eq('id', userId)
      .maybeSingle()
  )) as any;
  const profile = profileRes?.data;
  const profileError = profileRes?.error;

  if (!profile && !profileError) {
    return {
      error: 'User profile not found. Please complete your profile setup and try again.',
      status: 404,
    };
  }

  let customerId: string | null = profile?.stripe_customer_id ?? null;
  // Customer this create replaces (stale id) — part of the idempotency key.
  let replacedCustomerId: string | null = null;
  if (customerId) {
    try {
      await stripe.customers.retrieve(customerId);
      return { customerId };
    } catch (err: any) {
      if (err?.code === 'resource_missing') {
        replacedCustomerId = customerId;
        customerId = null;
        try {
          await withDbTimeout(
            supabaseAdmin.from('profiles').update({ stripe_customer_id: null }).eq('id', userId)
          );
        } catch (_clearErr) {
          /* best-effort */
        }
      } else {
        throw err;
      }
    }
  }

  const resolvedEmail = sanitizeText(profile?.email ?? userEmail ?? '');
  if (!resolvedEmail || !isValidEmail(resolvedEmail)) {
    return {
      error:
        'No valid email found for this account. Please update your profile email and try again.',
      status: 400,
    };
  }

  // Keyed (same scheme as the payments function) so a retry after a failed
  // profile write, or a concurrent first payment, reuses one customer instead
  // of creating another.
  const customer = await stripe.customers.create(
    {
      email: resolvedEmail,
      metadata: { user_id: userId },
    },
    { idempotencyKey: `stripe_customer_${userId}_${replacedCustomerId ?? 'none'}` }
  );
  customerId = customer.id;

  const updatePatch: Record<string, unknown> = { stripe_customer_id: customerId };
  if (!profile?.email && resolvedEmail) updatePatch.email = resolvedEmail;
  const saveRes = (await withDbTimeout(
    supabaseAdmin.from('profiles').update(updatePatch).eq('id', userId)
  )) as any;
  if (saveRes?.error) {
    // Fallback: targeted update of just the customer id.
    try {
      const fallbackRes = (await withDbTimeout(
        supabaseAdmin.from('profiles').update({ stripe_customer_id: customerId }).eq('id', userId)
      )) as any;
      if (fallbackRes?.error) {
        console.error('[bounty-payments] could not save stripe_customer_id', {
          userId,
          code: fallbackRes.error.code,
        });
      }
    } catch (_fallbackErr) {
      /* best-effort — customer still returned; a later call will re-persist */
    }
  }

  // customerId is guaranteed non-null here (just set from a created customer);
  // the declared type is `string | null` only because of the stale-id reset path.
  return { customerId: customerId as string };
}

// Statuses that count as an "active" (non-terminal, non-cancelable) escrow.
// A row in one of these states means the bounty is already funded/held, so a
// second /create is idempotent (return the existing PI) rather than a new PI.
const ACTIVE_BP_STATUSES = [
  'pending_payment',
  'authorized',
  'captured',
  'release_pending',
  'released',
  'refund_pending',
  'refunded',
  'disputed',
];

// v3 notice kinds that notifications_type_check does not list. Their in-app
// row is written as 'payment' (allowed, category payments); data.type keeps
// the precise kind.
const NOTIFICATION_ROW_TYPE_FALLBACK: Record<string, string> = {
  release_failed: 'payment',
  release_delayed: 'payment',
};

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  const refusedApp = refuseConnectedApp(req, corsHeaders);
  if (refusedApp) return refusedApp;

  const requestId = req.headers.get('x-request-id')?.slice(0, 120) || generateRequestId();
  const reply = (data: Record<string, unknown>, status = 200) =>
    jsonResponse(data, status, requestId);
  const url = new URL(req.url);
  const pathParts = url.pathname.split('/bounty-payments');
  const subPath = pathParts.length > 1 ? pathParts[1] : '/';

  const stripeKey = Deno.env.get('STRIPE_SECRET_KEY');
  if (!stripeKey) {
    return reply(
      { error: 'Payment service is not configured.', code: 'stripe_not_configured' },
      500
    );
  }
  const stripe = new Stripe(stripeKey, {
    apiVersion: '2023-10-16',
    httpClient: Stripe.createFetchHttpClient(),
  });

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // Authenticate the caller from the Authorization header.
  const authHeader = req.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return reply(
      {
        error: 'Authentication required. Please sign in to continue.',
        code: 'authentication_required',
      },
      401
    );
  }
  const token = authHeader.substring(7);
  let authResult: any;
  try {
    authResult = await withDbTimeout(supabaseAdmin.auth.getUser(token));
  } catch (e: any) {
    if (e?.code === 'DB_TIMEOUT') {
      return reply(
        {
          error: 'Service temporarily unavailable. Please try again shortly.',
          code: 'db_timeout',
          retryable: true,
        },
        503
      );
    }
    throw e;
  }
  const { data: { user } = { user: null }, error: authError } = authResult as any;
  if (authError || !user) {
    console.warn('[bounty-payments] invalid or expired token', {
      requestId,
      hasUser: !!user,
      errorName: authError?.name,
      errorMessage: authError?.message,
      errorStatus: authError?.status,
      errorCode: authError?.code,
    });
    return reply(
      {
        error: 'Authentication required. Please sign in to continue.',
        code: 'authentication_required',
      },
      401
    );
  }
  const userId = user.id;
  const userEmail = sanitizeText(user.email ?? '');

  try {
    // ───────────────────────────────────────────────────────────────────────
    // POST /bounty-payments/create — poster funds a specific bounty
    // ───────────────────────────────────────────────────────────────────────
    if (req.method === 'POST' && subPath === '/create') {
      const body = await req.json().catch(() => ({}));
      const bountyId = sanitizeText(body?.bountyId ?? body?.bounty_id);
      if (!bountyId) {
        return reply({ error: 'bountyId is required.', code: 'bounty_id_required' }, 400);
      }

      // Look up the bounty. NOTE: we auth against poster_id (100% populated,
      // canonical) rather than the legacy user_id column (NULL on some rows).
      const { data: bounty, error: bountyErr } = (await withDbTimeout(
        supabaseAdmin
          .from('bounties')
          .select('id, poster_id, user_id, amount, is_for_honor, status, payment_architecture_version')
          .eq('id', bountyId)
          .maybeSingle()
      )) as any;

      if (bountyErr) {
        return reply(
          { error: 'Failed to load bounty.', code: 'bounty_load_failed', retryable: true },
          500
        );
      }
      if (!bounty) {
        return reply({ error: 'Bounty not found.', code: 'bounty_not_found' }, 404);
      }

      const posterId = bounty.poster_id ?? bounty.user_id;
      if (posterId !== userId) {
        return reply({ error: 'Only the poster can fund this bounty.', code: 'not_poster' }, 403);
      }
      if (bounty.is_for_honor) {
        return reply({ error: 'Honor bounties are not funded.', code: 'is_for_honor' }, 400);
      }

      const amount = Number(bounty.amount);
      if (!isFinite(amount) || amount <= 0) {
        return reply(
          { error: 'Bounty amount must be greater than zero.', code: 'invalid_amount' },
          400
        );
      }
      const amountCents = Math.round(amount * 100);
      if (amountCents < 50) {
        return reply(
          { error: 'Bounty amount must be at least $0.50.', code: 'amount_too_small' },
          400
        );
      }

      // ───────────────────────────────────────────────────────────────────
      // v3 (payment_architecture_version = 3) — per-bounty manual-capture
      // PaymentIntent. Routing is decided server-side by fn_should_use_v3,
      // which defaults to off and, when on, is cohort/percentage gated.
      //
      // Everything below this block is the untouched v1/v2 path: a poster who
      // is not in the v3 cohort takes exactly the code that ran before.
      //
      // NOTE ON capture_method: the v2 path deliberately uses 'automatic'
      // because a manual-capture authorization is auto-canceled by Stripe
      // after ~7 days. v3 accepts that window by design: no completed bounty
      // has ever taken longer than 2 days (n=18, p90 0.47d), and an expired
      // authorization is handled as a first-class state (bounty_v3_funding
      // 'expired' + needs_reauthorization) rather than as a lost payment.
      // ───────────────────────────────────────────────────────────────────
      //
      // A bounty that already claimed a version keeps it: the rollout flag only
      // decides for a bounty that has not been claimed yet.
      const currentVersion = Number(bounty.payment_architecture_version ?? 1);
      let useV3 = currentVersion === 3;
      if (currentVersion === 1) {
        try {
          const { data: v3Flag, error: v3FlagErr } = (await withDbTimeout(
            supabaseAdmin.rpc('fn_should_use_v3', { p_user_id: userId })
          )) as any;
          if (v3FlagErr) {
            // Fail closed: an unreadable flag must never silently reroute money.
            console.error('[bounty-payments] fn_should_use_v3 failed; defaulting to v1/v2', {
              bountyId,
              userId,
              requestId,
              v3FlagErr,
            });
          } else {
            useV3 = v3Flag === true;
          }
        } catch (flagErr) {
          console.error('[bounty-payments] fn_should_use_v3 threw; defaulting to v1/v2', {
            bountyId,
            requestId,
            flagErr,
          });
        }
      }

      // Claims the bounty for card funding BEFORE any PaymentIntent exists, so
      // the card and the poster's wallet can never both pay for it (migration
      // 20261215120000). Fails closed: no claim, no charge.
      const claimCardFunding = async (version: 2 | 3): Promise<Response | null> => {
        const { data: refusal, error: claimErr } = (await withDbTimeout(
          supabaseAdmin.rpc('fn_claim_stripe_funding', {
            p_bounty_id: bountyId,
            p_caller: userId,
            p_version: version,
          })
        )) as any;
        if (claimErr) {
          console.error('[bounty-payments] could not claim card funding; nothing was charged', {
            bountyId,
            requestId,
            code: claimErr.code,
            message: claimErr.message,
          });
          return reply(
            {
              error: 'We could not start this payment. Nothing was charged. Please try again.',
              code: 'funding_claim_failed',
              retryable: true,
            },
            503
          );
        }
        if (refusal) {
          console.warn('[bounty-payments] card funding refused', { bountyId, requestId, refusal });
          return reply(
            {
              error:
                refusal === 'funded_by_wallet'
                  ? 'This bounty is already paid from your Bounty balance. Your card was not charged.'
                  : 'This bounty can no longer be paid by card. Nothing was charged.',
              code: refusal,
            },
            409
          );
        }
        return null;
      };

      if (useV3) {
        const v3TransferGroup = `bounty_${bountyId}`;
        const v3Refused = await claimCardFunding(3);
        if (v3Refused) return v3Refused;

        // Idempotency: reuse a live authorization rather than creating a
        // second hold on the poster's card.
        const { data: existingV3 } = (await withDbTimeout(
          supabaseAdmin
            .from('bounty_v3_funding')
            .select('bounty_id, state, stripe_payment_intent_id, amount_cents')
            .eq('bounty_id', bountyId)
            .maybeSingle()
        )) as any;

        if (
          existingV3 &&
          ['authorizing', 'authorized'].includes(existingV3.state) &&
          existingV3.stripe_payment_intent_id
        ) {
          try {
            const existingPi = await stripe.paymentIntents.retrieve(
              existingV3.stripe_payment_intent_id
            );
            if (!['canceled', 'succeeded'].includes(existingPi.status)) {
              return reply({
                bountyPaymentId: bountyId,
                paymentIntentId: existingPi.id,
                clientSecret: existingPi.client_secret,
                status: existingV3.state,
                amount,
                architectureVersion: 3,
                reused: true,
              });
            }
          } catch (piErr: any) {
            if (piErr?.code !== 'resource_missing') throw piErr;
          }
        }

        const v3Customer = await resolveStripeCustomerForUser({
          supabaseAdmin,
          stripe,
          userId,
          userEmail,
        });
        if (v3Customer.error || !v3Customer.customerId) {
          return reply(
            {
              error: v3Customer.error ?? 'Unable to create customer profile',
              code: 'customer_resolution_failed',
            },
            v3Customer.status ?? 400
          );
        }

        const v3PaymentIntent = await stripe.paymentIntents.create(
          {
            amount: amountCents,
            currency: 'usd',
            customer: v3Customer.customerId,
            capture_method: 'manual',
            automatic_payment_methods: { enabled: true },
            transfer_group: v3TransferGroup,
            // No per-request values here: Stripe rejects a reused key whose
            // parameters differ, so a request id would turn every retry into
            // an idempotency error. The request id is logged instead.
            metadata: {
              user_id: userId,
              bounty_id: bountyId,
              purpose: 'bounty_escrow_v3',
              payment_architecture_version: '3',
            },
          },
          // Stripe-level idempotency: a retried publish cannot create a
          // second authorization for the same bounty.
          { idempotencyKey: `v3_bounty_authorize_${bountyId}` }
        );
        console.log('[bounty-payments] v3 authorization requested', {
          bountyId,
          requestId,
          paymentIntentId: v3PaymentIntent.id,
        });

        // Roll the authorization back if we cannot record it. An unrecorded
        // hold on a real card is the one outcome worth failing loudly for.
        const rollbackV3 = async (reason: string, detail: unknown) => {
          console.error(`[bounty-payments] v3 ${reason}`, { bountyId, requestId, detail });
          await stripe.paymentIntents.cancel(v3PaymentIntent.id).catch(() => {});
        };

        const { error: fundErr } = (await withDbTimeout(
          supabaseAdmin.from('bounty_v3_funding').upsert(
            {
              bounty_id: bountyId,
              state: 'authorizing',
              stripe_payment_intent_id: v3PaymentIntent.id,
              transfer_group: v3TransferGroup,
              amount_cents: amountCents,
              last_error_code: null,
              last_error_message: null,
              needs_reauthorization: false,
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'bounty_id' }
          )
        )) as any;
        if (fundErr) {
          await rollbackV3('funding row write failed', fundErr);
          return reply(
            {
              error: 'Failed to record bounty payment. No charge was made.',
              code: 'payment_record_failed',
              retryable: true,
            },
            500
          );
        }

        // The v3 ledger row. v3 writes neither bounty_payments (retired) nor
        // wallet_transactions (v1-only).
        const { error: ledgerErr } = (await withDbTimeout(
          supabaseAdmin.from('ledger_entries').insert({
            bounty_id: bountyId,
            transfer_group: v3TransferGroup,
            leg: 'payment',
            app_state: 'requested',
            stripe_state: 'none',
            amount_cents: amountCents,
            currency: 'usd',
            stripe_payment_intent_id: v3PaymentIntent.id,
            user_id: userId,
            metadata: {
              source: 'bounty_payments_v3_create',
              payment_architecture_version: 3,
              request_id: requestId,
            },
          })
        )) as any;
        if (ledgerErr) {
          await rollbackV3('ledger write failed', ledgerErr);
          return reply(
            {
              error: 'Failed to record bounty payment. No charge was made.',
              code: 'payment_record_failed',
              retryable: true,
            },
            500
          );
        }

        return reply({
          bountyPaymentId: bountyId,
          paymentIntentId: v3PaymentIntent.id,
          clientSecret: v3PaymentIntent.client_secret,
          status: 'authorizing',
          amount,
          architectureVersion: 3,
        });
      }

      const refused = await claimCardFunding(2);
      if (refused) return refused;

      // Idempotency: if an active (non-canceled/failed) payment row already
      // exists for this bounty, return its existing PaymentIntent's
      // client_secret instead of creating a duplicate PI.
      // Defensive: order+limit so a stray duplicate row (no unique constraint
      // on bounty_id yet — see the recommended follow-up index) resolves to the
      // most recent rather than erroring out of maybeSingle().
      const { data: existing } = (await withDbTimeout(
        supabaseAdmin
          .from('bounty_payments')
          .select('id, stripe_payment_intent_id, status, amount')
          .eq('bounty_id', bountyId)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()
      )) as any;

      if (
        existing &&
        ACTIVE_BP_STATUSES.includes(existing.status) &&
        existing.stripe_payment_intent_id
      ) {
        try {
          const existingPi = await stripe.paymentIntents.retrieve(
            existing.stripe_payment_intent_id
          );
          return reply({
            bountyPaymentId: existing.id,
            paymentIntentId: existingPi.id,
            clientSecret: existingPi.client_secret,
            status: existing.status,
            amount: Number(existing.amount),
            reused: true,
          });
        } catch (piErr: any) {
          // The stored PI is gone on Stripe's side (e.g. manually deleted in
          // test mode). Fall through and create a fresh one, overwriting the row.
          if (piErr?.code !== 'resource_missing') throw piErr;
        }
      }

      // Resolve/create the poster's Stripe customer.
      const customerResult = await resolveStripeCustomerForUser({
        supabaseAdmin,
        stripe,
        userId,
        userEmail,
      });
      if (customerResult.error || !customerResult.customerId) {
        return reply(
          {
            error: customerResult.error ?? 'Unable to create customer profile',
            code: 'customer_resolution_failed',
          },
          customerResult.status ?? 400
        );
      }
      const customerId = customerResult.customerId;

      const transferGroup = `bounty_${bountyId}`;

      // capture_method: 'automatic' — the poster's card is charged and funds
      // settle to the platform balance immediately at funding time, then held
      // (tracked via bounty_payments.status) until release. Automatic capture
      // is used because real bounties routinely stay open far longer than the
      // 7-day manual-capture auto-cancel window.
      const paymentIntent = await stripe.paymentIntents.create(
        {
          amount: amountCents,
          currency: 'usd',
          customer: customerId,
          capture_method: 'automatic',
          automatic_payment_methods: { enabled: true },
          transfer_group: transferGroup,
          // No request id: the key is fixed, so the parameters must be too.
          metadata: {
            user_id: userId,
            bounty_id: bountyId,
            purpose: 'bounty_escrow',
          },
        },
        { idempotencyKey: `bounty_payment_create_${bountyId}_${amountCents}` }
      );
      console.log('[bounty-payments] payment intent requested', {
        bountyId,
        requestId,
        paymentIntentId: paymentIntent.id,
      });

      // Persist the bounty_payments row. Existing terminal rows are updated by
      // id; fresh rows are inserted. The database also enforces one active row
      // per bounty, so insert conflicts are treated as in-flight replays below.
      const rowPatch = {
        bounty_id: bountyId,
        poster_id: userId,
        stripe_payment_intent_id: paymentIntent.id,
        transfer_group: transferGroup,
        amount,
        capture_method: 'automatic',
        status: 'pending_payment',
        stripe_charge_id: null,
        stripe_transfer_id: null,
        stripe_refund_id: null,
        hunter_id: null,
        platform_fee_amount: null,
        updated_at: new Date().toISOString(),
      };

      let bountyPaymentId: string;
      if (existing?.id) {
        const { data: updated, error: updErr } = (await withDbTimeout(
          supabaseAdmin
            .from('bounty_payments')
            .update(rowPatch)
            .eq('id', existing.id)
            .select('id')
            .maybeSingle()
        )) as any;
        if (updErr || !updated) {
          // The PI was created but the row write failed — cancel the PI so we
          // don't leave an orphaned, chargeable intent behind.
          await stripe.paymentIntents.cancel(paymentIntent.id).catch(() => {});
          return reply(
            {
              error: 'Failed to record bounty payment. No charge was made.',
              code: 'payment_record_failed',
              retryable: true,
            },
            500
          );
        }
        bountyPaymentId = updated.id;
      } else {
        const { data: inserted, error: insErr } = (await withDbTimeout(
          supabaseAdmin.from('bounty_payments').insert(rowPatch).select('id').maybeSingle()
        )) as any;
        if (insErr || !inserted) {
          if ((insErr as { code?: string } | null)?.code === '23505') {
            let winner: any = null;
            for (const waitMs of [0, 50, 150]) {
              if (waitMs > 0) await delay(waitMs);

              const { data: byPaymentIntent } = (await withDbTimeout(
                supabaseAdmin
                  .from('bounty_payments')
                  .select('id, stripe_payment_intent_id, status, amount')
                  .eq('stripe_payment_intent_id', paymentIntent.id)
                  .maybeSingle()
              )) as any;

              if (byPaymentIntent?.id) {
                winner = byPaymentIntent;
                break;
              }

              const { data: byBounty } = (await withDbTimeout(
                supabaseAdmin
                  .from('bounty_payments')
                  .select('id, stripe_payment_intent_id, status, amount')
                  .eq('bounty_id', bountyId)
                  .in('status', ACTIVE_BP_STATUSES)
                  .order('created_at', { ascending: false })
                  .limit(1)
                  .maybeSingle()
              )) as any;

              if (byBounty?.id) {
                winner = byBounty;
                break;
              }
            }

            if (winner?.id) {
              return reply({
                bountyPaymentId: winner.id,
                paymentIntentId: winner.stripe_payment_intent_id ?? paymentIntent.id,
                clientSecret: paymentIntent.client_secret,
                status: winner.status,
                amount: Number(winner.amount),
                reused: true,
              });
            }

            return reply(
              {
                error:
                  'Payment recording is already in progress for this bounty. Please retry shortly.',
                code: 'payment_record_conflict_in_flight',
                status: 'pending_payment',
                reused: true,
              },
              409
            );
          }

          await stripe.paymentIntents.cancel(paymentIntent.id).catch(() => {});
          return reply(
            {
              error: 'Failed to record bounty payment. No charge was made.',
              code: 'payment_record_failed',
              retryable: true,
            },
            500
          );
        }
        bountyPaymentId = inserted.id;
      }

      return reply({
        bountyPaymentId,
        paymentIntentId: paymentIntent.id,
        clientSecret: paymentIntent.client_secret,
        status: 'pending_payment',
        amount,
      });
    }

    // ───────────────────────────────────────────────────────────────────────
    // POST /bounty-payments/release — release funds to the hunter
    // ───────────────────────────────────────────────────────────────────────
    if (req.method === 'POST' && subPath === '/release') {
      const body = await req.json().catch(() => ({}));
      const bountyId = sanitizeText(body?.bountyId ?? body?.bounty_id);
      const hunterIdInput = sanitizeText(body?.hunterId ?? body?.hunter_id);
      if (!bountyId) {
        return reply({ error: 'bountyId is required.', code: 'bounty_id_required' }, 400);
      }

      // The fee must be set, and equal the fee the app shows, before any money
      // moves (no default: staging deducted an old 5% while the app said 8%).
      const feeSetting = readPlatformFeeSetting(Deno.env.get('PLATFORM_FEE_PERCENT'));
      if (!feeSetting.ok) {
        console.error('[bounty-payments] release refused:', feeSetting.message);
        return reply({ error: PLATFORM_FEE_REFUSAL_MESSAGE, code: feeSetting.code }, 500);
      }
      const PLATFORM_FEE_PERCENT = feeSetting.percent;

      // An admin approving a held release runs this same release as the
      // poster. The database checks the admin and writes the audit row first.
      const reviewId = sanitizeText(body?.reviewId);
      let actingPosterId = userId;
      if (reviewId) {
        const approval = await approveReleaseReview(supabaseAdmin as unknown as HoldRpcClient, {
          reviewId,
          adminId: userId,
          bountyId,
          rails: ['v2', 'v3'],
        });
        if (!approval.ok) return reply(approval.body, approval.status);
        actingPosterId = approval.posterId;
      }
      const finishIfReviewed = async () => {
        if (reviewId) await finishReviewedRelease(supabaseAdmin as unknown as HoldRpcClient, reviewId);
      };

      // ───────────────────────────────────────────────────────────────────
      // v3 release — capture the authorization, then Transfer to the hunter.
      //
      // Must run before the bounty_payments lookup below: a v3 bounty has no
      // bounty_payments row (that table is retired for v3), so the v2 path
      // would return 404 for every v3 release.
      // ───────────────────────────────────────────────────────────────────
      const { data: v3Funding } = (await withDbTimeout(
        supabaseAdmin.from('bounty_v3_funding').select('*').eq('bounty_id', bountyId).maybeSingle()
      )) as any;

      if (v3Funding) {
        const notifyV3 = async (
          recipientId: string,
          type: string,
          title: string,
          bodyText: string
        ) => {
          try {
            // notifications.type is CHECK-constrained; release_failed and
            // release_delayed are not in the list, so those rows were refused
            // (silently: the {error} was never read). Store them under the
            // allowed generic 'payment' type and keep the precise kind in data.
            const rowType = NOTIFICATION_ROW_TYPE_FALLBACK[type] ?? type;
            const { error: inAppErr } = await supabaseAdmin.from('notifications').insert({
              user_id: recipientId,
              type: rowType,
              title,
              body: bodyText,
              category: 'payments',
              data: { bountyId, type },
            });
            if (inAppErr) {
              console.error('[bounty-payments] v3 in-app notification insert failed', {
                bountyId,
                requestId,
                type,
                code: inAppErr.code,
              });
            }
            const { error: outboxErr } = await supabaseAdmin.from('notifications_outbox').insert({
              recipients: [recipientId],
              title,
              body: bodyText,
              data: { bountyId, type, skipInApp: true },
              status: 'pending',
            });
            if (outboxErr) {
              console.error('[bounty-payments] v3 push/email enqueue failed', {
                bountyId,
                requestId,
                type,
                code: outboxErr.code,
              });
            }
          } catch (notifyErr) {
            console.error('[bounty-payments] v3 notify failed (non-fatal)', {
              bountyId,
              requestId,
              type,
              notifyErr,
            });
          }
        };

        // Idempotency. Only transfer.created (reversed=false) makes a v3
        // bounty released; 'capturing' is a request awaiting confirmation.
        if (v3Funding.state === 'released' && v3Funding.stripe_transfer_id) {
          await finishIfReviewed();
          return reply({
            released: true,
            transferId: v3Funding.stripe_transfer_id,
            status: 'released',
            architectureVersion: 3,
            reused: true,
          });
        }
        if (v3Funding.state === 'capturing' && v3Funding.stripe_transfer_id) {
          await finishIfReviewed();
          return reply({
            released: false,
            transferId: v3Funding.stripe_transfer_id,
            status: 'release_pending',
            architectureVersion: 3,
            reused: true,
          });
        }

        const { data: v3Bounty } = (await withDbTimeout(
          supabaseAdmin
            .from('bounties')
            .select('id, user_id, poster_id, accepted_by, amount')
            .eq('id', bountyId)
            .maybeSingle()
        )) as any;
        if (!v3Bounty) {
          return reply({ error: 'Bounty not found.', code: 'bounty_not_found' }, 404);
        }
        const v3PosterId = v3Bounty.user_id ?? v3Bounty.poster_id;
        if (v3PosterId !== actingPosterId) {
          return reply({ error: 'Only the poster can release funds.', code: 'not_poster' }, 403);
        }

        // A transfer already went out for this bounty and it is neither
        // released nor in flight: Stripe reversed it, fully or partly (an admin
        // clawback, or a reversal on the Connect side). The webhook sets the
        // row back to capture_failed, which looks retryable. But the transfer's
        // idempotency key lapses after 24h, so a retry would send a new full
        // transfer. That overpays the hunter or undoes the clawback. A bounty
        // pays out through at most one transfer. After a reversal, support
        // decides what happens next.
        if (v3Funding.stripe_transfer_id) {
          console.error('[bounty-payments] v3 release refused: this bounty already has a transfer', {
            bountyId,
            requestId,
            state: v3Funding.state,
            transferId: v3Funding.stripe_transfer_id,
            lastErrorCode: v3Funding.last_error_code ?? null,
          });
          await recordV3ReleaseFinding(supabaseAdmin, 'reversed', {
            bountyId,
            hunterId: v3Bounty.accepted_by ?? null,
            transferId: v3Funding.stripe_transfer_id,
            amountCents: v3Funding.hunter_amount_cents ?? null,
            source: 'funding_row',
          });
          return reply(
            {
              error:
                'The payment for this bounty was already sent and then reversed. Our team needs to review it, so no new payment was sent.',
              code: 'transfer_reversed',
              transferId: v3Funding.stripe_transfer_id,
              architectureVersion: 3,
            },
            409
          );
        }

        if (
          !['authorized', 'awaiting_hunter_onboarding', 'capture_failed'].includes(v3Funding.state)
        ) {
          return reply(
            {
              error: `Cannot release a bounty in funding state "${v3Funding.state}".`,
              code: 'invalid_funding_state',
            },
            409
          );
        }

        // Scope: capture only once the work has actually been approved.
        const { data: v3Submission } = (await withDbTimeout(
          supabaseAdmin
            .from('completion_submissions')
            .select('id, status')
            .eq('bounty_id', bountyId)
            .eq('status', 'approved')
            .limit(1)
            .maybeSingle()
        )) as any;
        if (!v3Submission) {
          return reply(
            { error: 'This bounty has no approved completion yet.', code: 'not_approved' },
            409
          );
        }

        const v3HunterId = v3Bounty.accepted_by;
        if (!v3HunterId) {
          return reply({ error: 'This bounty has no assigned hunter.', code: 'no_hunter' }, 409);
        }

        // Before the onboarding hold below: the review rule is about when the
        // poster tried to pay, not about when the hunter finished setting up.
        const v3Hold = await checkReleaseHold(supabaseAdmin as unknown as HoldRpcClient, {
          bountyId,
          posterId: v3PosterId,
          hunterId: v3HunterId,
          grossAmount: Number(v3Funding.amount_cents) / 100,
          fundedAt: v3Funding.authorized_at ?? null,
          rail: 'v3',
        });
        if (!v3Hold.ok) return reply(v3Hold.body, v3Hold.status);

        const { data: v3Hunter } = (await withDbTimeout(
          supabaseAdmin
            .from('profiles')
            .select('id, stripe_connect_account_id')
            .eq('id', v3HunterId)
            .maybeSingle()
        )) as any;

        // Hold, never capture, when the hunter cannot receive a payout.
        const holdForOnboarding = async (reasonCode: string, reasonMessage: string) => {
          await withDbTimeout(
            supabaseAdmin
              .from('bounty_v3_funding')
              .update({
                state: 'awaiting_hunter_onboarding',
                hunter_id: v3HunterId,
                last_error_code: reasonCode,
                last_error_message: reasonMessage,
                updated_at: new Date().toISOString(),
              })
              .eq('bounty_id', bountyId)
          );
          await notifyV3(
            v3HunterId,
            'payout_setup_required',
            'Finish your payout setup to get paid',
            'Your work was approved. Finish your payout setup and the payment will be released to you — nothing is lost.'
          );
          await notifyV3(
            v3PosterId,
            'release_waiting_on_hunter',
            'Payment is waiting on the hunter',
            'You approved the work. The payment releases once the hunter finishes their payout setup. Your card has not been charged yet.'
          );
        };

        if (!v3Hunter?.stripe_connect_account_id) {
          await holdForOnboarding(
            'hunter_not_onboarded',
            'The hunter has not started Stripe Connect onboarding.'
          );
          return reply(
            {
              released: false,
              status: 'awaiting_hunter_onboarding',
              architectureVersion: 3,
              error: 'The hunter has not set up payouts yet. They have been notified.',
              code: 'hunter_not_onboarded',
            },
            409
          );
        }

        // The exact gate /connect/transfer uses before moving money: a LIVE
        // Stripe read, not profiles.stripe_connect_payouts_enabled. The cached
        // columns are demonstrably stale — Stripe reports 5 of 9 accounts
        // payouts-enabled where the profile columns report 2.
        let v3Account: any;
        try {
          v3Account = await stripe.accounts.retrieve(v3Hunter.stripe_connect_account_id);
        } catch (acctErr) {
          console.error('[bounty-payments] v3 could not retrieve connected account', {
            bountyId,
            requestId,
            acctErr,
          });
          return reply(
            {
              error:
                'We could not reach Stripe to check the hunter payout status. No funds have moved — please try again.',
              code: 'stripe_unavailable',
            },
            503
          );
        }
        if (!v3Account?.payouts_enabled) {
          await holdForOnboarding(
            'payouts_disabled',
            `Payouts are not enabled on the hunter account (${
              v3Account?.requirements?.disabled_reason ?? 'unknown reason'
            }).`
          );
          return reply(
            {
              released: false,
              status: 'awaiting_hunter_onboarding',
              architectureVersion: 3,
              error: 'The hunter cannot receive payouts yet. They have been notified.',
              code: 'payouts_disabled',
            },
            409
          );
        }

        const v3AmountCents = Number(v3Funding.amount_cents);
        // Integer cents throughout — v3 removes the float rounding surface
        // that v2's dollar arithmetic carries.
        const { feeCents: v3FeeCents, hunterCents: v3HunterCents } = splitPlatformFeeCents(
          v3AmountCents,
          PLATFORM_FEE_PERCENT
        );
        if (v3HunterCents <= 0) {
          return reply(
            { error: 'Computed hunter payout is not positive.', code: 'invalid_payout' },
            400
          );
        }

        // outcome: 'card' = the capture was definitively refused (the poster's
        // card really was not charged); 'transfer' = the card was charged but
        // the transfer was refused; 'unconfirmed' = Stripe's answer is unknown.
        // Only 'card' may tell the poster their card could not be charged.
        const failCapture = async (
          code: string,
          message: string,
          httpStatus: number,
          outcome: 'card' | 'transfer' | 'unconfirmed' = 'card'
        ) => {
          const { error: failStateErr } = (await withDbTimeout(
            supabaseAdmin
              .from('bounty_v3_funding')
              .update({
                state: 'capture_failed',
                hunter_id: v3HunterId,
                last_error_code: code,
                last_error_message: message,
                needs_reauthorization: code === 'capture_failed_expired',
                updated_at: new Date().toISOString(),
              })
              .eq('bounty_id', bountyId)
          )) as any;
          if (failStateErr) {
            console.error('[bounty-payments] v3 could not record release failure', {
              bountyId,
              requestId,
              code,
              failStateErr,
            });
          }
          // An unconfirmed outcome is not a failure: never mark an earlier
          // capture_release leg failed on a guess.
          if (outcome !== 'unconfirmed') {
            await supabaseAdmin
              .from('ledger_entries')
              .update({
                app_state: 'failed',
                stripe_state: 'failed',
                updated_at: new Date().toISOString(),
              })
              .eq('bounty_id', bountyId)
              .eq('leg', 'capture_release');
          }
          // The poster gets a retry path; the hunter is told it is delayed,
          // not lost. Neither party is left with a silently stuck bounty.
          if (outcome === 'card') {
            await notifyV3(
              v3PosterId,
              'release_failed',
              'Payment could not be completed',
              'We could not charge your card to pay this bounty. Open the bounty to try again — the hunter has been told the payment is delayed, not cancelled.'
            );
            await notifyV3(
              v3HunterId,
              'release_delayed',
              'Your payment is delayed',
              'There was a problem taking payment from the poster. Your payment is delayed, not lost — we have asked them to retry.'
            );
          } else {
            await notifyV3(
              v3HunterId,
              'release_delayed',
              'Your payment is delayed',
              'Your payment is delayed, not lost. We are looking into it.'
            );
          }
          return reply(
            { error: message, code, architectureVersion: 3, retryable: true },
            httpStatus
          );
        };

        // 1. Capture the full authorized amount.
        let accountOperation: string;
        try {
          accountOperation = await reserveAccountOperation(
            supabaseAdmin, v3HunterId, v3Hunter.stripe_connect_account_id,
            'bounty_release_v3', `release_v3:${bountyId}:${requestId}`
          );
        } catch {
          return reply({ error: 'Hunter payout account changed or is busy. Resume/cancel account replacement or contact support for reconciliation.', code: 'account_operation_blocked' }, 409);
        }
        const captureUnconfirmedMessage =
          'We could not confirm the charge. Financial operations are blocked until support reconciles this release.';
        let v3Captured: any;
        if (v3Funding.stripe_charge_id) {
          // An earlier attempt already captured this authorization and only a
          // later step failed. Never capture again: once the idempotency window
          // lapses Stripe refuses it as unexpected_state, which must not be
          // read as an expired authorization. Read the intent instead.
          try {
            v3Captured = await stripe.paymentIntents.retrieve(v3Funding.stripe_payment_intent_id);
          } catch (readErr: any) {
            console.error('[bounty-payments] v3 could not read the captured intent', {
              bountyId,
              requestId,
              readErrType: readErr?.type,
            });
            await finishAccountOperation(supabaseAdmin, accountOperation);
            return reply(
              {
                error:
                  'We could not reach Stripe to check this payment. No funds have moved — please try again.',
                code: 'stripe_unavailable',
                retryable: true,
              },
              503
            );
          }
        } else {
          try {
            v3Captured = await stripe.paymentIntents.capture(
              v3Funding.stripe_payment_intent_id,
              {},
              { idempotencyKey: `v3_capture_${bountyId}` }
            );
          } catch (capErr: any) {
            if (!isDefinitiveStripeRejection(capErr)) {
              return await failCapture(
                'capture_uncertain',
                captureUnconfirmedMessage,
                capErr?.type === 'StripeIdempotencyError' ? 409 : 503,
                'unconfirmed'
              );
            }
            const notCapturable =
              capErr?.code === 'payment_intent_unexpected_state' ||
              capErr?.raw?.code === 'payment_intent_unexpected_state';
            if (!notCapturable) {
              await finishAccountOperation(supabaseAdmin, accountOperation);
              return await failCapture(
                'capture_failed',
                capErr?.message ?? 'The payment could not be captured.',
                409
              );
            }
            // Not capturable: the intent's real status decides. 'succeeded'
            // means an earlier capture already landed — continue to the
            // transfer rather than asking the poster to authorize (and pay) again.
            let livePi: any = null;
            try {
              livePi = await stripe.paymentIntents.retrieve(v3Funding.stripe_payment_intent_id);
            } catch (readErr: any) {
              console.error('[bounty-payments] v3 could not read intent after capture refusal', {
                bountyId,
                requestId,
                readErrType: readErr?.type,
              });
            }
            if (livePi?.status === 'succeeded') {
              v3Captured = livePi;
            } else if (!livePi) {
              await finishAccountOperation(supabaseAdmin, accountOperation);
              return await failCapture('capture_uncertain', captureUnconfirmedMessage, 503, 'unconfirmed');
            } else {
              await finishAccountOperation(supabaseAdmin, accountOperation);
              const expired = ['canceled', 'requires_payment_method'].includes(livePi.status);
              return await failCapture(
                expired ? 'capture_failed_expired' : 'capture_failed',
                expired
                  ? 'The card authorization for this bounty expired and could not be charged.'
                  : 'The payment could not be captured yet. Please try again shortly.',
                409
              );
            }
          }
        }

        const v3ChargeId =
          typeof v3Captured?.latest_charge === 'string'
            ? v3Captured.latest_charge
            : (v3Captured?.latest_charge?.id ?? null);
        if (v3Captured?.status !== 'succeeded' || !v3ChargeId) {
          return await failCapture(
            'capture_not_settled',
            'The payment was not captured successfully.',
            409
          );
        }

        const { error: chargeRecordErr } = (await withDbTimeout(
          supabaseAdmin
            .from('bounty_v3_funding')
            .update({
              stripe_charge_id: v3ChargeId,
              captured_at: new Date().toISOString(),
              hunter_id: v3HunterId,
              platform_fee_cents: v3FeeCents,
              hunter_amount_cents: v3HunterCents,
              updated_at: new Date().toISOString(),
            })
            .eq('bounty_id', bountyId)
        )) as any;
        if (chargeRecordErr) {
          // Not fatal: a retry reads the intent back instead of re-capturing.
          console.error('[bounty-payments] v3 could not record the captured charge', {
            bountyId,
            requestId,
            chargeId: v3ChargeId,
            chargeRecordErr,
          });
        }

        // 2. Ask Stripe whether this bounty already has a release transfer.
        //    The funding row can miss one, because the write after
        //    transfers.create can fail. Once the 24h key window passes, a retry
        //    would not replay that transfer. It would send a second one.
        //    Stripe's transfer list is the record, so read it first.
        const v3TransferGroup = v3Funding.transfer_group ?? `bounty_${bountyId}`;
        let v3Prior: PriorV3ReleaseTransfer;
        try {
          const listed = await stripe.transfers.list({ transfer_group: v3TransferGroup, limit: 100 });
          v3Prior = priorV3ReleaseTransfer(listed?.data as TransferLike[] | undefined, bountyId);
        } catch (listErr: any) {
          console.error('[bounty-payments] v3 could not list prior transfers', {
            bountyId,
            requestId,
            listErrType: listErr?.type,
          });
          await finishAccountOperation(supabaseAdmin, accountOperation);
          return reply(
            {
              error:
                'We could not reach Stripe to check this payment. The hunter has not been paid yet — please try again.',
              code: 'stripe_unavailable',
              retryable: true,
            },
            503
          );
        }
        if (v3Prior.kind === 'reversed') {
          await finishAccountOperation(supabaseAdmin, accountOperation);
          console.error('[bounty-payments] CRITICAL: v3 release refused, Stripe reversed this bounty\'s transfer', {
            bountyId,
            requestId,
            transferId: v3Prior.transfer.id,
            amountReversed: v3Prior.transfer.amount_reversed ?? null,
          });
          await recordV3ReleaseFinding(supabaseAdmin, 'reversed', {
            bountyId,
            hunterId: v3HunterId,
            transferId: v3Prior.transfer.id,
            amountCents: v3Prior.transfer.amount ?? null,
            amountReversedCents: v3Prior.transfer.amount_reversed ?? null,
            source: 'stripe_listing',
          });
          return reply(
            {
              error:
                'The payment for this bounty was already sent and then reversed. Our team needs to review it, so no new payment was sent.',
              code: 'transfer_reversed',
              transferId: v3Prior.transfer.id,
              architectureVersion: 3,
            },
            409
          );
        }

        // 3. Transfer the after-fee amount, drawn from this exact charge and
        //    carrying the bounty's transfer_group. If Stripe already has one,
        //    record that transfer and do not send another.
        let v3Transfer: any = v3Prior.kind === 'existing' ? v3Prior.transfer : null;
        // What actually moves: an adopted transfer's own amount, not today's
        // recomputation (the fee rate may have changed since the first try).
        const v3Sent = v3ReleaseAmounts(v3Prior, v3AmountCents, {
          hunterCents: v3HunterCents,
          feeCents: v3FeeCents,
        });
        if (v3Transfer) {
          console.warn('[bounty-payments] v3 release adopting existing transfer instead of sending again', {
            bountyId,
            requestId,
            transferId: v3Transfer.id,
            amountCents: v3Sent.hunterCents,
          });
          // The transfer.created event for it may already be exhausted, and it
          // is the only thing that confirms a release. Tell support.
          await recordV3ReleaseFinding(supabaseAdmin, 'adopted', {
            bountyId,
            hunterId: v3HunterId,
            transferId: v3Transfer.id,
            amountCents: v3Sent.hunterCents,
            source: 'stripe_listing',
          });
        } else {
          try {
            v3Transfer = await stripe.transfers.create(
              {
                amount: v3HunterCents,
                currency: 'usd',
                destination: v3Hunter.stripe_connect_account_id,
                source_transaction: v3ChargeId,
                transfer_group: v3TransferGroup,
                // No request id: a retry must replay this exact request.
                metadata: {
                  bounty_id: bountyId,
                  hunter_id: v3HunterId,
                  purpose: 'bounty_release_v3',
                  payment_architecture_version: '3',
                },
              },
              { idempotencyKey: `v3_release_${bountyId}` }
            );
          } catch (trErr: any) {
            if (isDefinitiveStripeRejection(trErr)) await finishAccountOperation(supabaseAdmin, accountOperation);
            // Captured but not transferred: the money is sitting on the platform
            // balance, so this must be loud rather than silent.
            console.error('[bounty-payments] v3 transfer failed AFTER capture', {
              bountyId,
              requestId,
              chargeId: v3ChargeId,
              trErr,
            });
            return await failCapture(
              'transfer_failed_after_capture',
              isDefinitiveStripeRejection(trErr)
                ? (trErr?.message ?? 'The payment was captured but could not be sent to the hunter.')
                : 'We could not confirm the transfer. Financial operations are blocked until support reconciles this release.',
              trErr?.type === 'StripeIdempotencyError' ? 409 : 502,
              isDefinitiveStripeRejection(trErr) ? 'transfer' : 'unconfirmed'
            );
          }
        }

        // 4. Ledger. app_state='succeeded' because Stripe accepted both
        //    requests. stripe_state stays 'pending' — only transfer.created
        //    with reversed=false promotes it to 'confirmed'. A 200 from the
        //    API is never proof; this is the rule v1 withdrawals enforce.
        //    The amount is what Stripe actually sent, which matters when an
        //    existing transfer was adopted above.
        const { error: v3RelLedgerErr } = (await withDbTimeout(
          supabaseAdmin.from('ledger_entries').insert({
            bounty_id: bountyId,
            transfer_group: v3TransferGroup,
            leg: 'capture_release',
            app_state: 'succeeded',
            stripe_state: 'pending',
            amount_cents: Number(v3Transfer.amount ?? v3HunterCents),
            currency: 'usd',
            stripe_payment_intent_id: v3Funding.stripe_payment_intent_id,
            stripe_charge_id: v3ChargeId,
            stripe_transfer_id: v3Transfer.id,
            user_id: v3HunterId,
            metadata: {
              source: 'bounty_payments_v3_release',
              payment_architecture_version: 3,
              request_id: requestId,
              platform_fee_cents: v3Sent.feeCents,
              gross_amount_cents: v3AmountCents,
              ...(v3Sent.adopted ? { adopted_existing_transfer: true } : {}),
            },
          })
        )) as any;
        // 23505: a retry already wrote this transfer's row (one per leg+transfer).
        const v3LedgerRecorded =
          !v3RelLedgerErr || (v3RelLedgerErr as { code?: string }).code === '23505';
        if (!v3LedgerRecorded) {
          console.error('[bounty-payments] v3 release ledger insert failed', {
            bountyId,
            requestId,
            transferId: v3Transfer.id,
            v3RelLedgerErr,
          });
        }

        const { error: v3FundingUpdateError } = await withDbTimeout(
          supabaseAdmin
            .from('bounty_v3_funding')
            .update({
              state: 'capturing',
              stripe_transfer_id: v3Transfer.id,
              // Step 1 wrote today's split. An adopted transfer replaces it
              // with what Stripe actually sent.
              ...(v3Sent.adopted
                ? { platform_fee_cents: v3Sent.feeCents, hunter_amount_cents: v3Sent.hunterCents }
                : {}),
              last_error_code: null,
              last_error_message: null,
              updated_at: new Date().toISOString(),
            })
            .eq('bounty_id', bountyId)
        ) as any;
        if (v3FundingUpdateError) {
          // Stripe accepted the transfer but it is not recorded, so the
          // transfer.created webhook cannot confirm it and the bounty would
          // stay in progress. Not a success: a retry replays the same capture
          // and transfer (both keyed) and records it — nothing moves twice.
          console.error('[bounty-payments] CRITICAL: v3 transfer created but funding row not updated', {
            bountyId,
            requestId,
            transferId: v3Transfer.id,
            v3FundingUpdateError,
          });
          return reply(
            {
              error:
                'The payment was sent but we could not record it. Try again to finish — nothing will be charged or paid twice.',
              code: 'record_update_failed',
              transferId: v3Transfer.id,
              architectureVersion: 3,
              retryable: true,
            },
            503
          );
        }
        if (v3LedgerRecorded) {
          await finishAccountOperation(supabaseAdmin, accountOperation);
        }
        await finishIfReviewed();

        return reply({
          released: false,
          transferId: v3Transfer.id,
          hunterId: v3HunterId,
          amount: v3AmountCents / 100,
          platformFee: v3Sent.feeCents / 100,
          hunterAmount: v3Sent.hunterCents / 100,
          status: 'release_pending',
          architectureVersion: 3,
          ...(v3Sent.adopted ? { adoptedExistingTransfer: true } : {}),
        });
      }

      const { data: bp, error: bpErr } = (await withDbTimeout(
        supabaseAdmin.from('bounty_payments').select('*').eq('bounty_id', bountyId).maybeSingle()
      )) as any;
      if (bpErr) {
        return reply(
          { error: 'Failed to load bounty payment.', code: 'payment_load_failed', retryable: true },
          500
        );
      }
      if (!bp) {
        return reply({ error: 'No payment record for this bounty.', code: 'no_payment' }, 404);
      }
      if (bp.poster_id !== actingPosterId) {
        return reply({ error: 'Only the poster can release funds.', code: 'not_poster' }, 403);
      }

      // Idempotent: only the Stripe transfer.created webhook makes a Phase 2
      // payment released. A transfer request is intentionally represented
      // separately until webhook reconciliation confirms it.
      if (bp.status === 'released' && bp.stripe_transfer_id) {
        await finishIfReviewed();
        return reply({
          released: true,
          transferId: bp.stripe_transfer_id,
          status: 'released',
          reused: true,
        });
      }

      if (bp.status === 'release_pending' && bp.stripe_transfer_id) {
        await finishIfReviewed();
        return reply(
          {
            error: 'Transfer requested. Waiting for Stripe confirmation.',
            released: false,
            transferId: bp.stripe_transfer_id,
            status: 'release_pending',
            reused: true,
            message: 'Transfer requested. Waiting for Stripe confirmation.',
          },
          409
        );
      }

      // Only a captured payment, or a transfer Stripe has terminally failed,
      // can start a release attempt. A `failed` retry intentionally uses a
      // new deterministic key below; retrying with the old key would replay
      // Stripe's prior failed response forever. Other terminal states remain
      // non-releasable.
      if (!['authorized', 'captured', 'failed'].includes(bp.status)) {
        return reply(
          {
            error: `Cannot release a bounty payment in status "${bp.status}".`,
            code: 'invalid_status',
            status: bp.status,
          },
          409
        );
      }

      // The payee is always the bounty's accepted hunter. A hunterId in the
      // body is only checked against it, never used to pick who gets paid;
      // otherwise a poster could send the captured escrow to any
      // payout-enabled account. Same rule as /wallet/release.
      const { data: bountyRow, error: bountyRowErr } = (await withDbTimeout(
        supabaseAdmin.from('bounties').select('accepted_by').eq('id', bountyId).maybeSingle()
      )) as any;
      if (bountyRowErr) {
        return reply(
          { error: 'Failed to load bounty.', code: 'bounty_load_failed', retryable: true },
          500
        );
      }
      if (!bountyRow?.accepted_by) {
        return reply({ error: 'No hunter is assigned to this bounty.', code: 'no_hunter' }, 400);
      }
      const payee = authorizeRelease({
        callerId: actingPosterId,
        requestedHunterId: hunterIdInput,
        // Ownership was checked above against bp.poster_id.
        bounty: { user_id: bp.poster_id, accepted_by: bountyRow.accepted_by },
      });
      if (!payee.ok) {
        console.warn('[bounty-payments] release rejected', {
          requestId,
          bountyId,
          code: payee.code,
        });
        return reply({ error: payee.error, code: payee.code }, payee.status);
      }
      const hunterId = payee.hunterId;

      // Funding time is when Stripe took the money, not when the intent was
      // created, so read the charge. Its Radar verdict is stored on the way.
      let fundingCharge: any = null;
      try {
        let fundingChargeId: string | null = bp.stripe_charge_id ?? null;
        if (!fundingChargeId && bp.stripe_payment_intent_id) {
          const pi = await stripe.paymentIntents.retrieve(bp.stripe_payment_intent_id);
          if (pi.status === 'succeeded') fundingChargeId = (pi.latest_charge as string) ?? null;
        }
        if (fundingChargeId) fundingCharge = await stripe.charges.retrieve(fundingChargeId);
      } catch (chargeErr) {
        console.error('[bounty-payments] could not read the funding charge', {
          bountyId,
          requestId,
          chargeErr,
        });
        return reply(
          {
            error:
              'We could not reach Stripe to check this payment. No funds have moved — please try again.',
            code: 'stripe_unavailable',
            retryable: true,
          },
          503
        );
      }
      if (!fundingCharge) {
        return reply(
          {
            error: 'The bounty payment has not been captured yet. Try again shortly.',
            code: 'not_captured',
          },
          409
        );
      }
      const { error: radarErr } = await supabaseAdmin.rpc(
        'fn_record_radar_outcome',
        radarOutcomeArgs({
          userId: bp.poster_id,
          paymentIntentId: bp.stripe_payment_intent_id ?? null,
          purpose: 'bounty_escrow',
          charge: fundingCharge,
          source: 'release',
        })
      );
      if (radarErr) console.warn('[bounty-payments] radar outcome not stored', { code: radarErr.code });

      const hold = await checkReleaseHold(supabaseAdmin as unknown as HoldRpcClient, {
        bountyId,
        posterId: bp.poster_id,
        hunterId,
        grossAmount: Number(bp.amount),
        fundedAt:
          typeof fundingCharge.created === 'number'
            ? new Date(fundingCharge.created * 1000).toISOString()
            : null,
        rail: 'v2',
      });
      if (!hold.ok) return reply(hold.body, hold.status);

      // Verify the hunter is payout-ready on Stripe Connect.
      const { data: hunterProfile, error: hunterErr } = (await withDbTimeout(
        supabaseAdmin
          .from('profiles')
          .select('stripe_connect_account_id, stripe_connect_payouts_enabled')
          .eq('id', hunterId)
          .maybeSingle()
      )) as any;
      if (hunterErr) {
        return reply(
          {
            error: 'Failed to load hunter payout profile.',
            code: 'hunter_profile_load_failed',
            retryable: true,
          },
          500
        );
      }
      if (!hunterProfile?.stripe_connect_account_id) {
        return reply(
          {
            error: 'The hunter has not completed payout onboarding yet.',
            code: 'hunter_not_onboarded',
          },
          400
        );
      }
      if (hunterProfile.stripe_connect_payouts_enabled !== true) {
        return reply(
          { error: 'The hunter cannot receive payouts yet.', code: 'hunter_payouts_disabled' },
          400
        );
      }

      // The charge id should already be set by the payment_intent.succeeded
      // webhook. If it's missing (webhook lag), resolve it live from the PI.
      let chargeId: string | null = bp.stripe_charge_id ?? null;
      if (!chargeId && bp.stripe_payment_intent_id) {
        try {
          const pi = await stripe.paymentIntents.retrieve(bp.stripe_payment_intent_id);
          chargeId = (pi.latest_charge as string) ?? null;
          if (pi.status !== 'succeeded') {
            return reply(
              {
                error: 'The bounty payment has not been captured yet. Try again shortly.',
                code: 'not_captured',
              },
              409
            );
          }
        } catch (_piErr) {
          /* fall through to the missing-charge guard below */
        }
      }
      if (!chargeId) {
        return reply(
          {
            error: 'Could not resolve the settled charge for this bounty. Try again shortly.',
            code: 'no_charge',
          },
          409
        );
      }

      const amount = Number(bp.amount);
      // Integer-cents split shared with v1/v3 and the web receipt — the old
      // dollar-float form rounded half-cents down (e.g. $11.50 → $0.57 fee).
      const {
        platformFee,
        hunterAmount,
        hunterCents: hunterAmountCents,
      } = splitPlatformFeeDollars(amount, PLATFORM_FEE_PERCENT);
      if (hunterAmountCents <= 0) {
        return reply(
          { error: 'Computed hunter payout is not positive.', code: 'invalid_payout' },
          400
        );
      }

      // Create the Transfer, drawing from the specific settled charge
      // (source_transaction) so Connect balance accounting is exact. Stripe
      // idempotency key makes duplicate requests for one attempt a no-op.
      // Once Stripe has confirmed a terminal failure, the prior transfer id
      // becomes the deterministic retry suffix for exactly one new attempt.
      const transferIdempotencyKey =
        bp.status === 'failed' && bp.stripe_transfer_id
          ? `bounty_release_retry_${bp.id}_${bp.stripe_transfer_id}`
          : `bounty_release_${bp.id}`;
      let accountOperation: string;
      try {
        accountOperation = await reserveAccountOperation(
          supabaseAdmin, hunterId, hunterProfile.stripe_connect_account_id,
          'bounty_release_v2', `release_v2:${bp.id}:${requestId}`
        );
      } catch {
        return reply({ error: 'Hunter payout account changed or is busy. Resume/cancel account replacement or contact support for reconciliation.', code: 'account_operation_blocked' }, 409);
      }
      let transfer: any;
      try {
        transfer = await stripe.transfers.create(
          {
            amount: hunterAmountCents,
            currency: 'usd',
            destination: hunterProfile.stripe_connect_account_id,
            source_transaction: chargeId,
            transfer_group: bp.transfer_group ?? `bounty_${bountyId}`,
            // No request id: a retry must replay this exact request.
            metadata: {
              bounty_id: bountyId,
              hunter_id: hunterId,
              poster_id: bp.poster_id,
            },
          },
          { idempotencyKey: transferIdempotencyKey }
        );
      } catch (transferErr: any) {
        if (isDefinitiveStripeRejection(transferErr)) await finishAccountOperation(supabaseAdmin, accountOperation);
        // The charge was captured successfully; only the transfer failed. Leave
        // status at 'captured' so a retry goes straight back to this step. No
        // funds are lost — they remain on the platform balance.
        console.error('[bounty-payments] Transfer failed after capture', {
          bountyId,
          requestId,
          bpId: bp.id,
          transferErr,
        });
        if (transferErr?.type === 'StripeIdempotencyError') {
          // An earlier attempt under this key used different parameters and
          // may have succeeded. Never a definite failure: verify first.
          return reply(
            {
              error:
                'An earlier release attempt for this bounty may already have gone through. Check the bounty before trying again — support can confirm it.',
              code: 'idempotency_conflict',
              retryable: false,
            },
            409
          );
        }
        return reply(
          {
            error:
              isDefinitiveStripeRejection(transferErr)
                ? 'Payment is held safely but the transfer to the hunter failed. Please retry.'
                : 'We could not confirm the transfer. Financial operations are blocked until support reconciles this release.',
            code: 'transfer_failed',
            retryable: true,
          },
          502
        );
      }

      const { error: updErr } = (await withDbTimeout(
        supabaseAdmin
          .from('bounty_payments')
          .update({
            hunter_id: hunterId,
            stripe_transfer_id: transfer.id,
            platform_fee_amount: platformFee,
            status: 'release_pending',
            updated_at: new Date().toISOString(),
          })
          .eq('id', bp.id)
          // Do not overwrite a webhook that reconciled transfer.created while
          // this request was awaiting its database write.
          .in('status', ['authorized', 'captured', 'failed'])
      )) as any;
      if (updErr) {
        // Transfer succeeded but the row write failed. The Stripe idempotency
        // key on the transfer means a retry won't double-pay; surface for
        // reconciliation rather than silently succeeding.
        console.error('[bounty-payments] CRITICAL: transfer created but row update failed', {
          bountyId,
          requestId,
          bpId: bp.id,
          transferId: transfer.id,
          updErr,
        });
        return reply(
          {
            error:
              'Stripe accepted the transfer but its record could not be confirmed. Financial operations are blocked; contact support for reconciliation before retrying.',
            code: 'record_update_failed',
            transferId: transfer.id,
            retryable: false,
          },
          500
        );
      }

      await finishAccountOperation(supabaseAdmin, accountOperation);
      await finishIfReviewed();
      return reply({
        released: false,
        transferId: transfer.id,
        hunterId,
        amount,
        platformFee,
        hunterAmount,
        status: 'release_pending',
      });
    }

    // ───────────────────────────────────────────────────────────────────────
    // POST /bounty-payments/cancel — cancel (pre-capture) or refund (post-capture)
    // ───────────────────────────────────────────────────────────────────────
    if (req.method === 'POST' && subPath === '/cancel') {
      const body = await req.json().catch(() => ({}));
      const bountyId = sanitizeText(body?.bountyId ?? body?.bounty_id);
      if (!bountyId) {
        return reply({ error: 'bountyId is required.', code: 'bounty_id_required' }, 400);
      }

      const { data: bp, error: bpErr } = (await withDbTimeout(
        supabaseAdmin.from('bounty_payments').select('*').eq('bounty_id', bountyId).maybeSingle()
      )) as any;
      if (bpErr) {
        return reply(
          { error: 'Failed to load bounty payment.', code: 'payment_load_failed', retryable: true },
          500
        );
      }
      if (!bp) {
        return reply({ error: 'No payment record for this bounty.', code: 'no_payment' }, 404);
      }
      if (bp.poster_id !== userId) {
        return reply(
          { error: 'Only the poster can cancel this bounty payment.', code: 'not_poster' },
          403
        );
      }

      // Idempotent terminal states.
      if (bp.status === 'canceled') {
        return reply({ canceled: true, status: 'canceled', reused: true });
      }
      if (bp.status === 'refunded') {
        return reply({
          refunded: true,
          status: bp.status,
          refundId: bp.stripe_refund_id ?? null,
          reused: true,
        });
      }
      if (bp.status === 'released') {
        return reply(
          {
            error: 'Funds have already been released to the hunter and cannot be canceled here.',
            code: 'already_released',
          },
          409
        );
      }

      // A release held for review (or rejected) keeps the money where it is.
      const holdOnCancel = await checkRefundNotHeld(supabaseAdmin as unknown as HoldLookupClient, bountyId);
      if (!holdOnCancel.ok) return reply(holdOnCancel.body, holdOnCancel.status);

      // Escrow commitment: same rule as /wallet/refund. After a hunter is
      // accepted the poster cannot cancel or refund the payment unilaterally.
      // Passing the gate also claims the bounty under its row lock, so an
      // acceptance can't land before the Stripe cancel/refund below (#883).
      const gate = await checkOwnerRefundGate(supabaseAdmin, bountyId, userId);
      if (!gate.ok) {
        return reply(
          { error: gate.error, code: gate.code, retryable: gate.retryable },
          gate.status
        );
      }

      // Pre-capture: cancel the PaymentIntent (no charge ever settles).
      let capturedBeforeCancel = false;
      if (bp.status === 'pending_payment' || bp.status === 'authorized') {
        if (bp.stripe_payment_intent_id) {
          let cancelErr: any = null;
          try {
            await stripe.paymentIntents.cancel(bp.stripe_payment_intent_id);
          } catch (err: any) {
            cancelErr = err;
          }
          if (cancelErr) {
            // Stripe refusing because the intent is no longer cancelable is a
            // definite "nothing was canceled"; any other non-definitive error
            // leaves the outcome unknown. Either way the intent's real status
            // decides what happened, never the error alone: an intent that
            // already succeeded (webhook still in flight) is a captured charge
            // and must be refunded, not recorded as canceled.
            const notCancelable = cancelErr?.code === 'payment_intent_unexpected_state';
            if (!notCancelable && isDefinitiveStripeRejection(cancelErr)) {
              await releaseOwnerRefundClaim(supabaseAdmin, bountyId, userId);
              throw cancelErr;
            }
            let livePi: any = null;
            try {
              livePi = await stripe.paymentIntents.retrieve(bp.stripe_payment_intent_id);
            } catch (readErr: any) {
              console.error('[bounty-payments] cancel: could not read payment intent state', {
                bountyId,
                requestId,
                bpId: bp.id,
                notCancelable,
                readErrType: readErr?.type,
              });
            }
            const liveStatus = livePi?.status ?? null;
            if (liveStatus === 'succeeded') {
              // Record the capture the payment_intent.succeeded webhook would
              // have, then refund it in the post-capture branch below. Same
              // non-regressing guard as the webhook.
              const liveChargeId =
                typeof livePi.latest_charge === 'string'
                  ? livePi.latest_charge
                  : (livePi.latest_charge?.id ?? null);
              const { error: capturedErr } = (await withDbTimeout(
                supabaseAdmin
                  .from('bounty_payments')
                  .update({
                    status: 'captured',
                    stripe_charge_id: liveChargeId,
                    updated_at: new Date().toISOString(),
                  })
                  .eq('id', bp.id)
                  .in('status', ['pending_payment', 'authorized'])
              )) as any;
              if (capturedErr) {
                // The refund below still runs and writes the final status.
                console.error('[bounty-payments] cancel: could not record late capture', {
                  bountyId,
                  requestId,
                  bpId: bp.id,
                  capturedErr,
                });
              }
              bp.status = 'captured';
              bp.stripe_charge_id = liveChargeId;
              capturedBeforeCancel = true;
            } else if (liveStatus !== 'canceled') {
              if (notCancelable && liveStatus) {
                // Nothing was canceled and nothing moved (typically still
                // processing): release the claim so a later retry can run.
                await releaseOwnerRefundClaim(supabaseAdmin, bountyId, userId);
                return reply(
                  {
                    error:
                      'This payment is still being processed. Nothing was changed — try again in a few minutes.',
                    code: 'payment_processing',
                    retryable: true,
                  },
                  409
                );
              }
              // Outcome unknown: the cancel may still land. Keep the claim so a
              // hire cannot slip in, and say so rather than "try again".
              console.error('[bounty-payments] cancel outcome unconfirmed', {
                bountyId,
                requestId,
                bpId: bp.id,
                liveStatus,
                cancelErrType: cancelErr?.type,
                cancelErrCode: cancelErr?.code,
              });
              // Page the admins so the copy below is true: reconciliation does
              // not sweep bounty_payments, so nothing else would notice.
              try {
                const { error: alertErr } = await supabaseAdmin.rpc('fn_notify_admins', {
                  p_type: 'payment_cancel_unconfirmed',
                  p_severity: 'critical',
                  p_title: 'Bounty payment cancel unconfirmed',
                  p_body:
                    'Stripe did not confirm a cancel and the payment intent could not be read. Check the intent in Stripe and settle the bounty payment by hand.',
                  p_data: { bountyPaymentId: bp.id, requestId, liveStatus },
                  p_bounty_id: bountyId,
                });
                if (alertErr) {
                  console.error('[bounty-payments] cancel: admin alert failed', { bountyId, requestId, alertErr });
                }
              } catch (alertErr) {
                console.error('[bounty-payments] cancel: admin alert failed', { bountyId, requestId, alertErr });
              }
              return reply(
                {
                  error:
                    "We couldn't confirm whether this payment was cancelled. Nothing more will be charged — support will check it and update the bounty.",
                  code: 'cancel_unconfirmed',
                  retryable: false,
                },
                503
              );
            }
          }
        }
      }
      if (
        !capturedBeforeCancel &&
        (bp.status === 'pending_payment' || bp.status === 'authorized')
      ) {
        const { error: updErr } = (await withDbTimeout(
          supabaseAdmin
            .from('bounty_payments')
            .update({ status: 'canceled', updated_at: new Date().toISOString() })
            .eq('id', bp.id)
        )) as any;
        if (updErr) {
          return reply(
            {
              error: 'Payment intent canceled but the record could not be updated.',
              code: 'record_update_failed',
              retryable: true,
            },
            500
          );
        }
        return reply({ canceled: true, status: 'canceled' });
      }

      // Post-capture: issue a real refund.
      if (bp.status === 'captured' || bp.status === 'refund_pending') {
        if (!bp.stripe_payment_intent_id) {
          await releaseOwnerRefundClaim(supabaseAdmin, bountyId, userId);
          return reply(
            { error: 'Missing payment intent; cannot refund.', code: 'no_payment_intent' },
            500
          );
        }
        let refunds: any[];
        try {
          refunds = await listPaymentIntentRefunds(stripe, bp.stripe_payment_intent_id);
        } catch (refundErr: any) {
          console.error('[bounty-payments] Could not reconcile existing refunds', {
            bountyId,
            requestId,
            bpId: bp.id,
            refundErr,
          });
          await releaseOwnerRefundClaim(supabaseAdmin, bountyId, userId);
          return reply(
            {
              error: 'Could not verify the existing refund. Please try again.',
              code: 'refund_lookup_failed',
              retryable: true,
            },
            502
          );
        }

        let coverage = summarizeRefundCoverage(Number(bp.amount), refunds);
        if (coverage.remainingCents > 0) {
          let refund: any;
          try {
            refund = await stripe.refunds.create(
              {
                payment_intent: bp.stripe_payment_intent_id,
                amount: coverage.remainingCents,
                reason: 'requested_by_customer',
                metadata: { bounty_id: bountyId, request_id: requestId },
              },
              { idempotencyKey: `bounty_refund_${bp.id}_${requestId}` }
            );
          } catch (refundErr: any) {
            console.error('[bounty-payments] Refund failed', {
              bountyId,
              requestId,
              bpId: bp.id,
              refundErr,
            });
            if (isDefinitiveStripeRejection(refundErr)) {
              await releaseOwnerRefundClaim(supabaseAdmin, bountyId, userId);
            }
            return reply(
              {
                error: 'Refund could not be processed. Please try again.',
                code: 'refund_failed',
                retryable: true,
              },
              502
            );
          }
          refunds = [...refunds, refund];
          coverage = summarizeRefundCoverage(Number(bp.amount), refunds);
        }

        if (!coverage.status) {
          await releaseOwnerRefundClaim(supabaseAdmin, bountyId, userId);
          return reply(
            {
              error: 'The full refund has not been accepted. Please try again.',
              code: 'refund_failed',
              retryable: true,
            },
            502
          );
        }

        const { error: updErr } = (await withDbTimeout(
          supabaseAdmin
            .from('bounty_payments')
            .update({
              status: coverage.status,
              stripe_refund_id: coverage.stripeRefundId,
              updated_at: new Date().toISOString(),
            })
            .eq('id', bp.id)
        )) as any;
        if (updErr) {
          console.error('[bounty-payments] Refund created but row update failed', {
            bountyId,
            requestId,
            bpId: bp.id,
            refundId: coverage.stripeRefundId,
            updErr,
          });
          return reply({
            refunded: true,
            status: coverage.status,
            refundId: coverage.stripeRefundId,
            warning: 'record_update_failed',
          });
        }
        return reply({ refunded: true, status: coverage.status, refundId: coverage.stripeRefundId });
      }

      await releaseOwnerRefundClaim(supabaseAdmin, bountyId, userId);
      return reply(
        {
          error: `Cannot cancel a bounty payment in status "${bp.status}".`,
          code: 'invalid_status',
          status: bp.status,
        },
        409
      );
    }

    return reply({ error: 'Not found', code: 'not_found' }, 404);
  } catch (err: any) {
    if (err?.code === 'DB_TIMEOUT') {
      return reply(
        {
          error: 'Service temporarily unavailable. Please try again shortly.',
          code: 'db_timeout',
          retryable: true,
        },
        503
      );
    }
    console.error('[bounty-payments] Unhandled error', {
      requestId,
      subPath,
      message: err?.message,
      type: err?.type,
      code: err?.code,
    });
    if (err?.type === 'StripeIdempotencyError') {
      // A keyed Stripe request was replayed with different parameters: the
      // first attempt may have succeeded, so this is not a failure to retry.
      return reply(
        {
          error:
            'This payment request conflicts with an earlier attempt that may have gone through. Refresh the bounty to check its status before trying again.',
          code: 'idempotency_conflict',
          retryable: false,
        },
        409
      );
    }
    return reply(
      {
        error: 'Payment service temporarily unavailable. Please try again.',
        code: err?.code ?? 'bounty_payment_service_error',
        retryable: true,
      },
      500
    );
  }
});
