// Jest setup file for global test configuration

// Prefer environment variables for secrets; fall back to safe placeholders
// This avoids embedding sensitive-ish strings directly in a tracked file.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://test.supabase.co';
process.env.SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'test-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-service-role-key';
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'test-stripe-secret';
process.env.STRIPE_PUBLISHABLE_KEY = process.env.STRIPE_PUBLISHABLE_KEY || 'test-stripe-pub';
process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY =
  process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY || 'test-stripe-pub';
process.env.EXPO_PUBLIC_GOOGLE_PLACES_API_KEY =
  process.env.EXPO_PUBLIC_GOOGLE_PLACES_API_KEY || 'test-api-key-12345';
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

// Node 18 provides Web Crypto through the built-in module but does not expose
// it as a global, unlike newer Node versions and the Supabase Edge runtime.
if (!globalThis.crypto) {
  globalThis.crypto = require('crypto').webcrypto;
}

// Define __DEV__ global for React Native code
global.__DEV__ = true;

// Global test timeout - increased for async operations
jest.setTimeout(30000);

// Mock AppThemeContext so components using useAppThemeContext() work in tests
// without requiring an AppThemeProvider wrapper.
jest.mock('lib/themes/AppThemeContext', () => {
  // Mirrors lib/themes/tokens.ts — kept in sync manually since this mock can't
  // import the real module (jest.mock factories can't reference out-of-scope
  // requires cleanly). Components relying on theme.spacing/radius/typography/
  // shadows need these present or they'll throw "Cannot read properties of
  // undefined" in tests, same as they would with a real, incomplete theme.
  const spacing = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, '2xl': 32, '3xl': 48, '4xl': 64 };
  const radius = { sm: 4, md: 8, lg: 12, xl: 16, '2xl': 24, full: 9999 };
  const typography = {
    fontSize: { xs: 12, sm: 14, base: 16, lg: 18, xl: 20, '2xl': 24, '3xl': 30, '4xl': 36 },
    fontWeight: { normal: '400', medium: '500', semibold: '600', bold: '700' },
    lineHeight: { tight: 1.25, normal: 1.5, relaxed: 1.75 },
  };
  const shadows = {
    sm: { shadowColor: '#000000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 2, elevation: 1 },
    md: { shadowColor: '#000000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.1, shadowRadius: 4, elevation: 3 },
    lg: { shadowColor: '#000000', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.15, shadowRadius: 8, elevation: 5 },
    xl: { shadowColor: '#000000', shadowOffset: { width: 0, height: 8 }, shadowOpacity: 0.2, shadowRadius: 16, elevation: 8 },
    brand: { shadowColor: '#059669', shadowOffset: { width: 0, height: 0 }, shadowOpacity: 0.3, shadowRadius: 12, elevation: 6 },
  };
  const mockTheme = {
    background: '#0B0F14',
    surface: '#111827',
    surfaceSecondary: '#1F2937',
    border: '#374151',
    text: '#FFFFFF',
    textSecondary: '#9CA3AF',
    textDisabled: '#6B7280',
    primary: '#059669',
    primaryLight: '#6ee7b7',
    primaryShade: '#047857',
    primaryTint: '#064E3B',
    onPrimary: '#FFFFFF',
    errorShade: '#B91C1C',
    borderSubtle: '#1F2937',
    surfaceRaised: '#1F2937',
    borderRaised: '#374151',
    insetBorder: {
      borderTopColor: '#1F2937',
      borderLeftColor: '#1F2937',
      borderRightColor: '#1F2937',
      borderBottomColor: '#1F2937',
    },
    overlay: 'rgba(255,255,255,0.1)',
    success: '#10B981',
    successText: '#10B981',
    successTint: '#064E3B',
    error: '#EF4444',
    errorText: '#F87171',
    errorTint: '#450A0A',
    warning: '#F59E0B',
    warningText: '#FBBF24',
    warningTint: '#451A03',
    info: '#3B82F6',
    infoText: '#60A5FA',
    infoTint: '#172554',
    neutralTint: '#1F2937',
    completed: '#6366F1',
    cancelled: '#F97316',
    isDark: true,
    spacing,
    radius,
    typography,
    textStyles: {
      display: { fontSize: 32, lineHeight: 38, fontWeight: '800', letterSpacing: -0.6 },
      title: { fontSize: 24, lineHeight: 30, fontWeight: '700', letterSpacing: -0.3 },
      heading: { fontSize: 20, lineHeight: 26, fontWeight: '700', letterSpacing: -0.2 },
      headline: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
      body: { fontSize: 15, lineHeight: 22, fontWeight: '400' },
      label: { fontSize: 14, lineHeight: 20, fontWeight: '600' },
      caption: { fontSize: 13, lineHeight: 18, fontWeight: '400' },
      micro: { fontSize: 12, lineHeight: 16, fontWeight: '500' },
      amount: { fontSize: 28, lineHeight: 34, fontWeight: '800', letterSpacing: -0.5 },
    },
    shadows,
  };
  // Focus-first colour roles, mapped from the tokens above exactly as
  // lib/themes/poster-palette.ts#derivePosterPalette maps the real theme.
  mockTheme.poster = {
    bg: mockTheme.background,
    card: mockTheme.surface,
    ink: mockTheme.text,
    ink2: mockTheme.textSecondary,
    line: mockTheme.borderSubtle,
    outline: mockTheme.border,
    chip: mockTheme.neutralTint,
    g: mockTheme.primary,
    gt: mockTheme.primaryLight,
    gpill: mockTheme.primaryShade,
    gpillfg: mockTheme.onPrimary,
    gtint: mockTheme.primaryTint,
    w: mockTheme.warning,
    wt: mockTheme.warningText,
    wtint: mockTheme.warningTint,
    e: mockTheme.error,
    et: mockTheme.errorText,
    etint: mockTheme.errorTint,
    it: mockTheme.infoText,
    itint: mockTheme.infoTint,
    photo: mockTheme.surfaceSecondary,
    photoInk: mockTheme.text,
    onFill: mockTheme.onPrimary,
    stepDone: mockTheme.primaryLight,
    stepNow: mockTheme.primary,
    stepTodo: mockTheme.border,
  };
  return {
    useAppThemeContext: () => ({
      theme: mockTheme,
      mode: 'dark',
      isDark: true,
      toggleTheme: jest.fn(),
      setTheme: jest.fn(),
    }),
    AppThemeProvider: ({ children }) => children,
  };
});

// Mock expo-constants
jest.mock('expo-constants', () => ({
  default: {
    expoConfig: {
      extra: {
        googlePlacesApiKey: 'test-api-key-12345',
      },
    },
    manifest: {},
  },
}));

// Mock EventEmitter for React Native modules
class MockEventEmitter {
  constructor() {
    this.listeners = {};
  }

  addListener(event, callback) {
    if (!this.listeners[event]) {
      this.listeners[event] = [];
    }
    this.listeners[event].push(callback);
    return { remove: () => this.removeListener(event, callback) };
  }

  removeListener(event, callback) {
    if (this.listeners[event]) {
      this.listeners[event] = this.listeners[event].filter(cb => cb !== callback);
    }
  }

  emit(event, ...args) {
    if (this.listeners[event]) {
      this.listeners[event].forEach(callback => callback(...args));
    }
  }

  removeAllListeners(event) {
    if (event) {
      delete this.listeners[event];
    } else {
      this.listeners = {};
    }
  }
}

global.EventEmitter = MockEventEmitter;

// Mock React Native modules that aren't available in Node.js test environment
// react-native-safe-area-context ships untranspiled ESM that jest can't load,
// so every screen that reads insets needs a mock. This is the default (zero
// insets, SafeAreaView as a plain View so testIDs and children survive); a
// suite's own jest.mock still wins.
jest.mock('react-native-safe-area-context', () => {
  const React = require('react');
  const ZERO = { top: 0, right: 0, bottom: 0, left: 0 };
  const FRAME = { x: 0, y: 0, width: 375, height: 812 };
  const SafeAreaInsetsContext = React.createContext(ZERO);
  const SafeAreaFrameContext = React.createContext(FRAME);
  const SafeAreaView = ({ children, edges: _edges, mode: _mode, ...rest }) =>
    React.createElement('View', rest, children);
  const SafeAreaProvider = ({ children }) => children;
  return {
    SafeAreaView,
    SafeAreaProvider,
    SafeAreaInsetsContext,
    SafeAreaFrameContext,
    SafeAreaConsumer: SafeAreaInsetsContext.Consumer,
    initialWindowMetrics: { frame: FRAME, insets: ZERO },
    useSafeAreaInsets: () => React.useContext(SafeAreaInsetsContext),
    useSafeAreaFrame: () => React.useContext(SafeAreaFrameContext),
    withSafeAreaInsets: Component => props =>
      React.createElement(Component, { ...props, insets: ZERO }),
  };
});

jest.mock('react-native', () => {
  const EventEmitter = global.EventEmitter;
  return {
    AccessibilityInfo: {
      isReduceMotionEnabled: jest.fn().mockResolvedValue(false),
      addEventListener: jest.fn().mockReturnValue({ remove: jest.fn() }),
      sendAccessibilityEvent: jest.fn(),
    },
    Platform: {
      OS: 'ios',
      select: jest.fn(obj => obj.ios || obj.default),
    },
    StyleSheet: {
      create: styles => styles,
      flatten: style => style,
    },
    Animated: {
      Value: jest.fn().mockImplementation(value => ({
        _value: value,
        setValue: jest.fn(),
        interpolate: jest.fn().mockReturnValue(value),
      })),
      // Every composite carries `stop` as well as `start`: components
      // legitimately stop an animation in their effect cleanup (see
      // app/onboarding/founder-note.tsx), and a composite without it throws
      // on unmount rather than in the test that would explain why.
      timing: jest.fn().mockReturnValue({ start: jest.fn(), stop: jest.fn() }),
      spring: jest.fn().mockReturnValue({ start: jest.fn(), stop: jest.fn() }),
      loop: jest.fn().mockReturnValue({ start: jest.fn(), stop: jest.fn() }),
      sequence: jest.fn().mockReturnValue({ start: jest.fn(), stop: jest.fn() }),
      parallel: jest.fn().mockReturnValue({ start: jest.fn(), stop: jest.fn() }),
      stagger: jest.fn().mockReturnValue({ start: jest.fn(), stop: jest.fn() }),
      delay: jest.fn().mockReturnValue({ start: jest.fn(), stop: jest.fn() }),
      createAnimatedComponent: jest.fn(component => component),
      // Scroll-linked values (onScroll={Animated.event(...)}) just need a handler.
      event: jest.fn(() => jest.fn()),
      View: 'Animated.View',
      // The real one renders a Text, so queries by text must find it.
      Text: 'Text',
      ScrollView: 'Animated.ScrollView',
    },
    Easing: {
      ease: jest.fn(t => t),
      linear: jest.fn(t => t),
      inOut: jest.fn(fn => fn || (t => t)),
      in: jest.fn(fn => fn || (t => t)),
      out: jest.fn(fn => fn || (t => t)),
      quad: jest.fn(t => t),
      cubic: jest.fn(t => t),
      // The keyboard curve in components/ui/keyboard-avoiding is built from
      // Easing.poly, so the factory has to exist here too.
      poly: jest.fn(() => (t => t)),
      bezier: jest.fn(() => (t => t)),
    },
    Dimensions: {
      get: jest.fn().mockReturnValue({ width: 375, height: 812 }),
    },
    PanResponder: {
      create: jest.fn().mockReturnValue({ panHandlers: {} }),
    },
    // Hook form of Dimensions.get('window'), kept in sync with the mock above.
    // Components that size themselves off the viewport (BottomNav,
    // AddMoneyScreen) call this on every render, so it has to exist or they
    // throw before rendering anything. Declared with an implementation rather
    // than mockReturnValue so a suite's jest.clearAllMocks() can't strip it.
    useWindowDimensions: jest.fn(() => ({ width: 375, height: 812, scale: 2, fontScale: 1 })),
    NativeModules: {
      StatusBarManager: {
        HEIGHT: 20,
        addListener: jest.fn(),
        removeListeners: jest.fn(),
      },
    },
    NativeEventEmitter: EventEmitter,
    View: 'View',
    Text: 'Text',
    Pressable: 'Pressable',
    TouchableOpacity: 'TouchableOpacity',
    TextInput: 'TextInput',
    ScrollView: 'ScrollView',
    Keyboard: {
      dismiss: jest.fn(),
      addListener: jest.fn().mockReturnValue({ remove: jest.fn() }),
    },
    KeyboardAvoidingView: 'KeyboardAvoidingView',
    FlatList: 'FlatList',
    ActivityIndicator: 'ActivityIndicator',
    Alert: {
      alert: jest.fn(),
    },
    // Declared with an implementation (not mockReturnValue) so a suite's
    // jest.clearAllMocks() can't strip it. Suites that need to drive a
    // foreground/background transition capture the listener via
    // AppState.addEventListener.mock.calls (see use-accept-funding.test.tsx).
    AppState: {
      currentState: 'active',
      addEventListener: jest.fn(() => ({ remove: jest.fn() })),
    },
    Modal: 'Modal',
    Image: 'Image',
    // lib/system-bars pushes focus-scoped icon styles onto RN's entry stack.
    StatusBar: Object.assign(() => null, {
      pushStackEntry: jest.fn(props => props),
      popStackEntry: jest.fn(),
      replaceStackEntry: jest.fn((_entry, props) => props),
      setBarStyle: jest.fn(),
      setHidden: jest.fn(),
    }),
  };
});

// Mock react-native-reanimated. The real package ships an ESM build that
// this project's ts-jest-only transform pipeline can't parse (no babel
// transform is configured for plain .js node_modules files), so every
// component that touches it — including the shared AppModal presentation
// primitive (components/ui/app-modal.tsx) — needs it mocked. Individual
// test files can still override this with their own `jest.mock(...)` call
// (as success-animation.test.tsx does) since a test file's own mock takes
// precedence over this global one.
jest.mock('react-native-reanimated', () => {
  const React = require('react');
  const RN = require('react-native');
  const identity = value => value;
  const passthroughStyle = () => ({});
  const createAnimatedComponent = Component => Component;
  return {
    __esModule: true,
    default: {
      View: RN.View,
      Text: RN.Text,
      Image: RN.Image,
      ScrollView: RN.ScrollView,
      createAnimatedComponent,
    },
    View: RN.View,
    Text: RN.Text,
    Image: RN.Image,
    ScrollView: RN.ScrollView,
    createAnimatedComponent,
    useSharedValue: initial => ({ value: initial }),
    useAnimatedStyle: passthroughStyle,
    useAnimatedRef: () => React.createRef(),
    useAnimatedScrollHandler: () => () => {},
    useDerivedValue: fn => ({ value: typeof fn === 'function' ? fn() : fn }),
    withTiming: (value, _config, callback) => {
      if (callback) callback(true);
      return value;
    },
    withSpring: (value, _config, callback) => {
      if (callback) callback(true);
      return value;
    },
    withSequence: (...args) => args[0],
    withDelay: (_delay, animation) => animation,
    withRepeat: animation => animation,
    interpolate: identity,
    Extrapolation: { CLAMP: 'clamp', EXTEND: 'extend', IDENTITY: 'identity' },
    Extrapolate: { CLAMP: 'clamp', EXTEND: 'extend', IDENTITY: 'identity' },
    Easing: {
      ease: t => t,
      linear: t => t,
      inOut: fn => fn || (t => t),
      in: fn => fn || (t => t),
      out: fn => fn || (t => t),
      quad: t => t,
      cubic: t => t,
      bezier: () => (t => t),
    },
    runOnJS: fn => fn,
    runOnUI: fn => fn,
    cancelAnimation: jest.fn(),
    // Read by the skeleton and the root route transition (lib/motion.ts
    // consumers). Declared as plain functions so clearAllMocks can't strip them.
    useReducedMotion: () => false,
    ReduceMotion: { System: 'system', Always: 'always', Never: 'never' },
  };
});

// Mock expo-router's React Navigation entry. It loads ESM and native code this
// ts-jest-only pipeline can't parse. App code reads its NavigationContext
// directly (hooks/useRouteFocus.ts) so screens work outside a navigator; an
// empty context gives exactly that here. Tests that need a navigator provide
// their own value through NavigationContext.Provider, or override this mock.
jest.mock('expo-router/react-navigation', () => {
  const React = require('react');
  return {
    __esModule: true,
    NavigationContext: React.createContext(undefined),
  };
});

// Mock react-native-gesture-handler. Its native module doesn't exist under
// Jest, and its bundled jestSetup pulls in react-native internals this
// transform pipeline can't parse. Screens import its ScrollView (the feed and
// inbox filter carousels) and the tab shell wraps its pages in a pan gesture,
// so a passthrough is enough. Test files can still override it.
jest.mock('react-native-gesture-handler', () => {
  const RN = require('react-native');
  const chain = () => {
    const gesture = new Proxy({}, { get: () => () => gesture });
    return gesture;
  };
  return {
    __esModule: true,
    ScrollView: RN.ScrollView,
    FlatList: RN.FlatList,
    GestureHandlerRootView: RN.View,
    GestureDetector: ({ children }) => children,
    Gesture: new Proxy({}, { get: () => chain }),
  };
});

// Mock expo-device
jest.mock('expo-device', () => ({
  isDevice: true,
  brand: 'Apple',
  manufacturer: 'Apple',
  modelName: 'iPhone',
  modelId: 'iPhone12,1',
  designName: 'iPhone 11',
  productName: 'iPhone11,8',
  deviceYearClass: 2019,
  totalMemory: 4294967296,
  supportedCpuArchitectures: ['arm64'],
  osName: 'iOS',
  osVersion: '14.0',
  osBuildId: '18A373',
  osInternalBuildId: '18A373',
  osBuildFingerprint: null,
  platformApiLevel: null,
  deviceName: 'Test iPhone',
  getDeviceTypeAsync: jest.fn().mockResolvedValue(1),
  DeviceType: {
    UNKNOWN: 0,
    PHONE: 1,
    TABLET: 2,
    DESKTOP: 3,
    TV: 4,
  },
}));

// Mock expo-haptics
jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn(),
  notificationAsync: jest.fn(),
  selectionAsync: jest.fn(),
  ImpactFeedbackStyle: {
    Light: 'Light',
    Medium: 'Medium',
    Heavy: 'Heavy',
    Soft: 'Soft',
    Rigid: 'Rigid',
  },
  NotificationFeedbackType: {
    Success: 'Success',
    Warning: 'Warning',
    Error: 'Error',
  },
}));

