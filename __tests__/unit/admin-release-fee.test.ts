// FIN-08: the fee shown on admin release rows.
import { releaseFee, releaseFeeLabel } from '../../lib/admin/releaseFee';

const AFTER = '2026-11-11T17:08:45Z';
const BEFORE = '2026-07-01T00:00:00Z';

describe('releaseFee', () => {
  test('8% of the bounty amount is right', () => {
    const f = releaseFee(9.2, 0.8, AFTER)!;
    expect(f).toEqual({ fee: 0.8, percent: 8, wrongRate: false });
    expect(releaseFeeLabel(f)).toBe('fee $0.80 · 8%');
  });

  test('the 11-13 Nov 5% releases are flagged', () => {
    const f = releaseFee(503.5, 26.5, '2026-11-13T11:38:44Z')!;
    expect(f.wrongRate).toBe(true);
    expect(releaseFeeLabel(f)).toBe('fee $26.50 · 5% (should be 8%)');
    // $9.50 bounty: 0.48 is 5.05%
    expect(releaseFeeLabel(releaseFee(9.02, 0.48, AFTER)!)).toBe('fee $0.48 · 5.1% (should be 8%)');
  });

  test('a cent of rounding is not a wrong rate', () => {
    // $9.99 bounty: 8% = 0.7992 -> 0.80; 0.79 is within a cent
    expect(releaseFee(9.2, 0.79, AFTER)!.wrongRate).toBe(false);
  });

  test('5% before the 8% switch is not flagged', () => {
    expect(releaseFee(9.5, 0.5, BEFORE)!.wrongRate).toBe(false);
  });

  test('no fee recorded, or nothing paid: no label', () => {
    expect(releaseFee(9.2, undefined, AFTER)).toBeNull();
    expect(releaseFee(0, 0, AFTER)).toBeNull();
  });
});
