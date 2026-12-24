import type { Message } from '../../src/types'
import type { MessageContext } from '../../src/utils/transport'

export const makeJsonEmitter =
  (port: MessagePort) =>
    (osraMessage: Message, _?: Transferable[]) =>
      port.postMessage(JSON.stringify(osraMessage))

export const makeJsonReceiver =
  (port: MessagePort) =>
    (callback: (message: Message, ctx: MessageContext) => void) => {
      port.start()
      port.addEventListener(
        'message',
        event => callback(JSON.parse(event.data as string) as Message, {}),
      )
    }

export const makeJsonTransport = (port: MessagePort) => ({
  isJson: true as const,
  emit: makeJsonEmitter(port),
  receive: makeJsonReceiver(port),
})

/** What a promise came to: its value, the message of its error, or `waits`. */
export const outcome = (promise: Promise<unknown>, patience = 1_000): Promise<unknown> => Promise.race([
  promise.catch((error: Error) => error.message),
  new Promise(resolve => setTimeout(resolve, patience, 'waits')),
])

// One collection of garbage: index.spec.ts asks the browser for it, node/run.ts has node's own
declare const __osraCollect: () => Promise<void>

/** Collects garbage until `done`. Without it ten times, for what has to stay or cannot be seen to go. */
export const collect = async (done?: () => boolean) => {
  for (let i = 0; i < (done ? 100 : 10) && !done?.(); i++) {
    // a WeakRef that was looked at holds its object until the task ends, and a FinalizationRegistry calls back in one of its own
    await new Promise(resolve => setTimeout(resolve, 50))
    await __osraCollect()
  }
}

/** Hex of a byte view. `Uint8Array.prototype.toHex` is not in node 22 or 24, which the node runner
 *  also targets, so the tests spell it out. */
export const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')

/** Delivers in posting order as a task, the way a real channel does. The payload is already
 *  serialized by the caller, so the MessageChannel in here only schedules. */
const makeTaskQueue = (deliver: (message: unknown) => void) => {
  const { port1, port2 } = new MessageChannel()
  // node keeps a process alive on a started port; the DOM lib does not know unref()
  for (const port of [port1, port2]) (port as unknown as { unref?: () => void }).unref?.()
  port2.addEventListener('message', event => deliver((event as MessageEvent).data))
  port2.start()
  return (message: unknown) => port1.postMessage(message)
}

/** Every plain object anywhere in `value` that has `key` as an own property. Buffers and views are
 *  leaves, so a wire log can be searched for `{ arrayBuffer }` and `{ base64Buffer }` boxes. */
