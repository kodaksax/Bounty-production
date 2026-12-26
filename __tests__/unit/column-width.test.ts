import { columnWidth } from '../../lib/utils/column-width';

describe('columnWidth', () => {
  it('leaves phones and small windows alone', () => {
    expect(columnWidth(390, 'tabs')).toBeNull();
    expect(columnWidth(768, 'auth')).toBeNull();
  });

  it('caps the app and, narrower, the forms on a wide window', () => {
    expect(columnWidth(1440, 'tabs')).toBe(720);
    expect(columnWidth(1440, undefined)).toBe(720);
    expect(columnWidth(1440, 'auth')).toBe(480);
    expect(columnWidth(1440, 'onboarding')).toBe(480);
  });

  it('gives staff screens the whole window', () => {
    expect(columnWidth(1440, 'admin')).toBeNull();
  });
});
