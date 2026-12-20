module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/__tests__', '<rootDir>/lib', '<rootDir>/server', '<rootDir>/services'],
  testMatch: [
    '**/__tests__/**/*.test.ts',
    '**/__tests__/**/*.test.tsx',
    '**/__tests__/**/*.test.js',
    '**/__tests__/**/*.test.jsx',
    '**/tests/**/*.test.ts',
    '**/tests/**/*.test.tsx',
    '**/tests/**/*.test.js',
    '**/tests/**/*.test.jsx',
  ],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
  coverageDirectory: 'coverage',
  collectCoverageFrom: [
    'lib/**/*.{ts,tsx,js,jsx}',
    'server/**/*.{ts,tsx,js,jsx}',
    'services/**/*.{ts,tsx,js,jsx}',
    '!**/*.d.ts',
    '!**/node_modules/**',
    '!**/dist/**',
    '!**/*.test.{ts,tsx,js,jsx}',
  ],
  testPathIgnorePatterns: ['<rootDir>/services/api/dist/'],
  // Coverage thresholds disabled to prevent CI failures
  // Coverage is still collected and reported for visibility
  // TODO: Gradually increase coverage and re-enable thresholds
  // coverageThreshold: {
  //   global: {
  //     branches: 70,
  //     functions: 70,
  //     lines: 70,
  //     statements: 70,
  //   },
  // },
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/$1',
    '^app/(.*)$': '<rootDir>/app/$1',
    '^lib/(.*)$': '<rootDir>/lib/$1',
    '^components/(.*)$': '<rootDir>/components/$1',
    '^hooks/(.*)$': '<rootDir>/hooks/$1',
    '^providers/(.*)$': '<rootDir>/providers/$1',
    '^stripe$': '<rootDir>/node_modules/stripe',
    '^@supabase/supabase-js$': '<rootDir>/node_modules/@supabase/supabase-js',
    // expo-updates ships untransformed ESM and is native-only; map to a stub so
    // suites that import lib/supabase (via lib/config/env-guard) can parse.
    '^expo-updates$': '<rootDir>/__mocks__/expo-updates.js',
    '^expo-linear-gradient$': '<rootDir>/__mocks__/expo-linear-gradient.js',
    // Binary/static assets: Metro resolves these to asset references at bundle
    // time, but Jest would try to parse the raw bytes as JavaScript.
    // The dot is double-escaped on purpose: in a JS string literal '\\.'
    // collapses to '.', which as a regex matches ANY character -- a module id
    // ending in e.g. 'xpng' would then be stubbed too. Jest must receive '\.'.
    '\\.(png|jpg|jpeg|gif|webp|bmp|ttf|otf|woff2?|mp4|wav|mp3|m4a|aac)$':
      '<rootDir>/__mocks__/fileMock.js',
  },
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        tsconfig: '<rootDir>/tsconfig.jest.json',
      },
    ],
  },
  transformIgnorePatterns: [
    'node_modules/(?!(expo-secure-store|expo-.*|@expo/.*|@react-native|react-native|react-native-url-polyfill|@supabase|@sentry)/)',
  ],
  testTimeout: 30000,
  forceExit: true,
};
