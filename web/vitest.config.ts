import { defineConfig } from 'vitest/config';

// Unit tests for pure web modules (no browser needed). Kept apart from
// vite.config.ts so the PWA/React plugins don't load for tests.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // let '?raw' imports of styles.css return the file text
    css: true,
  },
});
