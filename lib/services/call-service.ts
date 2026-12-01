/**
 * Bounty calls between a poster and the helper they hired.
 *
 * Every decision is the server's (20261201120000_poster_hunter_calls.sql and
 * the `calls` edge function): this file only asks, and opens the phone's own
 * dialer on the Bounty number. Neither person's number ever reaches the app;
 * the only phone number the app sees is Bounty's, and the user's own last 4.
 *
 * The edge function is called with a direct fetch rather than
 * supabase.functions.invoke(), which can hang on the session lock (see
 * accept-request-edge.ts).
 */
import { Linking } from 'react-native';
import { supabase, supabaseEnv } from 'lib/supabase';
import type { CallStatus } from 'lib/calls/call-copy';
import { getSupabaseAnonKey } from './stripe-internal';

const SESSION_TIMEOUT_MS = 5000;
const REQUEST_TIMEOUT_MS = 15000;

export type CallEntryPoint = 'thread_header' | 'job_page' | 'call_sheet' | 'call_back';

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

export interface CallSessionRow {
  id: string;
  bounty_id: string;
  caller_id: string | null;
  recipient_id: string | null;
  caller_role: 'poster' | 'hunter';
  status: CallStatus;
  ended_reason: string | null;
  ringing_at: string | null;
  answered_at: string | null;
  ended_at: string | null;
  duration_seconds: number | null;
  created_at: string;
}

/** The columns the app reads; never select('*'). */
export const CALL_SESSION_COLUMNS =
  'id, bounty_id, caller_id, recipient_id, caller_role, status, ended_reason, ringing_at, answered_at, ended_at, duration_seconds, created_at';

export type StartCallResult =
  | { ok: true; sessionId: string; dialNumber: string }
  | { ok: false; reason: string };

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

async function accessToken(refresh: boolean): Promise<string | undefined> {
  const read = refresh ? supabase.auth.refreshSession() : supabase.auth.getSession();
  const result: any = await Promise.race([
    read,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('session timeout')), SESSION_TIMEOUT_MS)),
  ]);
  return result?.data?.session?.access_token;
}

async function post(body: Record<string, unknown>, token: string | undefined): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(`${String(supabaseEnv.url).replace(/\/$/, '')}/functions/v1/calls`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: getSupabaseAnonKey(),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** POSTs to the `calls` function; any failure comes back as { ok: false, reason }. */
export async function invokeCalls(body: Record<string, unknown>): Promise<any> {
  try {
    let token = await accessToken(false).catch(() => undefined);
    let res = await post(body, token);
    if (res.status === 401) {
      token = await accessToken(true).catch(() => undefined);
      if (token) res = await post(body, token);
    }
    const text = await res.text();
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      /* fall through */
    }
    return { ok: false, reason: res.ok ? 'unknown' : 'server_error' };
  } catch {
    return { ok: false, reason: 'network' };
  }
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

  async removeMyNumber(): Promise<MyCallNumber> {
    const { data, error } = await supabase.rpc('rpc_remove_call_number');
    if (error) throw error;
    return toMyNumber(data);
  },

  async startCall(input: { bountyId: string; recipientId: string; entryPoint: CallEntryPoint }): Promise<StartCallResult> {
    const res = await invokeCalls({ action: 'start', ...input });
    if (res?.ok === true && typeof res.sessionId === 'string' && typeof res.dialNumber === 'string') {
      return { ok: true, sessionId: res.sessionId, dialNumber: res.dialNumber };
    }
    return { ok: false, reason: typeof res?.reason === 'string' ? res.reason : 'unknown' };
  },

  async cancelCall(sessionId: string): Promise<{ ok: boolean; reason?: string }> {
    const res = await invokeCalls({ action: 'cancel', sessionId });
    return { ok: res?.ok === true, reason: res?.reason };
  },

  async sendPhoneCode(phone: string): Promise<{ ok: boolean; reason?: string }> {
    const res = await invokeCalls({ action: 'phone_start', phone });
    return { ok: res?.ok === true, reason: res?.reason };
  },

  async confirmPhoneCode(phone: string, code: string): Promise<{ ok: boolean; reason?: string; number?: MyCallNumber }> {
    const res = await invokeCalls({ action: 'phone_check', phone, code });
    if (res?.ok === true) return { ok: true, number: toMyNumber(res.number) };
    return { ok: false, reason: res?.reason };
  },

  async getSession(sessionId: string): Promise<CallSessionRow | null> {
    const { data, error } = await supabase.from('call_sessions').select(CALL_SESSION_COLUMNS).eq('id', sessionId).maybeSingle();
    if (error) throw error;
    return (data as CallSessionRow | null) ?? null;
  },

  /** Calls between me and one other person on one job, oldest first (RLS: only my own). */
  async listForPair(bountyId: string, myId: string, otherId: string): Promise<CallSessionRow[]> {
    const { data, error } = await supabase
      .from('call_sessions')
      .select(CALL_SESSION_COLUMNS)
      .eq('bounty_id', bountyId)
      .or(`and(caller_id.eq.${myId},recipient_id.eq.${otherId}),and(caller_id.eq.${otherId},recipient_id.eq.${myId})`)
      .order('created_at', { ascending: true })
      .limit(50);
    if (error) throw error;
    return (data as CallSessionRow[] | null) ?? [];
  },

  /** Opens the phone's dialer on the Bounty number. False when this device can't place calls. */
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
