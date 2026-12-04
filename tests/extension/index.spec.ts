import { test, chromium, type BrowserContext, type CDPSession } from '@playwright/test'
import path from 'path'
import fs from 'fs'
import { fileURLToPath } from 'url'

import tests from './_tests_'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const extensionPath = path.join(__dirname, '../../build-test/extension-test')

type TestObject = {
  [key: string]: TestObject | (() => any)
}

const GROUP_TITLES = {
  Content: 'Content',
  RuntimeContent: 'Runtime Transport Content',
  PortDisconnect: 'Port Disconnect',
  BinaryPort: 'Binary Port',
} as const
const GROUPS = Object.keys(GROUP_TITLES)

let context: BrowserContext
let extensionId: string
let cdp: CDPSession
let contextId: number

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(extensionPath, 'manifest.json'))) {
    throw new Error(`Extension not found at ${extensionPath}. Run "npm run build-extension-test" first.`)
  }

  context = await chromium.launchPersistentContext('', {
    headless: false,
    // a newer Chromium than the one this Playwright ships, to run the suite where a port can use structured clone
    executablePath: process.env.OSRA_EXTENSION_CHROMIUM || undefined,
    args: [
      // headful is required to load an extension, so this launch must not be able to make noise
      '--mute-audio',
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  })

  const workers = context.serviceWorkers()
  extensionId = workers.find(w => w.url().startsWith('chrome-extension://'))?.url().split('/')[2] ?? ''

  if (!extensionId) {
    const worker = await context.waitForEvent('serviceworker', { timeout: 10000 })
    extensionId = worker.url().split('/')[2]
  }

  const page = await context.newPage()
  cdp = await page.context().newCDPSession(page)
  await cdp.send('Runtime.enable')

  contextId = await new Promise<number>((resolve) => {
    cdp.on('Runtime.executionContextCreated', ({ context }) => {
      if (context.origin?.startsWith(`chrome-extension://${extensionId}`)) {
        resolve(context.id)
      }
    })
    page.goto('http://localhost:3000')
  })

  await new Promise<void>(async (resolve) => {
    while (true) {
      const { result } = await cdp.send('Runtime.evaluate', {
        expression: GROUPS.map(group => `globalThis.tests?.${group} !== undefined`).join(' && '),
        contextId
      })
      if (result.value) {
        resolve()
        break
      }
      await new Promise(r => setTimeout(r, 100))
    }
  })
})

// Which of the two paths the Binary Port group took is a property of the browser, so the run says it
test('reports the browser and what its ports serialize with', async () => {
  const { result } = await cdp.send('Runtime.evaluate', {
    expression: 'globalThis.tests.BinaryPort.portSerialization()',
    contextId,
    awaitPromise: true,
  })
  const { product } = await cdp.send('Browser.getVersion')
  console.log(`[extension] ${product}, runtime.Port serialization: ${result.value}`)
  if (result.value !== 'clone' && result.value !== 'json') throw new Error(`unexpected port serialization: ${result.value}`)
})

test.afterAll(async () => {
  await context?.close()
})

for (const [group, title] of Object.entries(GROUP_TITLES)) {
  test.describe(title, () => {
    for (const [key, value] of Object.entries(tests[group] as TestObject)) {
      if (typeof value !== 'function' || key.startsWith('set') || key === 'portSerialization') continue
      test(key, async () => {
        const { exceptionDetails } = await cdp.send('Runtime.evaluate', {
          expression: `globalThis.tests.${group}.${key}()`,
          contextId,
          awaitPromise: true
        })
        if (exceptionDetails) {
          throw new Error(exceptionDetails.exception?.description || 'Test failed')
        }
      })
    }
  })
}
