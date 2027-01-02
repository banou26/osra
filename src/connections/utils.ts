import type {
  Message, MessageVariant, Uuid,
  Capable, MessageEventMap, MessageEventTarget
} from '../types.js'
import type { DefaultRevivableModules, RevivableModule } from '../revivables/index.js'
import type { Context, Transport } from '../utils/transport.js'
import type { ConnectionContext } from './index.js'
import type { TypedEventTarget } from '../utils/typed-event-target.js'

import { defaultRevivableModules } from '../revivables/index.js'
import {
  isJsonOnlyTransport, isCustomTransport,
  isNonTransferablePlatformTransport, isWebExtensionTransport,
} from '../utils/type-guards.js'

type TransportFields = { isJson?: boolean, rawBuffers?: boolean, canTransfer?: boolean, emit?: unknown, receive?: unknown }

// never read a field off a bare platform transport: a cross-origin window throws on property access
const transportFields = (transport: Transport): TransportFields =>
  isCustomTransport(transport)
    ? transport as TransportFields
    : { emit: transport, receive: transport }

export const normalizeTransport = (transport: Transport): Transport => {
  const { emit, receive, isJson: explicitIsJson, rawBuffers, canTransfer: explicitCanTransfer } = transportFields(transport)
  // probe the embedded platform transports, not the wrapper: a custom { emit: webSocket } is JSON-only even though the wrapper is not
  const isJson =
    explicitIsJson
    ?? ((emit !== undefined && isJsonOnlyTransport(emit))
      || (receive !== undefined && isJsonOnlyTransport(receive)))
  const canTransfer =
    !isJson
    && explicitCanTransfer !== false
    && !isNonTransferablePlatformTransport(emit)
    && !isNonTransferablePlatformTransport(receive)
  return {
    isJson,
    canTransfer,
    ...(rawBuffers ? { rawBuffers } : {}),
    ...(emit !== undefined ? { emit } : {}),
    ...(receive !== undefined ? { receive } : {}),
  } as Transport
}

/** Per-connection upgrade onto structured clone with no transfer list, preserving `emit`/`receive`
 *  without spreading a platform transport instance directly. */
export const withBinaryNoTransfer = (transport: Transport): Transport => {
  const { emit, receive } = transportFields(transport)
  return {
    isJson: false,
    canTransfer: false,
    ...(emit !== undefined ? { emit } : {}),
    ...(receive !== undefined ? { receive } : {}),
  } as Transport
}

/** How a connection over this transport settles between JSON and structured clone.
 *
 *  A WebExtension port or runtime serializes with structured clone on Firefox, and on Chrome 148+
 *  and Safari with `"message_serialization": "structured_clone"` in the manifest, and with JSON
 *  everywhere else. Nothing on the object says which, so both ends put a one-byte ArrayBuffer in
 *  their `announce` and look at what arrives: JSON turns it into `{}`.
 *
 *  - `canAutoProbeBinary`: `isJson` was left unset on a WebExtension transport, so this side starts
 *    on JSON and moves a connection to structured clone when its peer's probe arrives intact.
 *  - `shouldAttachBinaryProbe`: this side sends the probe. Also true for an explicit
 *    `isJson: false` over a WebExtension transport, which is already on structured clone and says
 *    so, so that a probing peer joins it.
 *
 *  An explicit `isJson` is never overridden, and a WebSocket is never probed. */
export const binaryNegotiation = (raw: Transport, normalized: Transport) => {
  const { emit, receive, isJson: explicitIsJson } = transportFields(raw)
  const isWebExtension = isWebExtensionTransport(emit) || isWebExtensionTransport(receive)
  const canAutoProbeBinary = isWebExtension && explicitIsJson === undefined
  return {
    canAutoProbeBinary,
    shouldAttachBinaryProbe: canAutoProbeBinary || (isWebExtension && !isJsonOnlyTransport(normalized)),
  }
}

/** Resolves the final revivable module list. The user supplies a function
 *  that takes the defaults and returns whatever ordering/composition they
 *  want - add modules, drop defaults, reorder, override per-type. When
 *  omitted, the defaults are used as-is. */
export const mergeRevivableModules = <
  TModules extends readonly RevivableModule[] = DefaultRevivableModules
>(
  configure: ((defaults: DefaultRevivableModules) => TModules) | undefined,
): TModules =>
  configure
    // a copy, so that a module added to it in place is added for this connection alone
    ? configure([...defaultRevivableModules] as unknown as DefaultRevivableModules)
    : defaultRevivableModules as unknown as TModules

export type ProtocolEventMap<
  TModules extends readonly RevivableModule[] = DefaultRevivableModules
> = {
  // `peer` MUST stay a thunk: eager building runs the caller's context builder on every RPC frame and stream chunk instead of once per connection
  message: CustomEvent<{ message: Message<TModules>, peer: () => Context }>
}

