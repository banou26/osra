import type { Page } from '@playwright/test'
import type { OsraRunner } from './transports'

import { test as base } from '@playwright/test'

import { transportTests, memoryTests, standaloneTests, gcTests, testsFor } from './registry'
import { transports } from './transports'

const MEMORY_TEST_TIMEOUT_MS = 120_000
const GC_TEST_TIMEOUT_MS = 30_000

// OSRA_TEST_URL only for the case where something else already holds :3000 locally; the config's
// own webServer, and therefore CI, is unaffected.
const PAGE = `${process.env.OSRA_TEST_URL ?? 'http://localhost:3000'}/tests/browser/page.html`

/** Opening a page takes longer than nearly every test, so a worker keeps one, and each test has a frame of its own in
 *  it: a window like any other, whose globals, messages and timers no other test sees. */
const test = base.extend<object, { shared: Page }>({
  shared: [async ({ browser }, use) => {
    const page = await browser.newPage()
    await page.exposeFunction('__osraCollect', () => page.requestGC())
    await page.goto(PAGE)
    await use(page)
    await page.close()
  }, { scope: 'worker' }],
})

const runInFrame = (page: Page, kind: keyof OsraRunner, ...names: string[]) =>
  page.evaluate(async ({ kind, names }) => {
    const frame = document.createElement('iframe')
    const loaded = new Promise(resolve => { frame.onload = resolve })
    frame.src = '?frame'
    document.body.append(frame)
    await loaded
    try {
      await (frame.contentWindow!.__osraRun[kind] as (...names: string[]) => Promise<void>)(...names)
    } finally {
      frame.remove()
    }
  }, { kind, names })

const measureHeapGrowth = async (page: Page, threshold: number) => {
  const client = await page.context().newCDPSession(page)
  await client.send('Performance.enable')
  const used = async () => {
    await client.send('HeapProfiler.collectGarbage')
    const { metrics } = await client.send('Performance.getMetrics')
    return metrics.find(m => m.name === 'JSHeapUsedSize')!.value
  }
  const initial = await used()

  return async () => {
    let growth = await used() - initial
    // what only goes with a later collection is no leak
    for (let i = 0; i < 10 && growth > threshold; i++) {
      await page.waitForTimeout(100)
      growth = await used() - initial
    }
    if (growth > threshold) throw new Error(`Memory leak detected: ${growth} bytes growth`)
  }
}

for (const t of transports) {
  test.describe(t.name, () => {
    for (const [group, suite] of Object.entries(transportTests)) {
      test.describe(group, () => {
        for (const [name] of testsFor(suite, t === transports[0])) {
          test(name, ({ shared }) => runInFrame(shared, 'transport', group, name, t.name))
        }
      })
    }

    test.describe('MemoryLeaks', () => {
      test.skip(({ browserName }) => browserName !== 'chromium', 'CDP required')
      for (const name of Object.keys(memoryTests)) {
        test(name, async ({ page }) => {
          test.setTimeout(MEMORY_TEST_TIMEOUT_MS)
          await page.goto(PAGE)
          const finalize = await measureHeapGrowth(page, t.memoryThreshold)
          await page.evaluate(
            async ([n, tn]) => globalThis.__osraRun.memory(n, tn as never),
            [name, t.name] as const,
          )
          await finalize()
        })
      }
    })

    test.describe('GcTests', () => {
      for (const [name] of testsFor(gcTests, t === transports[0])) {
        test(name, ({ shared }) => {
          test.setTimeout(GC_TEST_TIMEOUT_MS)
          return runInFrame(shared, 'gc', name, t.name)
        })
      }
    })
  })
}

for (const [group, suite] of Object.entries(standaloneTests)) {
  test.describe(group, () => {
    for (const name of Object.keys(suite)) {
      test(name, ({ shared }) => runInFrame(shared, 'standalone', group, name))
    }
  })
}
