import { expect } from 'chai'

import { expose } from '../../src/index'

/** Channels that settle as soon as they have been sent, across a real worker boundary: a signal aborted right after the call, a
 *  promise that is resolved already.
 *
 *  Firefox loses what was posted on a MessagePort before its other end went to a worker when the sender closes soon after (measured
 *  2026-09-03, Playwright's Firefox 1532; Chromium and WebKit deliver it). So a port has to leave before anything is posted on it: when a
 *  message leaves only a step after it was posted, every test here hangs in Firefox. */

const osraUrl = () => new URL('/build/index.js', location.href).href

const withWorker = async <T>(source: string, run: (worker: Worker) => Promise<T>): Promise<T> => {
  const url = URL.createObjectURL(new Blob([source], { type: 'application/javascript' }))
  const worker = new Worker(url, { type: 'module' })
  try {
    return await run(worker)
  } finally {
    worker.terminate()
    URL.revokeObjectURL(url)
  }
}

const DEADLINE_MS = 2_000
const settled = <T>(p: Promise<T>) =>
  Promise.race([
    p.then(v => `resolved:${String(v)}`, (e: unknown) => `rejected:${(e as Error)?.message ?? String(e)}`),
    new Promise<string>(r => setTimeout(() => r('timeout'), DEADLINE_MS)),
  ])

type WorkerApi = {
  wait: (ms: number, signal: AbortSignal) => Promise<string>
  awaitArg: (p: Promise<number>) => Promise<number>
  returnResolved: () => Promise<{ p: Promise<number> }>
}

const workerSource = () => `
  import('${osraUrl()}').then(({ expose }) => {
    expose({
      wait: (ms, signal) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve('finished'), ms)
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) })
      }),
      awaitArg: async (p) => await p,
      returnResolved: async () => ({ p: Promise.resolve(42) }),
    }, { transport: globalThis })
  })
`

export const abortInTheSameTickReachesTheWorker = () =>
  withWorker(workerSource(), async worker => {
    const { wait } = await expose<WorkerApi>({}, { transport: worker })
    const controller = new AbortController()
    const pending = wait(DEADLINE_MS * 5, controller.signal)
    controller.abort(new Error('changed my mind'))
    expect(await settled(pending)).to.equal('rejected:changed my mind')
  })

export const resolvedPromiseArgumentSettlesInTheWorker = () =>
  withWorker(workerSource(), async worker => {
    const { awaitArg } = await expose<WorkerApi>({}, { transport: worker })
    expect(await settled(awaitArg(Promise.resolve(7)))).to.equal('resolved:7')
  })

export const resolvedPromiseInAReturnValueSettles = () =>
  withWorker(workerSource(), async worker => {
    const { returnResolved } = await expose<WorkerApi>({}, { transport: worker })
    const { p } = await returnResolved()
    expect(await settled(p)).to.equal('resolved:42')
  })
