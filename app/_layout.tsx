// First, so the duplicate-navigation guard is on the shared router before any
// screen can navigate (lib/navigation/navigation-guard.ts).
import '../lib/navigation/install-navigation-guard';
import { AppToastHost } from '../components/ui/app-toast';
import { AppVersionGate } from '../components/app-version/app-version-gate';
import { LaunchRouteReporter } from '../components/launch/launch-route-reporter';
import { LaunchScreen } from '../components/launch/launch-screen';
import { LinearGradient } from 'expo-linear-gradient';
import {
  Inter_400Regular,
  Inter_500Medium,
  Inter_600SemiBold,
  Inter_700Bold,
  Inter_800ExtraBold,
} from '@expo-google-fonts/inter';
import { useFonts } from 'expo-font';
import * as Linking from 'expo-linking';
import { Stack, useGlobalSearchParams, useRouter, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { PostHogProvider } from 'posthog-react-native';
import React, { useEffect, useMemo } from 'react';
import { Animated, Platform, StyleSheet, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import '../global.css';
import { useAuthContext } from '../hooks/use-auth-context';
import { useSessionMonitor } from '../hooks/useSessionMonitor';
import { AdminProvider } from '../lib/admin-context';
import { BountyFormatProvider } from '../lib/bounty-format-context';
import { COLORS } from '../lib/constants/accessibility';
import { BackgroundColorProvider, useBackgroundColor } from '../lib/context/BackgroundColorContext';
import { DEFAULT_OVERLAY_KEY, TopInsetOverlayProvider, useTopInsetOverlayState } from '../lib/context/TopInsetOverlayContext';
import { NotificationProvider } from '../lib/context/notification-context';
import { ProfileImageViewerProvider } from '../lib/context/ProfileImageViewerContext';
import { ErrorBoundary } from '../lib/error-boundary';
import { markLaunchReady, useLaunchScreenVisible } from '../lib/launch/launch-state';
import { analyticsService } from '../lib/services/analytics-service';
import { markAppInteractive, wrapWithAppMetrics } from '../lib/services/app-metrics';
import { startMemoryPressureWatcher } from '../lib/services/memory-pressure';
import { StripeProvider } from '../lib/stripe-context';
import { AppThemeProvider, useAppThemeContext } from '../lib/themes/AppThemeContext';
import { applyGlobalFont } from '../lib/themes/applyGlobalFont';
import { WalletProvider } from '../lib/wallet-context';
import { AppRuntimeProvider } from '../providers/app-runtime-provider';
import AuthProvider from '../providers/auth-provider';
import { NetworkProvider } from '../providers/network-provider';
import { RuntimeReporters } from '../providers/runtime-reporters';
import { WebSocketProvider } from '../providers/websocket-provider';
import { routeTransitionLayout } from '../components/ui/route-transition';
import { hideNativeSplashSafely } from './auth/splash';
import {
  isInitialNavigationDone,
  onInitialNavigationDone,
} from './initial-navigation/initialNavigation';

// Sentry initialization is deferred to RootLayout useEffect to avoid early native module access
import { getSentry as getSentryFromInit, initializeSentry } from '../lib/services/sentry-init';
// Initialize our global JS error handlers that log to device console (captured by Xcode/TestFlight)
import { normalizeScreenName } from '../lib/analytics/screen-name';
import {
  markPendingNavigationSource,
  trackScreenView,
  trackShellRouteView,
} from '../lib/analytics/screen-tracking';
import { initGlobalErrorHandlers } from '../lib/error-handling';
import posthog from '../lib/posthog';
import { safeCleanup } from '../lib/utils/lifecycle';

import { registerDeviceSession } from '../lib/services/auth-service';
import { captureInstallHandoff } from '../services/marketingAttribution';

// Route every <Text>/<TextInput> through the Inter app typeface.
applyGlobalFont();

// HeyCatch analytics is intentionally NOT initialized here.
//
// It was added at module scope of this file in 9b1b9276 and shipped in 2.0.5
// (iOS build 85), which froze on the splash screen. Anything that throws while
// this module is evaluated kills the root route before React mounts, so the
// native splash is never hidden and neither a Sentry event nor a crash report
// is produced -- exactly the failure that was observed.
//
// Two specific hazards, both unresolved upstream:
//   1. analytics.init() is not guarded by the SDK (its internal `new PostHog()`
//      is not wrapped in try/catch), and a static import cannot be guarded from
//      here at all -- the nested dependency tree evaluates on import.
//   2. @heycatch/sdk bundles its own posthog-react-native (4.63.2) alongside
//      this app's (4.46.21), so two PostHog clients initialize at startup and
//      share storage. Confirmed present in the shipped main.jsbundle.
//
// Re-introduce only behind a lazy import() inside an effect, wrapped in
// try/catch, and after deduping posthog-react-native.

// One-time, process-wide startup work (error handlers, Sentry, app_opened).
// See runStartup in RootLayout.
let processStartupInitDone = false;

// Lazily require Sentry to avoid importing native module at module-evaluation time
let Sentry: any = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
  Sentry = require('@sentry/react-native');
} catch {
  // Sentry not available in this runtime (e.g., Expo Go) — we'll fall back to no-op
  Sentry = null;
}

// NOTE: Sentry initialization moved into RootLayout startup effect
// to avoid any chance of native-module access at module-evaluation time.

// Load test utilities in development
if (__DEV__) {
  require('../lib/utils/test-profile-utils');
}

if (__DEV__) {
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].includes('SafeAreaView has been deprecated')) {
      console.trace('SafeAreaView warning stack');
    }
    // PowerShell needs tuple typing to satisfy TS since args is unknown[]
    originalWarn(...(args as [unknown, ...unknown[]]));
  };
}