// Mock expo-blur (ships untranspiled ESM; the blur itself is visual only)
jest.mock('expo-blur', () => {
  const React = require('react');
  return {
    BlurView: ({ children, ...props }) => React.createElement('BlurView', props, children),
  };
});

// Mock expo-glass-effect (ships untranspiled ESM; iOS 26 Liquid Glass is
// visual only, and the tests run as if it were unavailable)
jest.mock('expo-glass-effect', () => {
  const React = require('react');
  return {
    GlassView: ({ children, ...props }) => React.createElement('GlassView', props, children),
    GlassContainer: ({ children, ...props }) => React.createElement('GlassContainer', props, children),
    isLiquidGlassAvailable: () => false,
    isGlassEffectAPIAvailable: () => false,
  };
});

// Mock expo-secure-store
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
  deleteItemAsync: jest.fn().mockResolvedValue(undefined),
}));

// Mock react-native-url-polyfill
jest.mock('react-native-url-polyfill/auto', () => ({}));

// Mock @react-native-community/netinfo
jest.mock('@react-native-community/netinfo', () => ({
  fetch: jest.fn().mockResolvedValue({
    isConnected: true,
    isInternetReachable: true,
    type: 'wifi',
    details: null,
  }),
  addEventListener: jest.fn().mockReturnValue(() => {}),
}));

