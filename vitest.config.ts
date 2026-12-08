import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'intelligence/tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20000,
    env: { ABMD_ENV: 'test', TZ: 'UTC' },
  },
});
