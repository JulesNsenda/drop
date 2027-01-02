/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/*.test.ts', '**/*.spec.ts'],
  setupFilesAfterEnv: ['<rootDir>/src/__test-setup__/reset-exit-code.ts'],
  moduleNameMapper: {
    '^jose$': '<rootDir>/src/__mocks__/jose.ts',
    '^pm2$': '<rootDir>/src/__mocks__/pm2.ts',
    '^@/(.*)$': '<rootDir>/src/$1',
    '^@core/(.*)$': '<rootDir>/src/core/$1',
    '^@managers/(.*)$': '<rootDir>/src/managers/$1',
    '^@api/(.*)$': '<rootDir>/src/api/$1',
    '^@cli/(.*)$': '<rootDir>/src/cli/$1',
    '^@utils/(.*)$': '<rootDir>/src/utils/$1',
    '^@types/(.*)$': '<rootDir>/src/types/$1',
  },
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.test.ts',
    '!src/**/*.spec.ts',
    '!src/**/*.types.ts',
    '!src/types/**',
    '!src/__test-setup__/**',
  ],
  coverageThreshold: {
    global: {
      branches: 35,
      functions: 45,
      lines: 50,
      statements: 50,
    },
  },
};