export type ProtocolEventTarget<
  TModules extends readonly RevivableModule[] = DefaultRevivableModules
> = TypedEventTarget<ProtocolEventMap<TModules>>

export type ProtocolContext<
  TModules extends readonly RevivableModule[] = DefaultRevivableModules
> = {
  transport: Transport
  /** The exposed value for ONE peer. A factory rather than a value so a server can answer each realm
   *  differently (scoped resolvers per origin) instead of sharing one object across every connection. */
  valueFor: (peer: Context) => Capable<TModules>
  revivableModules: TModules
  connectionContexts: Map<string, ConnectionContext<TModules>>
  /** Peers this side sent a `close`, since it refused them or ended the connection. A targeted announce of theirs may still be on its
   *  way, and answering it would start a round that is refused again, without end. So only a lone announce of either side starts one. */
  dismissedPeers: Set<string>
  getUuid: () => Uuid
  presetRemoteUuid?: Uuid
  /** See `binaryNegotiation`. */
  canAutoProbeBinary: boolean
  shouldAttachBinaryProbe: boolean
  /** targetOrigin overrides the configured origin for this one send - only
   *  the unsolicited announce beacon broadcasts with '*'. */
  sendMessage: (message: MessageVariant, targetOrigin?: string) => void
  protocolEventTarget: ProtocolEventTarget<TModules>
  rejectRemoteValue: (error: unknown) => void
  /** reports an established connection: settles the first-connection promise and feeds iteration, so
   *  a caller sees every realm rather than only the one that happened to connect first */
  addConnection: (ctx: Context, value: Capable<TModules>) => void
  /** tears down one connection: close to the peer, teardown locally, drop it from tracking. Named by its event target too, since a
   *  peer can come back under its uuid, and an `abort()` kept from before is not meant for that connection */
  abortConnection: (remoteUuid: Uuid, eventTarget: MessageEventTarget<TModules>) => void
  createConnectionEventTarget: () => TypedEventTarget<MessageEventMap<TModules>>
  unregisterSignal?: AbortSignal
}

export type StartConnectionsOptions<
  TModules extends readonly RevivableModule[] = DefaultRevivableModules
> = {
  transport: Transport
  name?: string
  remoteName?: string
  key?: string
  origin?: string
  unregisterSignal?: AbortSignal
  /** Configure the revivable module list. Receives the defaults and
   *  returns the final ordered list - add modules, drop defaults, reorder,
   *  or override per-type as needed. */
  revivableModules?: (defaults: DefaultRevivableModules) => TModules
  uuid?: Uuid
  remoteUuid?: Uuid
  /** Decides what one connection resolves to, for the await and for iteration alike. Omit it and that
   *  is the peer's value, which is what `expose` has always given back:
   *
   *  ```ts
   *  const remote = await expose(api, { transport })
   *
   *  const { value, context } = await expose(api, {
   *    transport,
   *    connection: ({ value, context }) => ({ value, context }),
   *  })
   *
   *  for await (const origin of expose(api, {
   *    transport,
   *    connection: ({ context }) => context.origin,
   *  })) { }
   *  ```
   *
   *  It runs per connection, on this side, after the handshake. It cannot change what is sent, and
   *  nothing it returns crosses the wire. */
  connection?: (connected: Connected<unknown>) => unknown
}

/** An established connection: the value that realm exposed, and what this side knows about the realm
 *  it came from. `context` is whatever the transport observed, plus an `abort` that drops this one
 *  peer. Anything derived from it is the caller's to compute, in the value factory or in
 *  `connection:`, rather than something to declare up front. */
export type Connected<TValue> = {
  value: TValue
  context: Context
}

/** The result of `expose`. Awaiting it gives the first peer, iterating it gives every peer as it
 *  connects, and both hand back the same thing: one shape, read once or read repeatedly.
 *
 *  What that shape IS comes from the `connection:` option. Without one it is the peer's value, which
 *  is what `expose` has always resolved to. With one it is whatever that function returns. */
export type Exposed<TResult> = Promise<TResult> & AsyncIterable<TResult>

export type ConnectionQueue<TRemote> = {
  push: (connection: Connected<TRemote>) => void
  close: () => void
  iterate: () => AsyncIterableIterator<Connected<TRemote>>
}

// bounds what a consumer that never iterates retains: each buffered connection pins a Remote proxy and a window or MessagePort
/** Multicast: every iterator sees every peer, rather than several loops sharing one cursor and each
 *  taking a slice. Two loops watching one server both mean "tell me about every peer", and a shared
 *  cursor makes whichever one happens to be waiting eat the peer the other was waiting for. */
/** Until someone asks to iterate, a connection is buffered only up to this many. Every consumer that
 *  just awaits the first connection would otherwise retain every later one for the transport's life,
 *  each pinning a Remote proxy and a window or MessagePort. Buffering a few keeps the ordinary
 *  "expose now, iterate on the next tick" case lossless; a consumer that never iterates cannot leak. */
