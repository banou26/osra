import type { Transport } from '../../src'

import { expose, transfer } from '../../src/index'

export const DEFAULT_ITERATIONS = 100000

export const functionCallsNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const value = async (data: { foo: number }, bar: string) => data.foo + bar.length
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  for (let i = 0; i < iterations; i++) {
    await remote({ foo: 1 }, 'test')
  }
}

export const callbacksNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const value = async () => async () => 1
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  for (let i = 0; i < iterations; i++) {
    const callback = await remote()
    await callback()
  }
}

export const callbackAsArgNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const value = async (callback: () => number) => callback()
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  for (let i = 0; i < iterations; i++) {
    await remote(() => 42)
  }
}

export const promiseValuesNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const value = async (n: number) => ({ inner: Promise.resolve(n) })
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  for (let i = 0; i < iterations; i++) {
    const { inner } = await remote(i)
    await inner
  }
}

export const objectMethodsNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const value = {
    add: async (a: number, b: number) => a + b,
    multiply: async (a: number, b: number) => a * b
  }
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  for (let i = 0; i < iterations; i++) {
    await remote.add(1, 2)
    await remote.multiply(3, 4)
  }
}

export const largeDataTransferNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const value = async (data: Uint8Array) => data.length
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  for (let i = 0; i < iterations; i++) {
    const largeBuffer = new Uint8Array(100 * 1024)
    await remote(transfer(largeBuffer))
  }
}

export const rapidConnectionNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const value = async () => 'connected'
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  for (let i = 0; i < iterations; i++) {
    await remote()
  }
}

export const errorHandlingNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const value = async (shouldThrow: boolean) => {
    if (shouldThrow) throw new Error('Test error')
    return 'success'
  }
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  for (let i = 0; i < iterations; i++) {
    await remote(false)
    try { await remote(true) } catch { }
  }
}

export const unsendableArgsNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const value = async (data: unknown) => data
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  const circular: Record<string, unknown> = {}
  circular.self = circular
  let rejected = 0
  for (let i = 0; i < iterations; i++) {
    await remote(circular as never).catch(() => { rejected++ })
  }
  if (rejected !== iterations) throw new Error(`${iterations - rejected} calls with a circular argument did not reject`)
}

export const nestedCallbacksNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const value = async (callback: (innerCb: () => number) => number) => callback(() => 42)
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  for (let i = 0; i < iterations; i++) {
    await remote((innerCb) => innerCb() * 2)
  }
}

// each iteration fires 5 concurrent calls, so scale iterations down to match the per-call workload
const CONCURRENT_CALL_FAN_OUT = 5
export const concurrentCallsNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const value = async (id: number) => id * 2
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  const adjusted = Math.ceil(iterations / CONCURRENT_CALL_FAN_OUT)
  for (let i = 0; i < adjusted; i++) {
    await Promise.all([remote(1), remote(2), remote(3), remote(4), remote(5)])
  }
}

export const mapRoundTripNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const value = async (m: Map<string, number>) => m.size
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  for (let i = 0; i < iterations; i++) {
    await remote(new Map([['a', 1], ['b', 2], ['c', 3]]))
  }
}

export const setRoundTripNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const value = async (s: Set<number>) => s.size
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  for (let i = 0; i < iterations; i++) {
    await remote(new Set([1, 2, 3, 4, 5]))
  }
}

export const bigIntRoundTripNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const value = async (n: bigint) => n + 1n
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  for (let i = 0; i < iterations; i++) {
    await remote(BigInt(i))
  }
}

export const eventTargetDispatchNoLeak = async (transport: Transport, iterations = DEFAULT_ITERATIONS) => {
  const et = new EventTarget()
  const value = {
    et,
    fire: async () => { et.dispatchEvent(new CustomEvent('tick', { detail: 1 })) },
  }
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  remote.et.addEventListener('tick', () => {})
  await new Promise(r => setTimeout(r, 50))
  for (let i = 0; i < iterations; i++) {
    await remote.fire()
  }
}

export const baseMemory = {
  DEFAULT_ITERATIONS,
  functionCallsNoLeak,
  callbacksNoLeak,
  callbackAsArgNoLeak,
  promiseValuesNoLeak,
  objectMethodsNoLeak,
  largeDataTransferNoLeak,
  rapidConnectionNoLeak,
  errorHandlingNoLeak,
  unsendableArgsNoLeak,
  nestedCallbacksNoLeak,
  concurrentCallsNoLeak,
  mapRoundTripNoLeak,
  setRoundTripNoLeak,
  bigIntRoundTripNoLeak,
  eventTargetDispatchNoLeak,
}
