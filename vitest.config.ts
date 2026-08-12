import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Only OUR tests. `worktrees/` holds clones of the repos agents work on,
    // and those have test suites of their own — a failing suite there is the
    // agent's problem to solve, not a failure of this project.
    include: ['test/**/*.test.ts'],
    exclude: ['node_modules/**', 'worktrees/**', 'logs/**'],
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
