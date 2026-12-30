/**
 * lib/onboarding/acquisition-question.ts: the options, when each surface asks,
 * and the one-insert save.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import AsyncStorage from '@react-native-async-storage/async-storage';

// The repo-wide mock forgets every write; these tests are about remembering.
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

const mockInsert = jest.fn();
const mockMaybeSingle = jest.fn();
const mockFrom = jest.fn((_table: string) => ({
  insert: (row: unknown) => mockInsert(row),
  select: () => ({ eq: () => ({ maybeSingle: mockMaybeSingle }) }),
}));
jest.mock('../../lib/supabase', () => ({ supabase: { from: (table: string) => mockFrom(table) } }));

const mockSetOnce = jest.fn();
jest.mock('../../lib/posthog', () => ({
  setPersonPropertiesOnce: (...args: unknown[]) => mockSetOnce(...args),
}));

const mockWarning = jest.fn();
jest.mock('../../lib/utils/error-logger', () => ({
  logger: { warning: (...args: unknown[]) => mockWarning(...args), error: jest.fn(), info: jest.fn() },
}));

import {
  __resetAcquisitionQuestionForTests,
  ACQUISITION_OPTIONS,
  ACQUISITION_QUESTION_KEY_PREFIX,
  getSessionAcquisitionOptions,
  recordAcquisitionSurface,
  saveAcquisitionSelfReport,
  shouldAskAcquisition,
  shuffleAcquisitionOptions,
} from '../../lib/onboarding/acquisition-question';

const USER = 'user-1';
const KEY = `${ACQUISITION_QUESTION_KEY_PREFIX}${USER}`;

/** Forgets everything in memory, as a killed app does. Storage survives. */
const relaunch = () => __resetAcquisitionQuestionForTests();

beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear();
  relaunch();
  mockInsert.mockReset().mockResolvedValue({ error: null });
  mockMaybeSingle.mockReset().mockResolvedValue({ data: null, error: null });
});

describe('options', () => {
  it('maps each label to its stored value', () => {
    expect(Object.fromEntries(ACQUISITION_OPTIONS.map(o => [o.label, o.value]))).toEqual({
      'Google or web search': 'web_search',
      'App Store or Play Store': 'app_store',
      'ChatGPT or another AI': 'ai_assistant',
      Instagram: 'instagram',
      Facebook: 'facebook',
      TikTok: 'tiktok',
      Reddit: 'reddit',
      Nextdoor: 'nextdoor',
      'Flyer or poster': 'flyer',
      'Friend or family': 'friend',
      'Through another business': 'partner',
      Other: 'other',
      "Don't remember": 'dont_remember',
    });
  });

  it('stores exactly the values and surfaces the table allows', () => {
    const migration = (name: string) =>
      readFileSync(join(__dirname, '../../supabase/migrations', name), 'utf8');
    const created = migration('20261218120000_acquisition_self_reports.sql');
    const widened = migration('20261227150000_acquisition_dont_remember.sql');
    const allowed = (column: string) =>
      [
        ...(column === 'source' ? widened : created)
          .match(new RegExp(`check \\(${column} in \\(([^)]*)\\)`))![1]
          .matchAll(/'([^']+)'/g),
      ].map(match => match[1]);
    expect(ACQUISITION_OPTIONS.map(o => o.value).sort()).toEqual(allowed('source').sort());
    expect(allowed('surface')).toEqual(expect.arrayContaining(['onboarding', 'first_post']));
  });

  it('shuffles every option and keeps Other then the no-memory option last', () => {
    const order = shuffleAcquisitionOptions(() => 0);
    expect(order.map(o => o.value)).not.toEqual(ACQUISITION_OPTIONS.map(o => o.value));
    expect(order.map(o => o.value).sort()).toEqual(ACQUISITION_OPTIONS.map(o => o.value).sort());
    for (const random of [() => 0, () => 0.5, () => 0.999]) {
      const shuffled = shuffleAcquisitionOptions(random);
      expect(shuffled.slice(-2).map(o => o.value)).toEqual(['other', 'dont_remember']);
    }
  });

  it('keeps one order for the whole session', () => {
    expect(getSessionAcquisitionOptions()).toBe(getSessionAcquisitionOptions());
  });
});