// Mock @react-native-async-storage/async-storage
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn().mockResolvedValue(null),
  setItem: jest.fn().mockResolvedValue(undefined),
  removeItem: jest.fn().mockResolvedValue(undefined),
  multiGet: jest.fn().mockResolvedValue([]),
  multiSet: jest.fn().mockResolvedValue(undefined),
  multiRemove: jest.fn().mockResolvedValue(undefined),
  clear: jest.fn().mockResolvedValue(undefined),
  getAllKeys: jest.fn().mockResolvedValue([]),
}));

// Mock @stripe/stripe-react-native
// Simulates SDK unavailability in test environment (expected in non-native environments)
// Individual tests can override these mocks as needed for their specific scenarios
jest.mock('@stripe/stripe-react-native', () => ({
  initStripe: jest.fn().mockRejectedValue(new Error('SDK not available in test environment')),
  createPaymentMethod: jest.fn(),
  confirmPayment: jest.fn(),
  initPaymentSheet: jest.fn(),
  presentPaymentSheet: jest.fn(),
  handleNextAction: jest.fn(),
}));

// Mock @sentry/react-native
jest.mock('@sentry/react-native', () => ({
  init: jest.fn(),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
  addBreadcrumb: jest.fn(),
  setUser: jest.fn(),
  setContext: jest.fn(),
  setTag: jest.fn(),
  setExtra: jest.fn(),
  withScope: jest.fn(callback => callback({ setTag: jest.fn(), setExtra: jest.fn() })),
  configureScope: jest.fn(callback => callback({ setTag: jest.fn(), setExtra: jest.fn() })),
}));

