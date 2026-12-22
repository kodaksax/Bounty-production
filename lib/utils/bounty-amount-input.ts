/**
 * Helpers for the bounty "Price" / amount text fields.
 *
 * The quick composer's price step (app/screens/CreateBounty/quick/StepPay.tsx)
 * and the edit modal both edit a dollar amount typed by the poster. The amount
 * is stored as a number, so the raw text has to be sanitised by hand: without
 * it a typed decimal point was dropped on the next render (12.50 became 1250
 * or 12 -> "12"), which blocked any bounty priced in cents.
 */

/** Most fractional digits a dollar amount can hold (cents). */
export const AMOUNT_MAX_DECIMALS = 2;

/**
 * Cleans raw text from an amount field.
 *
 * - keeps digits and a single decimal point;
 * - rejects letters, negative signs and any other character;
 * - ignores extra decimal points (only the first one counts);
 * - truncates the fractional part to two digits (cents);
 * - normalises a leading point (".50" -> "0.50").
 */
export function sanitizeAmountInput(raw: string): string {
  const cleaned = (raw ?? '').replace(/[^0-9.]/g, '');
  const firstDot = cleaned.indexOf('.');
  const intPart = (firstDot === -1 ? cleaned : cleaned.slice(0, firstDot)).replace(/\./g, '');
  if (firstDot === -1) return intPart;
  const fracPart = cleaned
    .slice(firstDot + 1)
    .replace(/\./g, '')
    .slice(0, AMOUNT_MAX_DECIMALS);
  return `${intPart === '' ? '0' : intPart}.${fracPart}`;
}

/**
 * Turns the field text into the numeric amount that is stored in the draft.
 * An empty field or a lone point reads as 0.
 */
export function parseAmountInput(text: string): number {
  if (!text || text === '.') return 0;
  const value = Number.parseFloat(text);
  return Number.isFinite(value) ? value : 0;
}

/**
 * Formats a stored amount for the input field: whole dollars stay whole
 * ("20"), cent amounts keep both digits ("12.50", "0.50") so a value saved as
 * 12.50 is shown back exactly as it was entered.
 */
export function formatAmountForInput(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '';
  const rounded = Math.round(amount * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}
