/**
 * Every payment_failed says which money flow failed (funnel report fixes,
 * 2026-12-03). The report could not tell ~15 emitters apart.
 *
 * Two guards, and this test pins the second:
 *   1. Types: failureEventProps() needs `flow`, and analyticsService.trackEvent
 *      ('payment_failed', …) needs properties with `flow`. `npx tsc` (CI's
 *      "Type check the app") fails on any call site without it.
 *   2. This test: it finds every payment_failed emit in the app source by AST
 *      and pins where each one's `flow` comes from. A new emitter, a removed
 *      one, or one whose flow changes fails here until EXPECTED is updated —
 *      so a reviewer sees the flow every new emitter reports.
 *
 * A flow is either a literal ('dispute') or, for the shared payment layers
 * that serve several flows, `param` — taken from the caller, whose own call
 * site is pinned in CALLER_FLOWS below.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import { PAYMENT_FLOWS } from '../../lib/utils/stripe-error';

const ROOT = path.join(__dirname, '../..');
const SOURCE_DIRS = ['app', 'lib', 'hooks', 'components', 'providers'];

function sourceFiles(dir: string): string[] {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(rel));
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)) out.push(rel);
  }
  return out;
}

const parse = (rel: string) =>
  ts.createSourceFile(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8'), ts.ScriptTarget.Latest, true);

/** The `flow` an options object literal names: a literal, or 'param' when it is passed through. */
function flowFromOptions(node: ts.Expression | undefined): string | null {
  if (!node || !ts.isObjectLiteralExpression(node)) return null;
  for (const prop of node.properties) {
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'flow') return 'param';
    if (ts.isPropertyAssignment(prop) && prop.name.getText() === 'flow') {
      return ts.isStringLiteral(prop.initializer) ? prop.initializer.text : 'param';
    }
  }
  return null;
}

/** Where a payment_failed properties object gets its `flow`. */
function flowOfProperties(node: ts.Expression | undefined): string {
  if (!node || !ts.isObjectLiteralExpression(node)) return 'MISSING (not an object literal)';
  const own = flowFromOptions(node);
  if (own) return own;
  for (const prop of node.properties) {
    if (!ts.isSpreadAssignment(prop)) continue;
    const e = prop.expression;
    if (ts.isCallExpression(e) && e.expression.getText() === 'failureEventProps') {
      return flowFromOptions(e.arguments[1]) ?? 'MISSING (failureEventProps without flow)';
    }
    // `...failure`: a FailureEventProps built earlier (always has flow) —
    // reported as `param`, since it comes from a parameter of the function.
    if (ts.isIdentifier(e) && /failure/i.test(e.text)) return 'param';
  }
  return 'MISSING';
}

/** `(x)`, `x as T`, `x!`, `x satisfies T` → x. */
function unwrap(node: ts.Expression): ts.Expression {
  let n = node;
  while (
    ts.isParenthesizedExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isSatisfiesExpression(n)
  ) {
    n = n.expression;
  }
  return n;
}

interface Emit {
  file: string;
  flow: string;
}

