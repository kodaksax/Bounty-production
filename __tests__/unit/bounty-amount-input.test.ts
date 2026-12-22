import {
  formatAmountForInput,
  parseAmountInput,
  sanitizeAmountInput,
} from '../../lib/utils/bounty-amount-input';

describe('bounty amount input helpers', () => {
  describe('sanitizeAmountInput', () => {
    it.each([
      ['12.50', '12.50'],
      ['0.50', '0.50'],
      ['20', '20'],
      ['12.', '12.'],
      ['12.5', '12.5'],
      ['.50', '0.50'],
    ])('keeps valid input %p as %p', (input, expected) => {
      expect(sanitizeAmountInput(input)).toBe(expected);
    });

    it('limits the fraction to two decimal places', () => {
      expect(sanitizeAmountInput('12.3456')).toBe('12.34');
    });

    it('rejects letters, negatives and other symbols', () => {
      expect(sanitizeAmountInput('12a')).toBe('12');
      expect(sanitizeAmountInput('abc')).toBe('');
      expect(sanitizeAmountInput('-5')).toBe('5');
      expect(sanitizeAmountInput('-12.50')).toBe('12.50');
      expect(sanitizeAmountInput('$12.50')).toBe('12.50');
    });

    it('ignores a second decimal point', () => {
      expect(sanitizeAmountInput('1.2.3')).toBe('1.23');
      expect(sanitizeAmountInput('12.5.')).toBe('12.5');
    });
  });

  describe('parseAmountInput', () => {
    it('parses whole and cent amounts', () => {
      expect(parseAmountInput('20')).toBe(20);
      expect(parseAmountInput('12.50')).toBe(12.5);
      expect(parseAmountInput('0.50')).toBe(0.5);
      expect(parseAmountInput('12.')).toBe(12);
    });

    it('reads empty input and lone point as zero', () => {
      expect(parseAmountInput('')).toBe(0);
      expect(parseAmountInput('.')).toBe(0);
    });
  });

  describe('formatAmountForInput', () => {
    it('shows whole dollars without decimals and cents with two digits', () => {
      expect(formatAmountForInput(20)).toBe('20');
      expect(formatAmountForInput(12.5)).toBe('12.50');
      expect(formatAmountForInput(0.5)).toBe('0.50');
      expect(formatAmountForInput(0)).toBe('');
    });
  });

  it('round-trips a cent amount through the field', () => {
    const typed = sanitizeAmountInput('12.50');
    const saved = parseAmountInput(typed);
    expect(formatAmountForInput(saved)).toBe('12.50');
  });
});
