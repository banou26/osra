import { expect, test } from '@playwright/test'

/** A page often keeps nothing of a worker but the answer it waits for. Firefox collects a worker that nobody holds, and does
 *  not see that one is busy while it compiles wasm (measured 2026-12-23, Firefox 146). So osra has to hold it for as long as
 *  an answer is open. */

// compiles a module of 300 functions again and again, for longer than the first collections take
const work = `
  const leb = n => n < 128 ? [n] : [n & 127 | 128, ...leb(n >> 7)]
  const section = (id, bytes) => [id, ...leb(bytes.length), ...bytes]
  const body = [0, ...Array(1000).fill([0x41, 1, 0x1a]).flat(), 0x0b]
  const module = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [1, 0x60, 0, 0]),
    ...section(3, [...leb(300), ...Array(300).fill(0)]),
    ...section(10, [...leb(300), ...Array(300).fill([...leb(body.length), ...body]).flat()]),
  ])
  const work = async () => {
    for (const end = Date.now() + 1500; Date.now() < end;) await WebAssembly.compile(module)
    return 'arrived'
  }`

// JSON over a worker, where a promise has no port of its own that the browser holds
const jsonOver = (end: string) => `{
  isJson: true,
  emit: message => { ${end}.postMessage(message) },
  receive: listener => { ${end}.addEventListener('message', ({ data }) => { listener(data, {}) }) },
}`

const worker = (osra: string, json: boolean) => `${work}
  import('${osra}').then(({ expose }) => expose({
    call: work,
    promise: async () => ({ later: work() }),
    numbers: async () => (async function* () { yield await work() })(),
  }, { transport: ${json ? jsonOver('globalThis') : 'globalThis'} }))`

type Remote = Record<string, any>
type Case = { use: (remote: Remote) => Promise<unknown>, json?: true }

const promise = async (remote: Remote) => (await remote.promise()).later
const cases: Record<string, Case> = {
  'a call': { use: remote => remote.call() },
  'a promise in an answer': { use: promise },
  'a promise in an answer, over JSON': { use: promise, json: true },
  'a step of an iterator': { use: async remote => (await (await remote.numbers())[Symbol.asyncIterator]().next()).value },
}

const base = process.env.OSRA_TEST_URL ?? 'http://localhost:3000'

/** What arrived once the work is done, with collections all the while. The page keeps nothing but the promise. */
const answer = async (page: import('@playwright/test').Page, source: string, { use, json }: Partial<Case> = {}) => {
  await page.goto(base)
  await page.evaluate(({ osraUrl, source, use, transport }) => {
    const start = async () => {
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
      const unheld = new Worker(url, { type: 'module' })
      if (!use) return new Promise(resolve => { unheld.addEventListener('message', ({ data }) => { resolve(data) }) })
      const osra = await import(osraUrl)
      return new Function(`return ${use}`)()(await osra.expose({}, { transport: new Function('unheld', `return ${transport}`)(unheld) }))
    }
    void start().then((value) => { Object.assign(globalThis, { value }) })
  }, { osraUrl: `${base}/build/index.js`, source, use: use?.toString(), transport: json ? jsonOver('unheld') : 'unheld' })
  let value: unknown
  for (let i = 0; i < 40 && value === undefined; i++) {
    await page.requestGC()
    await page.waitForTimeout(100)
    value = await page.evaluate(() => (globalThis as { value?: unknown }).value)
  }
  return value
}

test.describe('UnheldWorker', () => {
  test.beforeEach(() => { test.setTimeout(30_000) })

  // once this fails, Firefox holds such a worker itself
  test('the control: without osra Firefox alone loses the answer', async ({ page, browserName }) => {
    const value = await answer(page, `${work}\nvoid work().then(value => { postMessage(value) })`)
    expect(value).toBe(browserName === 'firefox' ? undefined : 'arrived')
  })

  for (const [name, each] of Object.entries(cases)) {
    test(`${name} arrives`, async ({ page }) => {
      expect(await answer(page, worker(`${base}/build/index.js`, each.json ?? false), each)).toBe('arrived')
    })
  }
})
