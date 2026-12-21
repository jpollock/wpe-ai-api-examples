import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './test/browser',
  outputDir: './dist/test-results',
  reporter: 'line',
  use: { headless: true },
});
