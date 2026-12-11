import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Extension-host tests need VS Code; they run with @vscode/test-cli (npm run test:exthost).
    exclude: ['**/node_modules/**', 'test/exthost/**'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Process tests start real child processes; keep runs predictable on small CI machines.
    pool: 'forks',
  },
});