describe('shouldAskAcquisition', () => {
  it('asks a new account in onboarding, without waiting on the network', async () => {
    expect(await shouldAskAcquisition(USER, 'onboarding')).toBe(true);
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it.each(['shown', 'answered', 'skipped'] as const)(
    'does not ask in onboarding again after a relaunch once %s',
    async state => {
      await recordAcquisitionSurface(USER, 'onboarding', state);
      relaunch();
      expect(await shouldAskAcquisition(USER, 'onboarding')).toBe(false);
    }
  );

  it('remembers per account', async () => {
    await recordAcquisitionSurface(USER, 'onboarding', 'skipped');
    expect(await shouldAskAcquisition('user-2', 'onboarding')).toBe(true);
  });

  it.each([
    ['skipped', true],
    ['shown', true],
    ['answered', false],
  ] as const)('second chance after onboarding was %s: %s', async (state, expected) => {
    await recordAcquisitionSurface(USER, 'onboarding', state);
    expect(await shouldAskAcquisition(USER, 'first_post')).toBe(expected);
  });

  it('asks after a post an account that never saw the onboarding question, once the server has no answer', async () => {
    expect(await shouldAskAcquisition(USER, 'first_post')).toBe(true);
    expect(mockFrom).toHaveBeenCalledWith('acquisition_self_reports');
  });

  it('does not ask after a post an account that never saw onboarding but already answered elsewhere', async () => {
    mockMaybeSingle.mockResolvedValueOnce({ data: { source: 'friend' }, error: null });
    expect(await shouldAskAcquisition(USER, 'first_post')).toBe(false);
  });

  it('does not ask after a post when this device saw an onboarding answer, without asking the server', async () => {
    await recordAcquisitionSurface(USER, 'onboarding', 'answered');
    expect(await shouldAskAcquisition(USER, 'first_post')).toBe(false);
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it.each(['shown', 'answered', 'skipped'] as const)(
    'never asks after a post twice, even without an onboarding record (%s)',
    async state => {
      await recordAcquisitionSurface(USER, 'first_post', state);
      relaunch();
      expect(await shouldAskAcquisition(USER, 'first_post')).toBe(false);
    }
  );

  it('does not ask after a post when the server check fails and there is no onboarding record', async () => {
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: { code: 'PGRST205' } });
    expect(await shouldAskAcquisition(USER, 'first_post')).toBe(false);
  });

  it.each(['shown', 'answered', 'skipped'] as const)(
    'never offers the second chance twice (%s)',
    async state => {
      await recordAcquisitionSurface(USER, 'onboarding', 'skipped');
      await recordAcquisitionSurface(USER, 'first_post', state);
      relaunch();
      expect(await shouldAskAcquisition(USER, 'first_post')).toBe(false);
    }
  );

  it('gives no second chance when an answer is already saved, or when that is unknown', async () => {
    await recordAcquisitionSurface(USER, 'onboarding', 'skipped');
    mockMaybeSingle.mockResolvedValueOnce({ data: { source: 'web_search' }, error: null });
    expect(await shouldAskAcquisition(USER, 'first_post')).toBe(false);
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: { code: 'PGRST205' } });
    expect(await shouldAskAcquisition(USER, 'first_post')).toBe(false);
    mockMaybeSingle.mockRejectedValueOnce(new Error('offline'));
    expect(await shouldAskAcquisition(USER, 'first_post')).toBe(false);
  });

  it('does not ask when storage is unreadable', async () => {
    await AsyncStorage.setItem(KEY, '{not json');
    expect(await shouldAskAcquisition(USER, 'onboarding')).toBe(false);
  });

  it('keeps the last state when an answer follows the show within a tick', async () => {
    await Promise.all([
      recordAcquisitionSurface(USER, 'onboarding', 'shown'),
      recordAcquisitionSurface(USER, 'onboarding', 'answered'),
    ]);
    expect(JSON.parse((await AsyncStorage.getItem(KEY))!)).toEqual({ onboarding: 'answered' });
  });
});

describe('saveAcquisitionSelfReport', () => {
  const save = () =>
    saveAcquisitionSelfReport({ userId: USER, source: 'reddit', surface: 'onboarding' });

  it('inserts one row and sets the person property once, under its own name', async () => {
    expect(await save()).toBe(true);
    expect(mockFrom.mock.calls).toEqual([['acquisition_self_reports']]);
    expect(mockInsert.mock.calls).toEqual([
      [{ user_id: USER, source: 'reddit', surface: 'onboarding' }],
    ]);
    expect(mockSetOnce.mock.calls).toEqual([[{ self_reported_source: 'reddit' }]]);
  });

  it('counts a duplicate key as saved and reports the first answer, not this one', async () => {
    mockInsert.mockResolvedValue({ error: { code: '23505' } });
    mockMaybeSingle.mockResolvedValue({ data: { source: 'friend' }, error: null });
    expect(await save()).toBe(true);
    expect(mockSetOnce.mock.calls).toEqual([[{ self_reported_source: 'friend' }]]);
    expect(mockWarning).not.toHaveBeenCalled();
  });

  it.each([
    ['the table is missing', () => mockInsert.mockResolvedValue({ error: { code: 'PGRST205' } })],
    ['the device is offline', () => mockInsert.mockRejectedValue(new Error('Network request failed'))],
  ])('logs, sets nothing and does not retry when %s', async (_name, arrange) => {
    arrange();
    expect(await save()).toBe(false);
    expect(mockInsert).toHaveBeenCalledTimes(1);
    expect(mockSetOnce).not.toHaveBeenCalled();
    expect(mockWarning).toHaveBeenCalledTimes(1);
  });
});
