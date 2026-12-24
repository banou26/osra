import { defineConfig } from '@playwright/test'

export default defineConfig({
  timeout: process.env.CI ? 15_000 : 5_000,
  reporter: 'list',
  testDir: './tests/extension',
  testMatch: '**/*.spec.ts',
  fullyParallel: false, // Extensions need sequential runs due to persistent context
  retries: 0,
  webServer: {
    command: 'npm run start-server',
    url: 'http://localhost:3000',
    reuseExistingServer: true,
  },
  projects: [
    {
      name: 'chromium-extension',
      use: {
        browserName: 'chromium',
      },
    },
  ],
})