// Mock expo-modules-core
jest.mock(
  'expo-modules-core',
  () => ({
    EventEmitter: class MockEventEmitter {
      constructor() {
        this.listeners = {};
      }

      addListener(event, callback) {
        if (!this.listeners[event]) {
          this.listeners[event] = [];
        }
        this.listeners[event].push(callback);
        return { remove: () => this.removeListener(event, callback) };
      }

      removeListener(event, callback) {
        if (this.listeners[event]) {
          this.listeners[event] = this.listeners[event].filter(cb => cb !== callback);
        }
      }

      emit(event, ...args) {
        if (this.listeners[event]) {
          this.listeners[event].forEach(callback => callback(...args));
        }
      }

      removeAllListeners(event) {
        if (event) {
          delete this.listeners[event];
        } else {
          this.listeners = {};
        }
      }
    },
    requireNativeModule: jest.fn(() => ({})),
    NativeModulesProxy: {},
  }),
  { virtual: true }
);

// Mock expo-application
jest.mock('expo-application', () => ({
  nativeBuildVersion: '1',
  nativeApplicationVersion: '1.0.0',
  applicationId: 'com.test.bountyexpo',
  applicationName: 'BountyExpo',
  getInstallationTimeAsync: jest.fn().mockResolvedValue(new Date()),
  getLastUpdateTimeAsync: jest.fn().mockResolvedValue(new Date()),
  getIosIdForVendorAsync: jest.fn().mockResolvedValue('test-vendor-id'),
  // Android-only in the real module; resolves empty here so suites that don't
  // care about install attribution behave as "no referrer".
  getInstallReferrerAsync: jest.fn().mockResolvedValue(''),
}));

