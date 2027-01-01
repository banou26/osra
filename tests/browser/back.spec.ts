import { chromium, expect, test } from '@playwright/test'

const ORIGIN = process.env.OSRA_TEST_URL ?? 'http://localhost:3000'

test('Back brings a page as it was left, also where osra has something to clean up on it', async ({ browserName }) => {
  test.skip(browserName !== 'chromium', "Playwright's Firefox and WebKit keep no page for Back")
  test.setTimeout(30_000)
  // neither does Playwright's own headless Chromium
  const browser = await chromium.launch({
    channel: 'chromium',
    args: ['--mute-audio', '--js-flags=--expose-gc'],
    ignoreDefaultArgs: ['--disable-back-forward-cache'],
  })
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    const stored = (key: string) => page.evaluate(key => localStorage.getItem(key), key)
    await page.goto(`${ORIGIN}/tests/browser/back.html`)
    await expect.poll(() => stored('ready')).toBe('')
    await page.goto(`${ORIGIN}/package.json`)
    await page.evaluate(async () => {
      for (let n = 0; n < 3; n++) {
        (globalThis as unknown as { gc: () => void }).gc()
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      setTimeout(() => history.back(), 0)
    })
    // Playwright loses a page that comes out of the store, so another one reads what it wrote
    const reader = await context.newPage()
    await reader.goto(`${ORIGIN}/package.json`)
    await expect.poll(() => reader.evaluate(() => localStorage.getItem('back')), { timeout: 5_000 }).toBe('made')
  } finally {
    await browser.close()
  }
})