// Removed `metadata` export: this was a Next.js/web-only export and is a no-op on native.
// Leaving it in can be misleading; remove to avoid confusion.

// Simple luminance check to pick light/dark content for the status bar
const getBarStyleForHex = (hex: string): 'light' | 'dark' => {
  // strip #
  const h = hex.replace('#', '');
  const r = parseInt(h.substring(0, 2), 16) / 255;
  const g = parseInt(h.substring(2, 4), 16) / 255;
  const b = parseInt(h.substring(4, 6), 16) / 255;
  // relative luminance
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.5 ? 'dark' : 'light';
};

// Keeps BackgroundColorContext (used for status-bar tinting) in sync with the
// active theme so the status-bar color flips instantly when the user toggles.
const ThemeSyncer = () => {
  const { theme } = useAppThemeContext();
  const { setColor } = useBackgroundColor();
  React.useEffect(() => {
    setColor(theme.background);
  }, [theme.background, setColor]);
  return null;
};

const RootFrame = ({
  children,
  bgColor = COLORS.EMERALD_500,
}: {
  children: React.ReactNode;
  bgColor?: string;
}) => {
  const insets = useSafeAreaInsets();
  // A screen can hand up the gradient it draws directly below the strip (see
  // TopInsetOverlayContext); the strip then shows that gradient's true top
  // slice instead of a flat color, and the status-bar icons take their
  // contrast from it.
  //
  // Several overlays can be up at once (the grid feed's and the Post tab's,
  // each sliding with its page in the tab shell's pager); the bar style comes
  // from whichever belongs to the tab mostly on screen.
  const { overlays, focusKey } = useTopInsetOverlayState();
  const overlayEntries = Object.entries(overlays);
  const focusOverlay =
    (focusKey !== null ? overlays[focusKey] : undefined) ?? overlays[DEFAULT_OVERLAY_KEY];
  // The launch screen (green, or graphite in dark mode) covers everything
  // until the first real screen is up; its status-bar icons are light.
  const launchScreenVisible = useLaunchScreenVisible();
  const barStyle = launchScreenVisible
    ? 'light'
    : getBarStyleForHex(focusOverlay?.barColor ?? bgColor);

  const topInsetStyle = useMemo(
    () => ({ height: insets.top, backgroundColor: bgColor, overflow: 'hidden' as const }),
    [insets.top, bgColor]
  );
  const bottomInsetStyle = useMemo(
    () => ({ height: insets.bottom || 0, backgroundColor: bgColor }),
    [insets.bottom, bgColor]
  );

  return (
    <View style={[styles.container, { backgroundColor: bgColor }]}>
      {/* top safe area behind status icons (time, battery, network) */}
      <View style={topInsetStyle}>
        {overlayEntries.map(([key, overlay]) => (
          // Two layers: translateX may be natively driven (the tab pager's
          // scroll) while translateY is JS-driven (the list's scroll), and
          // one Animated.View can't mix the two.
          <Animated.View
            key={key}
            pointerEvents="none"
            style={[
              StyleSheet.absoluteFill,
              overlay.translateX ? { transform: [{ translateX: overlay.translateX }] } : null,
            ]}
          >
            <Animated.View
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                height: Math.max(overlay.height, insets.top),
                transform: [
                  {
                    translateY: overlay.scrollY
                      ? Animated.multiply(overlay.scrollY, -1)
                      : 0,
                  },
                ],
              }}
            >
              <LinearGradient
                colors={overlay.colors}
                start={overlay.start ?? { x: 0, y: 0 }}
                end={overlay.end ?? { x: 1, y: 1 }}
                style={StyleSheet.absoluteFill}
              />
            </Animated.View>
          </Animated.View>
        ))}
      </View>

      {/* app content */}
      <View style={styles.content}>{children}</View>

      {/* bottom safe area behind home indicator */}
      <View style={bottomInsetStyle} />

      {/* status bar icons only. Android is edge-to-edge (enforced since SDK 54),
          so the bar is always translucent and the top-inset view above is what
          shows through it; a StatusBar backgroundColor would be a no-op. */}
      <StatusBar style={barStyle} />
    </View>
  );
};

