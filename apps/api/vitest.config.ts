import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // All test files share one isolated database, so run files one at a time.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
    globalSetup: ['./test/global-setup.ts'],
  },
});
