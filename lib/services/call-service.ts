/**
 * Bounty calls between a poster and the helper they hired.
 *
 * Calls go phone to phone: when the server allows it
 * (20261201120000_poster_hunter_calls.sql), it hands over the other person's
 * verified number, and the app opens the phone's own dialer on it. Bounty
 * never sees the call itself. Both people see each other's real number.
 *
 * The other person's number is only ever asked for at the moment of a tap
 * (revealNumber) and is never stored or shown in the app, except as a
 * fallback on a device that can't place calls.
 */
import { Linking } from 'react-native';
import { supabase } from 'lib/supabase';
import { capture } from 'lib/posthog';

export type CallEntryPoint = 'thread_header' | 'job_page' | 'call_sheet';

export interface CallAvailability {
  allowed: boolean;
  reason: string | null;
  callerRole: 'poster' | 'hunter' | null;
}

export interface MyCallNumber {
  hasPhone: boolean;
  last4: string | null;
  callsEnabled: boolean;
}

export type RevealResult = { ok: true; phone: string } | { ok: false; reason: string };

function toAvailability(v: any): CallAvailability {
  return {
    allowed: v?.allowed === true,
    reason: typeof v?.reason === 'string' ? v.reason : null,
    callerRole: v?.caller_role === 'poster' || v?.caller_role === 'hunter' ? v.caller_role : null,
  };
}

function toMyNumber(v: any): MyCallNumber {
  return {
    hasPhone: v?.has_phone === true,
    last4: typeof v?.last4 === 'string' ? v.last4 : null,
    callsEnabled: v?.calls_enabled === true,
  };
}

export const callService = {
  /** Can I call this person about this job? Drives the Call button. */
  async getAvailability(bountyId: string, otherUserId: string): Promise<CallAvailability> {
    const { data, error } = await supabase.rpc('rpc_call_availability', {
      p_bounty_id: bountyId,
      p_other_user_id: otherUserId,
    });
    if (error) throw error;
    return toAvailability(data);
  },

  async getMyNumber(): Promise<MyCallNumber> {
    const { data, error } = await supabase.rpc('rpc_my_call_number');
    if (error) throw error;
    return toMyNumber(data);
  },

  async setCallsEnabled(enabled: boolean): Promise<MyCallNumber> {
    const { data, error } = await supabase.rpc('rpc_set_calls_enabled', { p_enabled: enabled });
    if (error) throw error;
    return toMyNumber(data);
  },

  /**
   * The other person's number, if the server allows a call right now (it
   * re-checks everything and logs the reveal). Never throws.
   */
  async revealNumber(input: { bountyId: string; otherUserId: string; entryPoint: CallEntryPoint }): Promise<RevealResult> {
    try {
      const { data, error } = await supabase.rpc('rpc_call_reveal_number', {
        p_bounty_id: input.bountyId,
        p_other_user_id: input.otherUserId,
        p_entry_point: input.entryPoint,
      });
      if (error) return { ok: false, reason: 'network' };
      const res: any = data;
      if (res?.ok === true && typeof res.phone === 'string' && res.phone) {
        // Ids and enums only: never a phone number.
        capture('call_number_revealed', {
          bounty_id: input.bountyId,
          caller_role: res.caller_role ?? null,
          call_entry_point: input.entryPoint,
        });
        return { ok: true, phone: res.phone };
      }
      const reason = typeof res?.reason === 'string' ? res.reason : 'unknown';
      capture('call_start_refused', { bounty_id: input.bountyId, call_refused_reason: reason, call_entry_point: input.entryPoint });
      return { ok: false, reason };
    } catch {
      return { ok: false, reason: 'network' };
    }
  },

  /** Opens the phone's dialer on the number. False when this device can't place calls. */
  async dial(number: string): Promise<boolean> {
    const url = `tel:${number.replace(/[^+\d]/g, '')}`;
    try {
      await Linking.openURL(url);
      return true;
    } catch {
      return false;
    }
  },
};