export const findWithKey = (value: unknown, key: string, found: Record<string, unknown>[] = []): Record<string, unknown>[] => {
  if (!value || typeof value !== 'object') return found
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return found
  if (Array.isArray(value)) {
    for (const item of value) findWithKey(item, key, found)
    return found
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return found
  if (Object.hasOwn(value, key)) found.push(value as Record<string, unknown>)
  for (const item of Object.values(value)) findWithKey(item, key, found)
  return found
}

type TransportListener = (message: Message, ctx: MessageContext) => void

const cloneOnlyEmitter = (deliver: (message: Message) => void, wire?: unknown[]) => {
  const post = makeTaskQueue(message => deliver(message as Message))
  return (message: Message, transferables?: Transferable[]) => {
    if (transferables?.length) throw new Error('a transport with canTransfer: false was handed a transfer list')
    const cloned = structuredClone(message)
    wire?.push(cloned)
    post(cloned)
  }
}

/** A structured-clone channel with NO transfer list, as a BroadcastChannel or a structured-clone
 *  WebExtension port is: `structuredClone(message)` throws DataCloneError on a MessagePort or a
 *  stream, which is what a transport that wrongly tried to transfer would hit. `wire` holds every
 *  message as it crossed. */
export const makeCloneOnlyPair = () => {
  const wire: unknown[] = []
  const listeners: Record<'a' | 'b', TransportListener[]> = { a: [], b: [] }
  const side = (self: 'a' | 'b', other: 'a' | 'b') => ({
    isJson: false as const,
    canTransfer: false as const,
    emit: cloneOnlyEmitter(message => { for (const listener of listeners[other]) listener(message, {}) }, wire),
    receive: (listener: TransportListener) => { listeners[self].push(listener) },
  })
  return { a: side('a', 'b'), b: side('b', 'a'), wire }
}

/** The same channel as one loopback object, with the browser suite's `window` semantics: every
 *  `expose()` on it hears every message, its own included. */
export const makeCloneOnlyLoopback = () => {
  const listeners: TransportListener[] = []
  return {
    isJson: false as const,
    canTransfer: false as const,
    emit: cloneOnlyEmitter(message => { for (const listener of listeners) listener(message, {}) }),
    receive: (listener: TransportListener) => { listeners.push(listener) },
  }
}

type MockEvent = {
  addListener: (listener: (...args: any[]) => void) => void
  removeListener: (listener: (...args: any[]) => void) => void
  hasListener: (listener: (...args: any[]) => void) => boolean
}

export type MockWebExtPort = {
  name: string
  disconnect: () => void
  postMessage: (message: unknown) => void
  onMessage: MockEvent
  onDisconnect: MockEvent
}

/** How the mock port serializes, after the three things a runtime.Port does in the field:
 *  - `clone`: structured clone with no transfer list (Firefox, Chrome 148+ with the manifest key)
 *  - `json`: JSON, which turns an ArrayBuffer into `{}` (Chromium by default)
 *  - `strictJson`: JSON that throws on a value JSON cannot hold, instead of coercing it */
export type MockPortMode = 'clone' | 'json' | 'strictJson'

const mockSerialize = (mode: MockPortMode, message: unknown): unknown => {
  if (mode === 'clone') return structuredClone(message)
  if (mode === 'strictJson') {
    JSON.stringify(message, (_key, value) => {
      if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
        throw new TypeError('Could not serialize message.')
      }
      return value
    })
  }
  return JSON.parse(JSON.stringify(message))
}

const makeMockEvent = () => {
  const listeners = new Set<(...args: any[]) => void>()
  const event: MockEvent = {
    addListener: listener => { listeners.add(listener) },
    removeListener: listener => { listeners.delete(listener) },
    hasListener: listener => listeners.has(listener),
  }
  return { event, listeners }
}

/** One end of a mock runtime.Port. `peers` are the ports its messages reach: one for an ordinary
 *  pair, several for a hub. `sent` holds what this end put on the wire, after serialization. */
const makeMockPortEnd = (name: string, mode: MockPortMode, wire: unknown[]) => {
  const onMessage = makeMockEvent()
  const onDisconnect = makeMockEvent()
  const sent: unknown[] = []
  const peers: { receive: (message: unknown) => void }[] = []
  const port: MockWebExtPort = {
    name,
    disconnect: () => {},
    postMessage: (message) => {
      const serialized = mockSerialize(mode, message)
      sent.push(serialized)
      wire.push(serialized)
      for (const peer of peers) peer.receive(serialized)
    },
    onMessage: onMessage.event,
    onDisconnect: onDisconnect.event,
  }
  const receive = makeTaskQueue(message => { for (const listener of Array.from(onMessage.listeners)) listener(message, port) })
  return { port, sent, peers, receive }
}

export const makeMockWebExtPortPair = (mode: MockPortMode) => {
  const wire: unknown[] = []
  const a = makeMockPortEnd('mock-a', mode, wire)
  const b = makeMockPortEnd('mock-b', mode, wire)
  a.peers.push(b)
  b.peers.push(a)
  return { a: a.port, b: b.port, sentByA: a.sent, sentByB: b.sent, wire }
}

/** One server port heard by every client, each client heard by the server only: what a shared
 *  channel looks like to a server that answers several realms over one transport. */
export const makeMockWebExtPortHub = (mode: MockPortMode, clientCount: number) => {
  const wire: unknown[] = []
  const server = makeMockPortEnd('mock-server', mode, wire)
  const clients = Array.from({ length: clientCount }, (_, i) => makeMockPortEnd(`mock-client-${i}`, mode, wire))
  for (const client of clients) {
    server.peers.push(client)
    client.peers.push(server)
  }
  return { server: server.port, clients: clients.map(client => client.port), sentByClients: clients.map(client => client.sent), sentByServer: server.sent, wire }
}
