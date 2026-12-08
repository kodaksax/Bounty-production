// Stores Stripe Radar's verdict on a charge (payment_radar_outcomes), for the
// release review rule and the admin user page. Ids, amounts and enums only:
// never card details or billing data, which the charge also carries.
//
// Pure module (no Deno APIs) so jest can exercise it.

export interface RadarChargeLike {
  id: string;
  amount?: number | null;
  created?: number | null;
  outcome?: {
    type?: string | null;
    reason?: string | null;
    risk_level?: string | null;
    risk_score?: number | null;
  } | null;
}

export interface RadarIntentLike {
  id: string;
  metadata?: Record<string, string | undefined> | null;
  latest_charge?: string | { id: string } | null;
}

export interface RadarRpcClient {
  rpc(
    fn: string,
    args: Record<string, unknown>
  ): PromiseLike<{ error: { code?: string; message?: string } | null }>;
}

export type RadarSource = 'webhook' | 'release' | 'backfill';

export function radarOutcomeArgs(params: {
  userId: string;
  paymentIntentId: string | null;
  purpose: string | null;
  charge: RadarChargeLike;
  source: RadarSource;
}): Record<string, unknown> {
  const { charge } = params;
  return {
    p_user_id: params.userId,
    p_charge_id: charge.id,
    p_payment_intent_id: params.paymentIntentId,
    p_purpose: params.purpose,
    p_amount: typeof charge.amount === 'number' ? charge.amount / 100 : null,
    p_outcome_type: charge.outcome?.type ?? null,
    p_risk_level: charge.outcome?.risk_level ?? null,
    p_risk_score: typeof charge.outcome?.risk_score === 'number' ? charge.outcome.risk_score : null,
    p_outcome_reason: charge.outcome?.reason ?? null,
    p_charge_created_at:
      typeof charge.created === 'number' ? new Date(charge.created * 1000).toISOString() : null,
    p_source: params.source,
  };
}

/**
 * Loads the intent's latest charge and stores its verdict. Never throws:
 * a webhook that moves money must not fail because this did.
 */
export async function recordRadarOutcome(args: {
  client: RadarRpcClient;
  paymentIntent: RadarIntentLike;
  retrieveCharge: (chargeId: string) => Promise<RadarChargeLike>;
  source?: RadarSource;
}): Promise<'recorded' | 'skipped' | 'error'> {
  try {
    const { paymentIntent } = args;
    const userId = paymentIntent.metadata?.user_id ?? paymentIntent.metadata?.poster_id;
    const latest = paymentIntent.latest_charge;
    const chargeId = typeof latest === 'string' ? latest : latest?.id;
    if (!userId || !chargeId) return 'skipped';
    const charge = await args.retrieveCharge(chargeId);
    const { error } = await args.client.rpc(
      'fn_record_radar_outcome',
      radarOutcomeArgs({
        userId,
        paymentIntentId: paymentIntent.id,
        purpose: paymentIntent.metadata?.purpose ?? null,
        charge,
        source: args.source ?? 'webhook',
      })
    );
    if (error) {
      console.warn('[radar-outcome] not stored', { chargeId, code: error.code });
      return 'error';
    }
    return 'recorded';
  } catch (err) {
    console.warn('[radar-outcome] not stored', { err: String(err) });
    return 'error';
  }
}