// The root navigator is a native stack. Opening a section (a bounty, a
// profile, the wallet, …) slides it over the screen below, which stays
// mounted: its scroll position and state survive the round trip, iOS gets the
// edge swipe back, and leaving animates as well as arriving. It used to be a
// <Slot />, which swapped screens in a single frame and remounted the one you
// returned to; the screens that depended on that remount to refetch now do it
// on refocus instead (useRefreshOnReturn in hooks/useRouteFocus.ts).
//
// The auth gate, onboarding and the tab shell are handed over to by
// router.replace from the gate, so they crossfade instead of sliding in as if
// pushed. `tabs` is also *pushed* to open something inside it from elsewhere
// (a chat from a bounty's hunter hub), and that is a normal slide — so the
// choice follows the nested screen being opened.
//
// The web stack doesn't animate, so on web each route gets its entrance from
// components/ui/route-transition.tsx instead.
const rootScreenLayout = Platform.OS === 'web' ? routeTransitionLayout : undefined;
const handOverOptions = { animation: 'fade' } as const;
const tabsScreenOptions = ({ route }: { route: { params?: object } }) => {
  const screen = (route.params as { screen?: string } | undefined)?.screen;
  return {
    animation: !screen || screen === 'bounty-app' ? ('fade' as const) : ('slide_from_right' as const),
  };
};

// Defined outside RootLayout so the component reference is stable across
// RootLayout re-renders (e.g. when `phase` or `fontsLoaded` change).
// If defined inline, React would see a new component type on every render and
// unmount/remount the entire provider tree, causing cascading state updates
// that trigger a "Maximum update depth exceeded" error.
const LayoutContent = () => {
  const { color } = useBackgroundColor();
  const { theme } = useAppThemeContext();
  const rootScreenOptions = useMemo(
    () => ({
      headerShown: false,
      animation: 'slide_from_right' as const,
      contentStyle: { backgroundColor: theme.background },
    }),
    [theme.background]
  );

  return (
    <RootFrame bgColor={color}>
      <ErrorBoundary
        onError={(error, errorInfo) => {
          // Uncover the error screen instead of holding the launch screen.
          markLaunchReady('error');
          // Add custom breadcrumb for additional context (do not capture exception again)
          try {
            if (Sentry && typeof Sentry.addBreadcrumb === 'function') {
              Sentry.addBreadcrumb({
                category: 'root_layout',
                message: 'Error caught in root layout',
                level: 'error',
                data: {
                  componentStack: errorInfo.componentStack,
                },
              });
            }
          } catch {
            // ignore
          }
        }}
      >
        <AppRuntimeProvider>
          <NetworkProvider>
            <AuthProvider>
              <DeepLinkAnalyticsGate />
              <BranchDeepLinkGate />
              <ScreenTracker />
              <LaunchRouteReporter />
              <SessionMonitorGate />
              <AdminProvider>
                <StripeProvider>
                  <WalletProvider>
                    <NotificationProvider>
                      <WebSocketProvider>
                        <RuntimeReporters />
                          <ThemeSyncer />
                          <ProfileImageViewerProvider>
                            <View style={styles.inner}>
                              <Stack screenOptions={rootScreenOptions} screenLayout={rootScreenLayout}>
                                <Stack.Screen name="index" options={handOverOptions} />
                                <Stack.Screen name="tabs" options={tabsScreenOptions} />
                                <Stack.Screen name="onboarding" options={handOverOptions} />
                              </Stack>
                              <AppToastHost />
                            </View>
                          </ProfileImageViewerProvider>
                      </WebSocketProvider>
                    </NotificationProvider>
                  </WalletProvider>
                </StripeProvider>
              </AdminProvider>
            </AuthProvider>
          </NetworkProvider>
        </AppRuntimeProvider>
      </ErrorBoundary>
    </RootFrame>
  );
};

