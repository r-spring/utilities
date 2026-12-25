import { defineConfig } from 'vitest/config';

// Integration tests: real tools on real fixtures. Run in CI after test/fixtures/build.sh;
// see .github/workflows/decompilator-ci.yml. Tools are downloaded once into DECOMPILATOR_IT_TOOLCHAIN.
export default defineConfig({
  test: {
    include: ['test/integration/**/*.itest.ts'],
    environment: 'node',
    testTimeout: 30 * 60 * 1000,
    hookTimeout: 10 * 60 * 1000,
    pool: 'forks',
    // One process, files one after another: downloads and big tools never run twice at once.
    poolOptions: { forks: { singleFork: true } },
    fileParallelism: false,
    reporters: ['verbose'],
  },
});