/**
 * #1136: until the signed-in profile resolves, the profile screen hands
 * usePortfolio the placeholder 'current-user'. portfolio_items.user_id is a
 * uuid, so each read with it was a 400 (22 in production in one day). The
 * hook must wait for the real id, then read once with it.
 */
import { renderHook, waitFor } from '@testing-library/react-native';

jest.mock('../../../lib/services/portfolio-service', () => ({
  portfolioService: {
    getItems: jest.fn(),
    addItem: jest.fn(),
    deleteItem: jest.fn(),
  },
}));

jest.mock('../../../lib/services/portfolio-legacy-migration', () => ({
  migrateLegacyPortfolioItems: jest.fn().mockResolvedValue(undefined),
}));

import { usePortfolio } from '../../../hooks/usePortfolio';
import { migrateLegacyPortfolioItems } from '../../../lib/services/portfolio-legacy-migration';
import { portfolioService } from '../../../lib/services/portfolio-service';

const REAL_ID = '6f1c2b9e-4d3a-4f5b-9a8e-1c2d3e4f5a6b';
const getItems = portfolioService.getItems as jest.Mock;
const migrate = migrateLegacyPortfolioItems as jest.Mock;

describe('usePortfolio with a placeholder id (#1136)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getItems.mockResolvedValue([]);
  });

  it('neither reads nor migrates while the id is the placeholder', async () => {
    const { result } = renderHook(() => usePortfolio('current-user', true));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(getItems).not.toHaveBeenCalled();
    expect(migrate).not.toHaveBeenCalled();
    expect(result.current.items).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  it('reads once with the real id when it arrives', async () => {
    const item = { id: 'p1', userId: REAL_ID, type: 'image', url: 'https://x/p1.jpg' };
    getItems.mockResolvedValue([item]);

    const { result, rerender } = renderHook(({ id }: { id: string }) => usePortfolio(id, true), {
      initialProps: { id: 'current-user' },
    });
    await waitFor(() => expect(result.current.loading).toBe(false));

    rerender({ id: REAL_ID });

    await waitFor(() => expect(result.current.items).toEqual([item]));
    expect(getItems).toHaveBeenCalledTimes(1);
    expect(getItems).toHaveBeenCalledWith(REAL_ID);
    expect(migrate).toHaveBeenCalledWith(REAL_ID);
  });
});
