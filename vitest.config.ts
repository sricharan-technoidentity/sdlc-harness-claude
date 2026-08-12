import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The time-skipping test server downloads on first use and workflow
    // bundling runs per Worker, so the default 5s is not enough.
    testTimeout: 60_000,
    hookTimeout: 180_000,
    // Temporal's SDK logs worker state transitions at INFO on every
    // Worker.create; with one worker per test that buries the results.
    silent: false,
    env: { TEMPORAL_LOG_LEVEL: 'WARN' },
  },
});
