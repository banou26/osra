import { expect, test } from '@playwright/test'

import type * as Osra from '../../src/index'

/** What stays in memory of a worker that was stopped. Nobody tells osra, so whatever it holds for the page stays for good:
 *  that is a connection with an open call (see unheld-worker.spec.ts), unless the app `ends` it first, and nothing else.
 *
 *  `player` stands for what an app builds around a worker: each case lets it be reached in another way, stops the worker and
 *  lets go. Both have to go, the player and the worker. The collections run after the page's function has returned, and the page is asked once: with a function still
 *  waiting, Firefox freed what it keeps in a page, and each look at a WeakRef marks its object as in use. */

type Remote = Record<string, any>
type Case = { use: (remote: Remote, player: Record<string, unknown>, osra: typeof Osra) => unknown, ends?: true, keptBy?: readonly string[] }

// Measured 2026-12-23 without osra: Firefox 146 and WebKit 26 keep a MessagePort whose other end was in a stopped worker, and
// Chromium 145 and WebKit 26 keep a stream with an open read. So a promise, which has a port of its own, goes in Chromium
// alone, and a half read stream in none.
const PORT_KEEPERS = ['firefox', 'webkit']

const cases: Record<string, Case> = {
  'nothing but the proxy': { use: () => {} },
  'a callback': { use: (remote, player) => remote.watch(() => player) },
  'a call without an answer': {
    use: async (remote, player) => { void remote.never().catch(() => player); await remote.ping() },
    ends: true,
  },
  'an iterator, half way': {
    use: async (remote, player) => {
      const numbers = (await remote.numbers())[Symbol.asyncIterator]()
      await numbers.next()
      void numbers.next().catch(() => player)
    },
    ends: true,
  },
  'an event target': {
    use: async (remote, player) => {
      player.events = remote.events
      remote.events.addEventListener('change', () => player)
      await remote.ping()
    },
  },
  'an identity': { use: (remote, player, { identity }) => remote.watch(identity(() => player)) },
  'a promise that never settles': {
    use: async (remote, player) => { player.given = await remote.promise(); void (player.given as { never: Promise<void> }).never.then(() => player) },
    keptBy: PORT_KEEPERS,
  },
  'a signal the worker listens to': {
    use: async (remote, player) => {
      const controller = new AbortController()
      player.controller = controller
      controller.signal.addEventListener('abort', () => player)
      void remote.wait(controller.signal).catch(() => player)
      await remote.ping()
    },
    ends: true,
  },
}

const worker = (osra: string) => `
  const never = () => new Promise(() => {})
  const kept = []
  import('${osra}').then(({ expose }) => expose({
    ping: async () => {},
    watch: async callback => { kept.push(callback) },
    never,
    numbers: async () => (async function* () { yield 1; await never() })(),
    promise: async () => ({ never: never() }),
    wait: async signal => { kept.push(signal); await never() },
    events: new EventTarget(),
  }, { transport: globalThis }))`

const base = process.env.OSRA_TEST_URL ?? 'http://localhost:3000'

/** Whether all is gone once `use` has run in a page of its own and nobody holds anything any more. */
const isFreed = async (page: import('@playwright/test').Page, use?: string, ends = false) => {
  await page.goto(base)
  await page.evaluate(async ({ osraUrl, source, use, ends }) => {
    const start = async () => {
      const player: Record<string, unknown> = {}
      if (use === undefined) {
        // an ordinary cycle through a DOM object
        const target = new EventTarget()
        player.target = target
        target.addEventListener('change', () => player)
        return [player]
      }
      const osra = await import(osraUrl)
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
      const stopped = new Worker(url, { type: 'module' })
      const connection = new AbortController()
      const remote = await osra.expose({}, { transport: stopped, unregisterSignal: connection.signal })
      player.remote = remote
      await new Function(`return ${use}`)()(remote, player, osra)
      if (ends) connection.abort()
      stopped.terminate()
      URL.revokeObjectURL(url)
      return [player, stopped]
    }
    Object.assign(globalThis, { kept: (await start()).map(each => new WeakRef(each)) })
  }, { osraUrl: `${base}/build/index.js`, source: worker(`${base}/build/index.js`), use, ends })
  for (let i = 0; i < 12; i++) {
    await page.requestGC()
    await page.waitForTimeout(50)
  }
  return page.evaluate(() => (globalThis as unknown as { kept: WeakRef<object>[] }).kept.every(each => each.deref() === undefined))
}

test.describe('StoppedWorker', () => {
  test.beforeEach(() => { test.setTimeout(30_000) })

  test('the control: a cycle that every browser frees', async ({ page }) => {
    expect(await isFreed(page)).toBe(true)
  })

  for (const [name, { use, ends, keptBy }] of Object.entries(cases)) {
    test(`${name} does not keep it${ends ? ' once the connection is ended' : ''}`, async ({ page, browserName }) => {
      test.skip(keptBy?.includes(browserName) ?? false, 'the browser keeps the port itself')
      expect(await isFreed(page, use.toString(), ends)).toBe(true)
    })
  }
})
