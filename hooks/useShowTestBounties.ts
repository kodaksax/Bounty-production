// hooks/useShowTestBounties.ts
//
// Persisted "show test bounties anyway" preference. Meaningless — and never
// exposed in the UI — for anyone whose profile isn't internal (see
// AuthProfile.is_internal in lib/services/auth-profile-service.ts); the
// server side of this (search_bounties_nearby's p_include_test) re-checks
// the caller is internal regardless, so this toggle can never be used to see
// internal QA content from a non-internal account.
//
// A hard filter with no escape hatch would remove the team's own ability to
// smoke-test the feed end to end, which is worse than the leakage problem
// this whole feature exists to fix — see bounty_test_flag_and_internal_profiles.
//
// One value for the whole app, not one per component: the feed stays mounted
// behind Settings, so with per-component state flipping the switch changed
// nothing in the feed until the app was relaunched.
//
// Until the viewer picks, it is off against production and on anywhere else.
// Every bounty a team account posts is a test bounty, so on staging "off" made
// two team phones unable to see each other's posts, even on a manual refresh.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useSyncExternalStore } from 'react';
import { config } from '../lib/config';
import { projectRefFromUrl } from '../lib/config/env-guard';
import supabaseRefs from '../lib/config/supabase-refs.json';

const STORAGE_KEY = 'BE:showTestBounties';

/** Off unless the backend is a known non-production project. */
export function defaultShowTestBounties(supabaseUrl: string | null | undefined): boolean {
  const ref = projectRefFromUrl(supabaseUrl);
  const { production, ...others } = supabaseRefs.byAppEnv;
  return !!ref && ref !== production && Object.values(others).includes(ref);
}

let current = defaultShowTestBounties(config?.supabase?.url);
let loadStarted = false;
let picked = false;
const listeners = new Set<() => void>();

function publish(value: boolean) {
  if (value === current) return;
  current = value;
  listeners.forEach(listener => listener());
}

function loadSaved() {
  if (loadStarted) return;
  loadStarted = true;
  AsyncStorage.getItem(STORAGE_KEY)
    .then(saved => {
      // A choice made while this read was in flight wins.
      if (!picked && saved != null) publish(saved === 'true');
    })
    .catch(() => {
      // The default is already the safe state.
    });
}

function setShowTestBounties(value: boolean) {
  picked = true;
  publish(value);
  AsyncStorage.setItem(STORAGE_KEY, String(value)).catch(() => {
    // Best-effort persistence; the in-memory value above already applied.
  });
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getSnapshot = () => current;

export function useShowTestBounties() {
  const showTestBounties = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(loadSaved, []);
  return { showTestBounties, setShowTestBounties };
}