const PRE_ITERATION_BUFFER = 32

/** @internal protocol plumbing, not part of the public api */
export const createConnectionQueue = <TRemote>(): ConnectionQueue<TRemote> => {
  type Result = IteratorResult<Connected<TRemote>>
  type Subscriber = { buffered: Connected<TRemote>[], wake?: (result: Result) => void }
  // copied into each new iterator, never drained: draining would let whichever loop iterated first decide what the others never see
  const early: Connected<TRemote>[] = []
  const subscribers = new Set<Subscriber>()
  let closed = false
  const done = () => ({ value: undefined as never, done: true as const })
  return {
    push: (connection) => {
      if (closed) return
      if (subscribers.size === 0) {
        early.push(connection)
        if (early.length > PRE_ITERATION_BUFFER) early.shift()
        return
      }
      for (const subscriber of subscribers) {
        const wake = subscriber.wake
        if (wake) { subscriber.wake = undefined; wake({ value: connection, done: false }); continue }
        subscriber.buffered.push(connection)
      }
    },
    close: () => {
      closed = true
      for (const subscriber of subscribers) {
        const wake = subscriber.wake
        subscriber.wake = undefined
        wake?.(done())
      }
    },
    iterate: () => {
      // per iterator, not shared: a waiter left behind by an abandoned iterator would swallow the next connection
      const subscriber: Subscriber = { buffered: [...early] }
      subscribers.add(subscriber)
      let finished = false
      return {
        [Symbol.asyncIterator]() { return this },
        next: () => {
          if (finished) return Promise.resolve(done())
          const next = subscriber.buffered.shift()
          if (next) return Promise.resolve({ value: next, done: false as const })
          if (closed) return Promise.resolve(done())
          return new Promise<Result>((resolve) => { subscriber.wake = resolve })
        },
        return: () => {
          finished = true
          subscribers.delete(subscriber)
          const wake = subscriber.wake
          subscriber.wake = undefined
          wake?.(done())
          return Promise.resolve(done())
        },
      }
    },
  }
}

/** The awaited-and-iterable result, with every connection passed through `select` first. The promise
 *  is DERIVED from the first-connection promise, so it needs its own no-op catch: a fire-and-forget
 *  `expose(...)` handles the original, and an unhandled derived rejection would still reach the
 *  console. */
/** @internal not part of the public api */
export const asExposed = <T, TResult>(
  first: Promise<Connected<T>>,
  queue: ConnectionQueue<T>,
  select: (connected: Connected<T>) => TResult,
): Exposed<TResult> => {
  const result = first.then(select)
  // `result` is derived, so it needs its own no-op catch even when the caller handles the original
  result.catch(() => {})
  // do not replace with an async generator: one suspended at `await` defers `return()` until that await settles, so abandonment would hang
  const iterate = (): AsyncIterableIterator<TResult> => {
    const inner = queue.iterate()
    return {
      [Symbol.asyncIterator]() { return this },
      next: () =>
        inner.next().then(step =>
          step.done
            ? { value: undefined as never, done: true as const }
            : { value: select(step.value), done: false as const }),
      return: () =>
        inner.return?.() as Promise<IteratorResult<TResult>>
        ?? Promise.resolve({ value: undefined as never, done: true as const }),
    }
  }
  return Object.assign(result, { [Symbol.asyncIterator]: iterate }) as Exposed<TResult>
}

/** An exposed value can itself be a function - osra exposes functions as endpoints - so a bare
 *  `typeof value === 'function'` cannot tell a per-peer factory from a plain function value. The
 *  marker makes the intent explicit and unambiguous. */
/** @internal */
export const CONTEXT = Symbol.for('osra.context')

export type Contextual<TValue> = {
  [CONTEXT]: (ctx: Context) => TValue
}

/** Build the exposed value once per connection, from that connection's context, rather than sharing
 *  one value across every realm that connects. It runs BEFORE the value is boxed and sent, which is
 *  what lets one server answer each realm differently:
 *
 *  ```ts
 *  expose(context(({ origin }) => resolvers(idFor(origin))), { transport })
 *  ```
 *
 *  A wrapper rather than "pass a function", because osra exposes functions as endpoints, so a bare
 *  `typeof value === 'function'` cannot tell a per-peer factory from a plain function value.
 *
 *  What the read side needs is not declared here: `connection:` sees the same context and derives its
 *  own. */
export const context = <TValue,>(make: (ctx: Context) => TValue): Contextual<TValue> =>
  ({ [CONTEXT]: make })

/** @internal */
export const isContextual = <TValue,>(value: unknown): value is Contextual<TValue> =>
  typeof value === 'object' && value !== null && CONTEXT in value