// Mock expo-clipboard. services/marketingAttribution.ts (imported by the root
// layout) reads the iOS install handoff from it; an empty clipboard by default.
// Suites that need specific behaviour still jest.mock it themselves.
jest.mock('expo-clipboard', () => ({
  hasUrlAsync: jest.fn().mockResolvedValue(false),
  getUrlAsync: jest.fn().mockResolvedValue(null),
  hasStringAsync: jest.fn().mockResolvedValue(false),
  getStringAsync: jest.fn().mockResolvedValue(''),
  setStringAsync: jest.fn().mockResolvedValue(true),
}));

// Mock expo-file-system (including legacy export)
jest.mock('expo-file-system', () => ({
  documentDirectory: '/mock/documents/',
  cacheDirectory: '/mock/cache/',
  writeAsStringAsync: jest.fn().mockResolvedValue(undefined),
  readAsStringAsync: jest.fn().mockResolvedValue(''),
  deleteAsync: jest.fn().mockResolvedValue(undefined),
  EncodingType: {
    UTF8: 'utf8',
    Base64: 'base64',
  },
}));

// Mock expo-file-system/legacy
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: '/mock/documents/',
  cacheDirectory: '/mock/cache/',
  writeAsStringAsync: jest.fn().mockResolvedValue(undefined),
  readAsStringAsync: jest.fn().mockResolvedValue(''),
  deleteAsync: jest.fn().mockResolvedValue(undefined),
  EncodingType: {
    UTF8: 'utf8',
    Base64: 'base64',
  },
}));

