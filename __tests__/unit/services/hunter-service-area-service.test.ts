/**
 * hunterServiceAreaService.getAll: a failed read can be told apart from "no
 * areas" (HUN-17).
 */
jest.mock('../../../lib/supabase', () => ({ isSupabaseConfigured: true, supabase: { from: jest.fn() } }));
jest.mock('../../../lib/utils/error-logger', () => ({ logger: { error: jest.fn(), warning: jest.fn(), info: jest.fn() } }));

import { hunterServiceAreaService } from '../../../lib/services/hunter-service-area-service';

const { supabase } = jest.requireMock('../../../lib/supabase') as { supabase: { from: jest.Mock } };

function answer(result: { data: unknown; error: unknown }) {
  supabase.from.mockReturnValue({
    select: () => ({ order: () => ({ order: jest.fn().mockResolvedValue(result) }) }),
  });
}

describe('hunterServiceAreaService.getAll', () => {
  it('maps rows', async () => {
    answer({
      data: [{ id: 'a1', label: 'Home', latitude: 1, longitude: 2, radius_miles: 5, is_primary: true, created_at: 't' }],
      error: null,
    });
    await expect(hunterServiceAreaService.getAll({ throwOnError: true })).resolves.toEqual([
      { id: 'a1', label: 'Home', latitude: 1, longitude: 2, radiusMiles: 5, isPrimary: true, createdAt: 't' },
    ]);
  });

  it('rethrows a supabase {error} when asked', async () => {
    const error = { message: 'Network request failed', code: '' };
    answer({ data: null, error });
    await expect(hunterServiceAreaService.getAll({ throwOnError: true })).rejects.toBe(error);
  });

  it('keeps resolving [] for callers that did not ask', async () => {
    answer({ data: null, error: { message: 'boom' } });
    await expect(hunterServiceAreaService.getAll()).resolves.toEqual([]);
  });
});