function RootLayout({ children }: { children: React.ReactNode }) {
  // Marks the Expo App Metrics TTI once startup + fonts + initial navigation
  // are done, without setting state: a re-render here re-renders the whole
  // app tree, right as the launch screen fades. What the user sees during
  // launch is owned by <LaunchScreen /> below.

  // Load fonts used by the app (Inter app typeface, SpaceMono + a couple
  // common icon families). Adding icon fonts ensures icons render
  // consistently on first mount.
  const [fontsLoaded, fontError] = useFonts({
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
    Inter_700Bold,
    Inter_800ExtraBold,
    SpaceMono: require('../assets/fonts/SpaceMono-Regular.ttf'),
    MaterialIcons: require('@expo/vector-icons/build/vendor/react-native-vector-icons/Fonts/MaterialIcons.ttf'),
    Ionicons: require('@expo/vector-icons/build/vendor/react-native-vector-icons/Fonts/Ionicons.ttf'),
  });

  // Single startup gate: perform one-time startup tasks and mark the app
  // interactive once both startup tasks and font loading complete. A safety
  // timeout does so after 8s to avoid indefinite stalls, and also drops the
  // native splash in case the launch screen never got to hand it off.
  useEffect(() => {
    let cancelled = false;
    const SAFETY_MS = 8000;
    const NAV_MAX_WAIT_MS = 3000;
    const safetyTimer = setTimeout(() => {
      if (!cancelled) {
        try {
          hideNativeSplashSafely();
        } catch {}
        markAppInteractive();
      }
    }, SAFETY_MS);

    const startedRef = { started: false } as { started: boolean };
    const startupDone = { value: false } as { value: boolean };

    const runStartup = async () => {
      if (startedRef.started) return;
      startedRef.started = true;

      // startedRef only guards this effect run, and the effect runs again
      // when fontsLoaded flips — so without this, everything in the block
      // ran twice per cold start (app_opened fired exactly 2x per session).
      if (!processStartupInitDone) {
        processStartupInitDone = true;
        try {
          initGlobalErrorHandlers();
        } catch (e) {
          // eslint-disable-next-line no-console
          console.error('[ErrorHandling] failed to init global handlers', e);
        }

        try {
          initializeSentry();
          getSentryFromInit();
        } catch (e) {
          // eslint-disable-next-line no-console
          console.error('[Sentry] startup init failed:', e);
        }

        try {
          // Removed Page View emission to consolidate duplicate events
          // Initialize the unified analytics surface (PostHog is the single
          // source of truth) and emit the funnel "install/visit" event so we can
          // measure acquisition → activation drop-off.
          try {
            await analyticsService.initialize();
          } catch {
            /* ignore */
          }
          try {
            await analyticsService.trackEvent('app_opened', { phase: 'startup' });
          } catch {
            /* ignore */
          }
          // Once per install: pins the click that installed the app (Play
          // referrer / iOS clipboard handoff) before any account exists.
          // Never awaited and never throws, so it cannot hold the splash.
          void captureInstallHandoff();
        } catch (e) {
          // eslint-disable-next-line no-console
          console.error('[Analytics] startup init failed', e);
        }
      }

      // Wait for initial navigation (short bounded wait) then mark startup done
      try {
        if (!isInitialNavigationDone()) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, NAV_MAX_WAIT_MS);
            const unsub = onInitialNavigationDone(() => {
              clearTimeout(timer);
              resolve();
              if (typeof unsub === 'function') unsub();
            });
          });
        }
      } catch {
        // ignore
      }

      startupDone.value = true;

      // If fonts already loaded, finalize transition now
      if (fontsLoaded && !cancelled) {
        markAppInteractive();
      }
    };

    runStartup();

    // If startup already finished earlier and fonts just became available,
    // finalize transition here when both conditions are true.
    if (startupDone.value && fontsLoaded && !cancelled) {
      markAppInteractive();
    }

    return () => {
      cancelled = true;
      clearTimeout(safetyTimer);
    };
  }, [fontsLoaded]);

  // Release decoded-bitmap memory once the app has been backgrounded for a
  // while. Android never forwards onTrimMemory to JS, so this AppState hook is
  // the only signal available; see lib/services/memory-pressure.ts for why
  // this matters for Google Play's bitmap-memory thresholds. Kept in its own
  // effect (not the startup gate above) so it is installed exactly once and
  // is never delayed by font loading.
  useEffect(() => startMemoryPressureWatcher(), []);

  return (
    <View style={styles.launchRoot}>
      <PostHogProvider
        client={posthog() ?? undefined}
        autocapture={{
          // expo-router doesn't expose a NavigationContainer ref, so the SDK's
          // built-in screen autocapture can't track it reliably (see the SDK's
          // own PostHogAutocaptureOptions.captureScreens doc). Screens here are
          // already captured manually via analyticsService.trackScreenView /
          // posthogScreen, so leave this off rather than have it silently no-op.
          captureScreens: false,
          // Off by default: the app already emits a well-defined event
          // taxonomy (bounty_created, payment_failed, payout_success, etc.)
          // via analyticsService. Generic tap autocapture would add volume
          // without adding signal on top of that.
          captureTouches: false,
        }}
      >
        <SafeAreaProvider>
          <GestureHandlerRootView style={styles.gestureRoot}>
            <AppThemeProvider>
              <BountyFormatProvider>
                <BackgroundColorProvider>
                  <TopInsetOverlayProvider>
                    {/* Above the router, auth and every deep-link handler: an
                        unsupported binary mounts none of them. */}
                    <AppVersionGate>
                      <LayoutContent />
                    </AppVersionGate>
                  </TopInsetOverlayProvider>
                </BackgroundColorProvider>
              </BountyFormatProvider>
            </AppThemeProvider>
          </GestureHandlerRootView>
        </SafeAreaProvider>
      </PostHogProvider>
      {/* Outside every provider on purpose: it must be in React's very first
          frame (SafeAreaProvider renders nothing until insets arrive) and it
          needs none of them. Covers the app until the first real screen is up. */}
      <LaunchScreen fontsReady={fontsLoaded || !!fontError} />
    </View>
  );
}

