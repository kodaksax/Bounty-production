import { useEffect, useState } from 'react';
import type { PortfolioItem } from '../lib/types';
import { portfolioService } from '../lib/services/portfolio-service';
import { migrateLegacyPortfolioItems } from '../lib/services/portfolio-legacy-migration';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: string | undefined | null): value is string => !!value && UUID.test(value);

interface UsePortfolioResult {
  items: PortfolioItem[];
  loading: boolean;
  error: string | null;
  addItem: (item: Omit<PortfolioItem, 'id' | 'createdAt'>) => Promise<boolean>;
  deleteItem: (itemId: string) => Promise<void>;
  refresh: () => Promise<void>;
}

/**
 * @param isOwnProfile Gates the one-time legacy-AsyncStorage-to-server
 * migration: it only makes sense to run for the signed-in user's own items,
 * never while a poster is viewing a hunter's profile (this hook is shared by
 * both call sites — see components/enhanced-profile-section.tsx).
 */
export function usePortfolio(userId: string, isOwnProfile = false): UsePortfolioResult {
  const [items, setItems] = useState<PortfolioItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchItems = async () => {
    // Until the profile resolves, callers pass a placeholder ('current-user').
    // portfolio_items.user_id is a uuid, so asking with it is a 400 every
    // time (#1136), and migrating under it would file items under nobody.
    // The effect runs again when the real id arrives.
    if (!isUuid(userId)) {
      setItems([]);
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      setError(null);
      if (isOwnProfile) {
        await migrateLegacyPortfolioItems(userId);
      }
      const data = await portfolioService.getItems(userId);
      setItems(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load portfolio');
    } finally {
      setLoading(false);
    }
  };

  const addItem = async (item: Omit<PortfolioItem, 'id' | 'createdAt'>): Promise<boolean> => {
    try {
      setError(null);
      const newItem = await portfolioService.addItem(item);

      // Optimistic update
      setItems(prev => [newItem, ...prev]);
      return true;
    } catch (err) {
      // This failure previously only surfaced as `error` state on this hook,
      // which callers weren't reading — a file could upload to storage fine
      // and then vanish from the UI with zero indication that the portfolio
      // record itself never saved. Return success/failure so callers can
      // show the user something went wrong.
      setError(err instanceof Error ? err.message : 'Failed to add item');
      await fetchItems(); // Revert
      return false;
    }
  };

  const deleteItem = async (itemId: string) => {
    const previousItems = [...items];

    try {
      setError(null);
      
      // Optimistic update
      setItems(prev => prev.filter(item => item.id !== itemId));

      const result = await portfolioService.deleteItem(itemId);

      if (!result.success) {
        // Rollback on failure
        setItems(previousItems);
        setError(result.error || 'Failed to delete item');
      }
    } catch (err) {
      // Rollback on error
      setItems(previousItems);
      setError(err instanceof Error ? err.message : 'Failed to delete item');
    }
  };

  const refresh = async () => {
    await fetchItems();
  };

  useEffect(() => {
    fetchItems();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, isOwnProfile]);

  return {
    items,
    loading,
    error,
    addItem,
    deleteItem,
    refresh,
  };
}