// Mock expo-sharing
jest.mock('expo-sharing', () => ({
  isAvailableAsync: jest.fn().mockResolvedValue(true),
  shareAsync: jest.fn().mockResolvedValue(undefined),
}));

// Mock @expo/vector-icons
jest.mock('@expo/vector-icons', () => {
  const React = require('react');
  return {
    MaterialIcons: props => React.createElement('MaterialIcons', props),
    Ionicons: props => React.createElement('Ionicons', props),
    FontAwesome: props => React.createElement('FontAwesome', props),
    AntDesign: props => React.createElement('AntDesign', props),
    Entypo: props => React.createElement('Entypo', props),
    Feather: props => React.createElement('Feather', props),
  };
});

// Mock console methods to reduce noise in tests, but preserve critical errors
const originalError = console.error;
global.console = {
  ...console,
  error: (...args) => {
    // Convert first argument to string for pattern matching
    const firstArg = args[0]?.toString() || '';

    // Only suppress specific known noisy errors from test error paths
    if (
      firstArg.includes('DeprecationWarning') ||
      firstArg.includes('Some known noisy error') ||
      firstArg.includes('[StripeService]') ||
      firstArg.includes('[phone-verification]') ||
      firstArg.includes('[auth-service]') ||
      firstArg.includes('[authProfileService]') ||
      firstArg.includes('[AuthSessionStorage]') ||
      firstArg.includes('[portfolio-service]') ||
      firstArg.includes('Error getting permission status') ||
      firstArg.includes('[supabase] Not configured') ||
      firstArg.includes('react-test-renderer is deprecated') ||
      firstArg.includes('Draft error') ||
      firstArg.includes('Preference error') ||
      firstArg.includes('Token error') ||
      firstArg.includes('Cleanup errors (non-critical)') ||
      firstArg.includes('Sharing is not available on this device') ||
      firstArg.includes('Error sharing receipt:') ||
      firstArg.includes('Error getting connect status:') ||
      firstArg.includes('Error creating escrow PaymentIntent') ||
      firstArg.includes('Error creating onboarding link:') ||
      firstArg.includes('Error refunding PaymentIntent:') ||
      firstArg.includes('Error validating payment capability:') ||
      firstArg.includes('Error in Stripe webhook handler:') ||
      firstArg.includes('[PayoutFailedBanner]') ||
      firstArg.includes('[Redis]') ||
      firstArg.includes('[WebSocket]') ||
      firstArg.includes('[AuthProvider]') ||
      firstArg.includes('[SecureStorage]') ||
      firstArg.includes('[SignOut]') ||
      firstArg.includes('[logger][error]') ||
      firstArg.includes('[E2EKeyService]') ||
      firstArg.includes('Error verifying Connect onboarding:') ||
      firstArg.includes('Error creating account link:') ||
      firstArg.includes('Error refunding PaymentIntent') ||
      firstArg.includes('[SECURITY]') ||
      firstArg.includes('Error refunding escrow') ||
      firstArg.includes('[mixpanel] track called') ||
      firstArg.includes('[StripeSdk]')
    ) {
      return;
    }
    originalError(...args);
  },
  warn: jest.fn(),
  log: jest.fn(),
};

// Cleanup any background intervals that tests registered to avoid leaked handles
afterAll(() => {
  try {
    const list = globalThis.__BACKGROUND_INTERVALS || [];
    for (const id of list) {
      try {
        clearInterval(id);
      } catch (e) {
        /* ignore */
      }
    }
    globalThis.__BACKGROUND_INTERVALS = [];
  } catch (e) {
    // swallow
  }
});

// The duplicate-navigation guard is a module singleton with a short settle
// window; without a reset, a row tapped in one test would swallow the tap in
// the next test of the same file (lib/navigation/navigation-guard.ts).
afterEach(() => {
  try {
    const guard = jest.requireActual('./lib/navigation/navigation-guard');
    guard.navigationGuard.reset();
  } catch (e) {
    // swallow
  }
});