function paymentFailedEmits(): Emit[] {
  const emits: Emit[] = [];
  for (const rel of SOURCE_DIRS.flatMap(sourceFiles)) {
    if (!fs.readFileSync(path.join(ROOT, rel), 'utf8').includes('payment_failed')) continue;
    const file = rel.split(path.sep).join('/');
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.arguments.length > 0) {
        const first = node.arguments[0];
        if (ts.isStringLiteral(first) && first.text === 'payment_failed') {
          emits.push({ file, flow: flowOfProperties(node.arguments[1]) });
        } else if (
          // e.g. `trackEvent(ok ? 'escrow_refunded' : 'payment_failed', …)` hides
          // the emit from both the type check and this scan. Not allowed.
          /track|capture/i.test(node.expression.getText()) &&
          ts.isConditionalExpression(unwrap(first)) &&
          /['"]payment_failed['"]/.test(first.getText())
        ) {
          emits.push({ file, flow: 'MISSING (event name chosen at runtime)' });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(rel));
  }
  return emits.sort((a, b) => (a.file + a.flow).localeCompare(b.file + b.flow));
}

// Every payment_failed emit, one row per emit. Update deliberately.
const EXPECTED: Emit[] = [
  { file: 'app/bounty/[id]/cancellation-response.tsx', flow: 'cancel_refund' },
  { file: 'app/bounty/[id]/cancellation-response.tsx', flow: 'cancel_refund' },
  { file: 'app/postings/[bountyId]/payout.tsx', flow: 'payout' },
  { file: 'app/screens/CreateBounty/useBountyPublish.ts', flow: 'bounty_publish' },
  { file: 'app/screens/CreateBounty/useBountyPublish.ts', flow: 'bounty_publish' },
  { file: 'hooks/useBountyForm.ts', flow: 'bounty_publish' },
  { file: 'hooks/useBountyForm.ts', flow: 'bounty_publish' },
  // apple-pay-service: request.flow ?? 'apple_pay'
  { file: 'lib/services/apple-pay-service.ts', flow: 'param' },
  { file: 'lib/services/apple-pay-service.ts', flow: 'param' },
  { file: 'lib/services/bounty-cancel-refund.ts', flow: 'cancel_refund' },
  { file: 'lib/services/completion-approval.ts', flow: 'escrow_release' },
  { file: 'lib/services/completion-approval.ts', flow: 'escrow_release' },
  { file: 'lib/services/dispute-service.ts', flow: 'dispute' },
  { file: 'lib/services/dispute-service.ts', flow: 'dispute' },
  // payment-method-block (#1069): a stopped retry of a card declined as
  // fraudulent. Its flow is the stopped attempt's, passed by stripe-context
  // (processPaymentSecure) and stripe-service (confirmPaymentSecure).
  { file: 'lib/services/payment-method-block.ts', flow: 'param' },
  // stripe-service: createPaymentIntent / confirmPayment / payWithPaymentSheet
  // take `flow` from their caller.
  { file: 'lib/services/stripe-service.ts', flow: 'param' },
  { file: 'lib/services/stripe-service.ts', flow: 'param' },
  { file: 'lib/services/stripe-service.ts', flow: 'param' },
  // wallet-balance-split (#1064): return unspent wallet money to the card.
  { file: 'lib/services/wallet-balance-split.ts', flow: 'wallet_refund_to_card' },
  { file: 'lib/services/wallet-balance-split.ts', flow: 'wallet_refund_to_card' },
];

/**
 * The callers that hand a flow to the shared layers (the `param` rows above):
 * `flow: '<x>'` in their call, or `useWalletDeposit({ flow: '<x>' })`.
 */
const CALLER_FLOWS: Array<{ file: string; needle: string }> = [
  { file: 'components/add-money-screen.tsx', needle: "useWalletDeposit({ flow: 'wallet_deposit' })" },
  { file: 'components/onboarding/PosterFundingScreen.tsx', needle: "useWalletDeposit({ flow: 'wallet_deposit' })" },
  { file: 'components/accept-funding-gate.tsx', needle: "useWalletDeposit({ flow: 'accept_funding' })" },
  { file: 'app/screens/CreateBounty/useBountyPublish.ts', needle: "flow: 'bounty_publish'" },
  { file: 'hooks/useBountyForm.ts', needle: "flow: 'bounty_publish'" },
  { file: 'lib/stripe-context.tsx', needle: "flow: 'wallet_deposit'" },
];

describe('payment_failed always carries flow', () => {
  const emits = paymentFailedEmits();

  it('finds the emitters (the scan itself works)', () => {
    expect(emits.length).toBeGreaterThanOrEqual(15);
  });

  it('every emit has a flow', () => {
    expect(emits.filter(e => e.flow.startsWith('MISSING'))).toEqual([]);
  });

  it('every literal flow is a PaymentFlow', () => {
    const allowed = new Set<string>([...PAYMENT_FLOWS, 'param']);
    expect(emits.filter(e => !allowed.has(e.flow))).toEqual([]);
  });

  it('pins every emitter and its flow', () => {
    expect(emits).toEqual(EXPECTED);
  });

  it('every caller of the shared layers names its flow', () => {
    for (const { file, needle } of CALLER_FLOWS) {
      expect({ file, has: fs.readFileSync(path.join(ROOT, file), 'utf8').includes(needle) }).toEqual({
        file,
        has: true,
      });
    }
  });

  it('every useWalletDeposit() call names its flow', () => {
    const bare = SOURCE_DIRS.flatMap(sourceFiles).filter(rel =>
      /useWalletDeposit\(\s*\)/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8'))
    );
    expect(bare).toEqual([]);
  });

  it('every failureEventProps() call passes options with a flow', () => {
    const missing: string[] = [];
    for (const rel of SOURCE_DIRS.flatMap(sourceFiles)) {
      if (!fs.readFileSync(path.join(ROOT, rel), 'utf8').includes('failureEventProps(')) continue;
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && node.expression.getText() === 'failureEventProps') {
          if (!flowFromOptions(node.arguments[1])) {
            const { line } = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart());
            missing.push(`${rel}:${line + 1}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(parse(rel));
    }
    // lib/utils/stripe-error.ts's own failureFromLastPaymentError passes `{ flow, … }`.
    expect(missing).toEqual([]);
  });
});
