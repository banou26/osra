import type { Transport } from '../../src'
import type { Message } from '../../src/types'
import type { MessageContext } from '../../src/utils/transport'

import { cborTransport } from '../../src'
import { makeCloneOnlyLoopback } from './utils'

export type TransportName = 'Web' | 'JSON' | 'CBOR' | 'CloneOnly'

export type TransportEntry = {
  readonly name: TransportName
  readonly factory: () => Transport
  /** Iteration count for memory leak tests on this transport. */
  readonly memoryIterations: number
  /** Allowed heap growth (bytes) before a memory test fails. */
  readonly memoryThreshold: number
}

const jsonLoopback = (): Transport => ({
  isJson: true,
  receive: (listener: (message: Message, ctx: MessageContext) => void) => {
    window.addEventListener('message', event => {
      listener(JSON.parse((event as MessageEvent).data as string) as Message, {})
    })
  },
  emit: (message: Message) => {
    window.postMessage(JSON.stringify(message))
  },
})

const cborLoopback = (): Transport => cborTransport({
  emit: bytes => window.postMessage(bytes),
  receive: listener => {
    window.addEventListener('message', event => listener((event as MessageEvent).data as Uint8Array))
  },
})

// surface the bundle exposes on globalThis for the Playwright runner to call via page.evaluate
export type OsraRunner = {
  transport: (group: string, name: string, transportName: TransportName) => Promise<void>
  memory: (name: string, transportName: TransportName) => Promise<void>
  standalone: (group: string, name: string) => Promise<void>
  gc: (name: string, transportName: TransportName) => Promise<void>
}

export const transports: readonly TransportEntry[] = [
  {
    name: 'Web',
    factory: () => window,
    memoryIterations: 100_000,
    memoryThreshold: 1_000_000,
  },
  {
    name: 'JSON',
    factory: jsonLoopback,
    memoryIterations: 2_500,
    // baseline growth sits near 1.25 MB for the heaviest test, so leave headroom
    memoryThreshold: 1_600_000,
  },
  {
    name: 'CBOR',
    factory: cborLoopback,
    memoryIterations: 2_500,
    memoryThreshold: 1_600_000,
  },
  // structured clone with no transfer list: what a structured-clone WebExtension port gives a connection
  {
    name: 'CloneOnly',
    factory: makeCloneOnlyLoopback,
    memoryIterations: 20_000,
    memoryThreshold: 1_600_000,
  },
]
