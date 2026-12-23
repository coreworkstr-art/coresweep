import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: { provider: 'v8', include: ['src/**'], reporter: ['text-summary', 'json-summary'] },
    projects: [
      { test: { name: 'unit', include: ['test/unit/**/*.test.ts'] } },
      {
        test: {
          name: 'e2e',
          include: ['test/e2e/**/*.test.ts'],
          testTimeout: 180_000,
          hookTimeout: 60_000,
          // Each file drives real browsers; more would starve small machines.
          maxWorkers: 2,
          // Vitest needs separate groups when the worker counts differ.
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
