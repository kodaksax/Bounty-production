import { PLATFORM_FEE_DISPLAY, calculateHunterEarnings } from '../../../../lib/constants/fees';

/**
 * The line under step 3's "You only pay when you hire…" headline. It says
 * only what that headline doesn't: when the money moves on, the fee, and
 * what the hunter takes home.
 *
 * Before an amount is chosen it carries no figures: "You pay $0 when you
 * hire … the hunter takes home $0.00" read as a price of zero (golden-path
 * experience audit 2026-12-11). Pure, so the words can be tested without the
 * screen.
 */
export function describePayBody(amount: number): string {
  if (!(amount > 0)) {
    return `It's released only when you approve the work. Bounty's ${PLATFORM_FEE_DISPLAY} service fee comes out of it, and the hunter sees what they take home before they apply.`;
  }
  const takeHome = calculateHunterEarnings(amount).net.toFixed(2);
  return `Your $${amount} is released only when you approve the work. Bounty's ${PLATFORM_FEE_DISPLAY} service fee comes out of it, so the hunter takes home $${takeHome} — and they see that before they apply.`;
}
