/**
 * Email code before posting or offering.
 *
 * Email sign-up marks the address confirmed without checking it (the auth Edge
 * Function creates users with email_confirm: true). Once the owner turns on
 * posting_policy_config.email_code_required_since, new email-and-password
 * accounts must type a code emailed to them before their first post or offer
 * (migration 20261231220000_email_code_before_post_or_apply.sql). The server
 * enforces it; this module asks the server, remembers the answer, and opens
 * the code sheet (components/email-code-sheet.tsx).
 *
 * The code is Supabase's email sign-in code, sent by the existing Send Email
 * hook. verifyOtp gives a session whose amr says "otp"; confirm_email_code()
 * checks that and stamps the profile.
 *
 * While the switch is off, email_code_status() answers "not required" and
 * nothing here shows.
 */
import { requestEmailSignInCode, verifyEmailSignInCode } from '../auth/email-code-sign-in';
import { supabase } from '../supabase';

type Listener = () => void;

interface GateState {
  /** The server says this account must confirm its email first. */
  required: boolean;
  /** The code sheet is open. */
  sheetOpen: boolean;
}

let state: GateState = { required: false, sheetOpen: false };
const listeners = new Set<Listener>();
let onConfirmedCallback: (() => void) | null = null;

function setState(next: Partial<GateState>) {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
}

export function getEmailCodeGateState(): GateState {
  return state;
}

export function subscribeEmailCodeGate(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** True when a post or offer was refused because the email is not confirmed yet. */
export function isEmailCodeRequiredError(error: unknown): boolean {
  const e = error as { message?: unknown; hint?: unknown } | string | null;
  const text = typeof e === 'string' ? e : `${String(e?.message ?? '')} ${String(e?.hint ?? '')}`;
  return /email_code_required/.test(text);
}

/**
 * Ask the server whether this account must confirm its email. Any failure
 * reads as "not required": the server still refuses the post or offer, and
 * isEmailCodeRequiredError() turns that refusal into the code sheet.
 */
export async function refreshEmailCodeRequired(): Promise<boolean> {
  try {
    const { data, error } = await supabase.rpc('email_code_status');
    if (error) throw error;
    const required = Boolean((data as { required?: unknown } | null)?.required);
    setState({ required });
    return required;
  } catch {
    setState({ required: false });
    return false;
  }
}

/** Forget the answer (sign-out). */
export function resetEmailCodeGate(): void {
  onConfirmedCallback = null;
  setState({ required: false, sheetOpen: false });
}

/**
 * Open the code sheet. `onConfirmed` runs once the email is confirmed, so the
 * post or offer that was waiting can carry on.
 */
export function openEmailCodeSheet(onConfirmed?: () => void): void {
  onConfirmedCallback = onConfirmed ?? null;
  setState({ sheetOpen: true, required: true });
}

export function closeEmailCodeSheet(): void {
  onConfirmedCallback = null;
  setState({ sheetOpen: false });
}

export function sendEmailConfirmationCode(email: string, isResend = false): Promise<void> {
  return requestEmailSignInCode(email, 'confirm_email', { isResend });
}

/**
 * Check the typed code, then record the confirmation. Throws when the code is
 * refused or the server can't record it.
 */
export async function confirmEmailWithCode(email: string, token: string): Promise<void> {
  await verifyEmailSignInCode(email, token, 'confirm_email');
  const { error } = await supabase.rpc('confirm_email_code');
  if (error) throw error;
  const next = onConfirmedCallback;
  onConfirmedCallback = null;
  setState({ required: false, sheetOpen: false });
  next?.();
}