// Shareable-link paths that should be tracked as deep-link opens (see
// lib/utils/share-utils.ts, which builds links as bountyfinder.app/bounty/:id
// and bountyfinder.app/profile/:id). Expo Router already handles the actual
// navigation via `scheme`/associatedDomains in app.json — this is analytics
// only, so it can't navigate anywhere or throw on an unrecognized URL.
const DEEP_LINK_CONTENT_TYPES: Record<string, 'bounty' | 'profile'> = {
  bounty: 'bounty',
  profile: 'profile',
};

function trackDeepLinkOpen(url: string | null) {
  if (!url) return;
  try {
    const { path } = Linking.parse(url);
    if (!path) return;
    const [first, second] = path.split('/').filter(Boolean);
    const contentType = first ? DEEP_LINK_CONTENT_TYPES[first] : undefined;
    if (!contentType || !second) return;
    // The resulting $screen (fired by ScreenTracker once expo-router
    // finishes navigating to this URL) should be tagged as a deep link, not
    // a generic push.
    markPendingNavigationSource('deep_link');
    analyticsService.trackEvent('deep_link_opened', {
      content_type: contentType,
      content_id: second,
    });
  } catch {
    // Malformed/unexpected URL — nothing to track.
  }
}

// Fires a normalized `$screen` event per real expo-router navigation.
// `useSegments()` returns literal route filenames (e.g. "[id]", never
// resolved IDs) so the resulting screen_name is always ID-free — see
// lib/analytics/screen-name.ts.
//
// The bounty-app tab shell (app/tabs/bounty-app.tsx) switches its visible
// tab via local state without changing the route, so its route (`home_feed`)
// is reported as whichever tab the shell last recorded — see
// trackShellRouteView. The shell reports its own tab switches.
const ScreenTracker = () => {
  const segments = useSegments();
  const params = useGlobalSearchParams<{ source?: string }>();
  const segmentsKey = segments.join('/');

  useEffect(() => {
    const screenName = normalizeScreenName(segments);
    const source = params?.source === 'notification' ? 'notification' : undefined;
    if (screenName === 'home_feed') {
      trackShellRouteView({ source });
      return;
    }
    trackScreenView(screenName, { source });
    // segmentsKey/params.source are the real dependencies; segments/params
    // themselves are new array/object identities on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [segmentsKey, params?.source]);

  return null;
};

// Mounts once at the root to capture both a cold-start deep link
// (getInitialURL) and any link opened while the app is already running.
const DeepLinkAnalyticsGate = () => {
  useEffect(() => {
    Linking.getInitialURL()
      .then(trackDeepLinkOpen)
      .catch(() => {});
    const subscription = Linking.addEventListener('url', ({ url }) => trackDeepLinkOpen(url));
    return () => safeCleanup(subscription);
  }, []);

  return null;
};

const BranchDeepLinkGate = () => {
  const router = useRouter();

  useEffect(() => {
    if (Platform.OS !== 'ios' && Platform.OS !== 'android') return;

    let unsubscribe: (() => void) | undefined;
    void import('react-native-branch')
      .then(({ default: branch }) => {
        unsubscribe = branch.subscribe({
          onOpenComplete: ({ error, params }) => {
            if (error || !params?.['+clicked_branch_link']) return;
            const rawPath = params.$deeplink_path;
            if (typeof rawPath !== 'string') return;
            const path = `/${rawPath.replace(/^\/+/, '')}`;
            if (!/^\/(bounty|profile)\/[A-Za-z0-9_-]+$/.test(path)) return;
            markPendingNavigationSource('deep_link');
            router.push(path as never);
          },
        });
      })
      .catch(() => {});

    return () => unsubscribe?.();
  }, [router]);

  return null;
};

// Lightweight gate component that mounts the session monitor once auth context is available
const SessionMonitorGate = () => {
  const { isLoggedIn } = useAuthContext();
  useSessionMonitor({ enabled: !!isLoggedIn });

  // Register device when logged in
  useEffect(() => {
    if (isLoggedIn) {
      void registerDeviceSession().catch(error => {
        if (__DEV__) {
          console.warn('[SessionMonitorGate] registerDeviceSession failed:', error);
        }
      });
    }
  }, [isLoggedIn]);

  return null;
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#1B1E24', // page background
  },
  inner: {
    flex: 1,
    // Add any additional styling needed for "iphone-container"
  },
  content: { flex: 1 },
  gestureRoot: { flex: 1 },
  launchRoot: { flex: 1 },
});

// Sentry.wrap() is intentionally NOT used here.
// In Expo Router apps, Sentry.wrap() adds TouchEventBoundary / ProfilerComponent /
// FeedbackFormProvider around the root component. These wrappers can crash during
// rendering when:
//   a) Sentry.init() was skipped (iOS 26+ guard) leaving native state uninitialized
//   b) @sentry/react-native has a React 19 incompatibility
// Because the wrapped component IS the root export, no ErrorBoundary exists above it
// to catch these render-time failures → blank white screen on TestFlight.
// Sentry still captures errors/breadcrumbs via initializeSentry() + the ErrorBoundary
// onError callback + the global error handlers in lib/error-handling.ts.

export default wrapWithAppMetrics(RootLayout);
