import type { Capable, StructurableTransferable, Uuid } from '../types.js'
import type { TypedMessageChannel, TypedMessagePort } from '../utils/typed-message-channel.js'
import type { RevivableContext, BoxBase as BoxBaseType } from './utils.js'
import type { UnderlyingType } from '../utils/type.js'
import type {
  BadFieldValue, BadFieldPath, BadFieldParent,
  ErrorMessage, BadValue, Path, ParentObject
} from '../utils/capable-check.js'

import { BoxBase } from './utils.js'
import { recursiveRevive } from './index.js'
import { boxMessage, onBoxWalkSettled } from './walk.js'
import { getTransferableObjects } from '../utils/transferable.js'
import { canTransferTransport } from '../utils/type-guards.js'
import { EventChannel, EventPort } from '../utils/event-channel.js'
import { trackGc } from '../utils/gc-tracker.js'
import { isTornDown, onTeardown } from '../utils/teardown.js'

export const type = 'messagePort' as const

/** Never claims a primitive, so the walker can skip this module for primitive leaves. */
export const objectsOnly = true

type PortMessage =
  | { type: 'message', remoteUuid: Uuid, data: Capable, portId: Uuid, seq?: number }
  | { type: 'message-port-close', remoteUuid: Uuid, portId: Uuid, seq?: number }

/** How many messages a side has sent on one of its ports, -1 when it has no such port. */
type SentOn = [portId: Uuid, count: number]

export type Messages =
  | PortMessage
  /** `ask` wants the same back. */
  | { type: 'message-port-check', remoteUuid: Uuid, ports: SentOn[], ask: boolean }

export declare const Messages: Messages

export type AnyPort<T = Capable> =
  | TypedMessagePort<T>
  | EventPort<T>

export type BoxedMessagePort<T = Capable> =
  & BoxBaseType<typeof type>
  & (
    | { portId: Uuid, synthetic: true }
    | { portId: Uuid, synthetic: false }
    // `id` counts its messages, see `listPort`. A peer up to 0.6.18 has none
    | { port: AnyPort<T>, autoBox?: boolean, id?: Uuid }
  )
  & { [UnderlyingType]: TypedMessagePort<T> }

// `[T] extends [Capable]` disables distributive conditionals so `A | B` gives back `AnyPort<A | B>`, not `AnyPort<A> | AnyPort<B>`
type StructurableTransferablePort<T> = [T] extends [Capable]
  ? AnyPort<T>
  : AnyPort<T> & {
      [ErrorMessage]: 'Message type must extend Capable'
      [BadValue]: BadFieldValue<T, Capable>
      [Path]: BadFieldPath<T, Capable>
      [ParentObject]: BadFieldParent<T, Capable>
    }

// wire contract: each side stamps its outgoing port messages with a monotonic `seq`, and the receiver buffers by seq and delivers strictly in send-order once a handler exists
// the credit-window readable-stream protocol relies on that in-order delivery; port messages can also arrive BEFORE the message that revives the port and registers its handler, which is why handler-less routing entries exist at all
type PortRouting = {
  handler?: (message: PortMessage) => void
  /** Next incoming seq to deliver. */
  nextSeq: number
  /** Out-of-order / early incoming messages, keyed by their seq. */
  buffer: Map<number, PortMessage>
  /** Next outgoing seq to stamp on this side's messages for the port. */
  outSeq: number
  /** Numbers of messages that were refused, for the next ones: the peer delivers in order, and would wait for them. */
  unused?: number[]
  /** Its messages cross on a MessagePort, which outlives the connection. */
  outlives?: true
}

/** Taken before the message leaves, since what runs then, like a getter in it, may post on the same port. */
const takeSeq = (port: PortRouting): number => port.unused?.pop() ?? port.outSeq++

// caps the per-port reorder buffer: a message that so many others have overtaken does not come any more
const REORDER_LIMIT = 2048
// remembers closed portIds so late in-flight messages can't resurrect routing state
const TOMBSTONE_LIMIT = 128
// caps routing entries allocated by messages arriving before their port's handler registers
const PENDING_PORT_LIMIT = 1024

type ConnectionMessagePortState = {
  /** O(1) per-portId routing - avoids the O(N) addEventListener scan that was the
   *  bottleneck for tight-loop RPC traffic. */
  ports: Map<string, PortRouting>
  /** Recently closed portIds, insertion-ordered for bounded eviction. */
  tombstones: Set<string>
  /** Count of handler-less entries in `ports`. */
  pendingPorts: number
}

const connectionStateMap = new WeakMap<RevivableContext, ConnectionMessagePortState>()

const getState = (context: RevivableContext): ConnectionMessagePortState => {
  const state = connectionStateMap.get(context)
  if (!state) throw new Error('osra message-port: connection state missing; did init() run?')
  return state
}

const getPort = (state: ConnectionMessagePortState, portId: string): PortRouting => {
  let port = state.ports.get(portId)
  if (!port) {
    port = { nextSeq: 0, buffer: new Map(), outSeq: 0 }
    state.ports.set(portId, port)
    state.pendingPorts++
  }
  return port
}

const tombstonePort = (state: ConnectionMessagePortState, portId: string): void => {
  const port = state.ports.get(portId)
  if (port && !port.handler) state.pendingPorts--
  state.ports.delete(portId)
  if (state.tombstones.size >= TOMBSTONE_LIMIT) {
    const oldest = state.tombstones.values().next().value
    if (oldest !== undefined) state.tombstones.delete(oldest)
  }
  state.tombstones.add(portId)
}

const drainPort = (port: PortRouting): void => {
  if (!port.handler) return
  for (let next = port.buffer.get(port.nextSeq); next !== undefined; next = port.buffer.get(port.nextSeq)) {
    port.buffer.delete(port.nextSeq)
    port.nextSeq++
    port.handler(next)
  }
}

const registerPortHandler = (
  context: RevivableContext,
  portId: Uuid,
  handler: (message: PortMessage) => void,
): void => {
  const state = getState(context)
  if (state.tombstones.has(portId)) {
    // macrotask, not microtask: revived ports reach their consumer through microtask chains, which must win so close listeners attach first
    setTimeout(() => handler({ type: 'message-port-close', remoteUuid: context.remoteUuid, portId }))
    return
  }
  const port = getPort(state, portId)
  if (!port.handler) state.pendingPorts--
  port.handler = handler
  drainPort(port)
}

/** In place of what a message held that was sent and never arrived. */
const LOST = Symbol('osra.lost') as unknown as Capable

/** Goes on without the message the port waits for, up to the next that is here, or to number `end`. */
const skipLost = (context: RevivableContext, portId: Uuid, port: PortRouting, end = Infinity): void => {
  port.nextSeq = Math.min(end, ...port.buffer.keys())
  port.handler?.({ type: 'message', remoteUuid: context.remoteUuid, portId, data: LOST })
  drainPort(port)
}

const sendCheck = (context: RevivableContext, ask: boolean): void => {
  // A number in `unused` counts as sent and is not, so such a port stays out
  const ports = [...getState(context).ports].flatMap(([portId, port]): SentOn[] =>
    port.handler && !port.unused?.length ? [[portId as Uuid, port.outSeq]] : [])
  context.sendMessage({ type: 'message-port-check', remoteUuid: context.remoteUuid, ports, ask })
}

/** Finds what the other side has sent and never arrived here, and has whoever waits for it hear so. A message may also still be on
 *  its way, behind others or on a port of its own, so it is lost when nothing has moved for two looks in a row: after a page was
 *  blocked, the first of them comes before the messages that wait. */
const findLost = (context: RevivableContext, sent: SentOn[], before?: string, quiet = 0): void => {
  const state = getState(context)
  const missing = sent.filter(([portId, count]) => {
    const port = state.ports.get(portId)
    return port?.handler ? count < 0 || port.nextSeq < count : count >= 0
  })
  if (!missing.length || isTornDown(context)) return
  const now = missing.map(([portId]) => state.ports.get(portId)?.nextSeq).join()
  const looks = now === before ? quiet + 1 : 0
  if (looks < 2) {
    setTimeout(findLost, 500, context, missing, now, looks)
    return
  }
  const unknown: SentOn[] = []
  for (const [portId, count] of missing) {
    const port = state.ports.get(portId)
    if (!port?.handler) {
      tombstonePort(state, portId)
      unknown.push([portId, -1])
      continue
    }
    if (count < 0) {
      const message = { remoteUuid: context.remoteUuid, portId }
      port.handler({ ...message, type: 'message', data: LOST })
      queueMicrotask(() => port.handler?.({ ...message, type: 'message-port-close' }))
    }
    while (port.nextSeq < count) skipLost(context, portId, port, count)
  }
  if (unknown.length) context.sendMessage({ type: 'message-port-check', remoteUuid: context.remoteUuid, ports: unknown, ask: false })
}

/** Safari keeps a page and its connection when the user leaves, and loses some of what reaches the page right then (measured
 *  2026-12-23, Safari 27.2). So the page asks when it is shown again. */
const checkOnReturn = (context: WeakRef<RevivableContext>): (() => void) => {
  const onShow = ({ persisted }: PageTransitionEvent) => {
    const current = context.deref()
    if (persisted && current) sendCheck(current, true)
  }
  globalThis.addEventListener('pageshow', onShow)
  return () => globalThis.removeEventListener('pageshow', onShow)
}

export const init = (context: RevivableContext): void => {
  const state: ConnectionMessagePortState = { ports: new Map(), tombstones: new Set(), pendingPorts: 0 }
  connectionStateMap.set(context, state)

  if ('onpageshow' in globalThis) {
    const stop = checkOnReturn(new WeakRef(context))
    onTeardown(context, stop)
    trackGc(context, stop)
  }

  context.eventTarget.addEventListener('message', ({ detail }) => {
    if (detail.type === 'message-port-check') {
      findLost(context, detail.ports)
      if (detail.ask) sendCheck(context, false)
      return
    }
    if (detail.type !== 'message' && detail.type !== 'message-port-close') return
    if (state.tombstones.has(detail.portId)) return
    let port = state.ports.get(detail.portId)
    // a legacy peer (osra <= 0.5.6) does not stamp seq, so deliver in arrival order
    if (detail.seq === undefined) { port?.handler?.(detail); return }
    if (!port) {
      if (state.pendingPorts >= PENDING_PORT_LIMIT) return
      port = getPort(state, detail.portId)
    }
    if (detail.seq < port.nextSeq) return
    port.buffer.set(detail.seq, detail)
    drainPort(port)
    if (port.buffer.size <= REORDER_LIMIT) return
    if (port.handler) skipLost(context, detail.portId, port)
    else {
      port.buffer.clear()
      tombstonePort(state, detail.portId)
    }
  })

  onTeardown(context, () => {
    for (const [portId, port] of [...state.ports]) {
      if (!port.outlives) port.handler?.({ type: 'message-port-close', remoteUuid: context.remoteUuid, portId: portId as Uuid })
    }
    state.ports.clear()
    state.tombstones.clear()
    state.pendingPorts = 0
  })
}

export const isType = (value: unknown): value is MessagePort | EventPort<StructurableTransferable> =>
  value instanceof MessagePort || value instanceof EventPort

const sendClose = (context: RevivableContext, portId: Uuid) => {
  try {
    // the close MUST carry the next seq so it stays ordered after this side's data messages, which it would otherwise drop
    // a missing routing entry means the port is already torn down, so `seq: port ? takeSeq(port) : 0` reads it without resurrecting routing state (do not switch to getPort here)
    const port = getState(context).ports.get(portId)
    context.sendMessage({ type: 'message-port-close', remoteUuid: context.remoteUuid, portId, seq: port ? takeSeq(port) : 0 })
  } catch {}
}

// An EventPort hands the value over by reference in this realm, so nothing in it was transferred.
const postRevived = <T>(port: AnyPort<T>, data: T) => {
  if (port instanceof EventPort) { port.postMessage(data); return }
  const transferables = getTransferableObjects(data)
  port.postMessage(data, transferables)
  notePortsMoved(transferables)
}

/** What a port hears in place of a message that came and could not be read. */
const unread = (message: unknown, error: unknown): Event =>
  new MessageEvent('messageerror', { data: { message, error } })

/** For whoever waits for the message that this `messageerror` stands for. */
export const unreadError = ({ data }: MessageEvent): Error =>
  new Error('osra: a message was lost or failed to deserialize', { cause: data?.error })

/** Tells the end that is in use, after the messages before it. */
const tellUnread = (port: AnyPort<any> | undefined, event: Event): void =>
  queueMicrotask(() => { port?.dispatchEvent(event) })

/** Revives an inbound port message and hands it to `deliver`, or drops it and calls `onUnread`.
 *  A revive failure used to leave the port listener as a throw. A browser reports a throw from a
 *  listener to the page and moves on, where node re-raises it as an uncaughtException that ends the
 *  process, so the same protocol event was a console line on one host and fatal on the other.
 *  `identity` throws on purpose once it has asked the sender to drop its record, so dropping the one
 *  message is all that is left to do here; the connection and the other buffered port messages carry
 *  on. The host still gets the report where it offers a non-fatal channel for one (`reportError`),
 *  which keeps a browser console reading as it did. */
const reviveInbound = <T>(
  data: Capable,
  context: RevivableContext,
  deliver: (revived: T) => void,
  onUnread: (event: Event) => void,
): void => {
  if (data === LOST) {
    onUnread(new MessageEvent('messageerror'))
    return
  }
  try {
    // a port that leads on over another connection sends in here, which can fail as well
    deliver(recursiveRevive(data, context) as T)
  } catch (error) {
    onUnread(unread(data, error))
    globalThis.reportError?.(error)
  }
}

/** What `postOwn` has boxed already. */
const boxedMessages = new WeakSet<object>()

/** Sends on over the connection what is posted on a port. */
const sendOver = (context: RevivableContext, portId: Uuid) => (data: unknown): void => {
  const send = (boxed: Capable) => {
    const port = getPort(getState(context), portId)
    const seq = takeSeq(port)
    try {
      context.sendMessage({ type: 'message', remoteUuid: context.remoteUuid, data: boxed, portId, seq })
    } catch (error) {
      (port.unused ??= []).push(seq)
      throw error
    }
  }
  if (boxedMessages.delete(data as object)) send(data as Capable)
  else boxMessage(data as Capable, context, send)
}

/** Posts a call or its answer, boxed: the port may be one that a `messagePort` module of the app brought, alone or around osra's. */
export const postOwn = (port: AnyPort<any>, message: Capable, context: RevivableContext): void => {
  boxMessage(message, context, boxed => {
    boxedMessages.add(boxed as object)
    port.postMessage(boxed)
  })
}

/** Posts a message that ends something, for which the other side waits. When it cannot cross, `instead` goes out: by default the same
 *  without its reason. */
export const postLast = <T, TMessage extends T>(
  port: AnyPort<T>,
  message: TMessage,
  instead: (error: unknown) => T = () => ({ ...message, reason: undefined }),
): void => {
  try {
    port.postMessage(message)
  } catch (error) {
    // Refused as well when the transport itself is gone, and then nobody waits
    try { port.postMessage(instead(error)) } catch {}
  }
}

export const box = <T, T2 extends RevivableContext = RevivableContext>(
  value: StructurableTransferablePort<T>,
  context: T2,
  /** Of a MessagePort for messages of osra's own. */
  id?: Uuid,
): BoxedMessagePort<T> => {
  // synthetic EventPorts are not structured-clonable, so even a clone transport routes them via portId
  const synthetic = value instanceof EventPort
  if (!synthetic && canTransferTransport(context.transport)) {
    return {
      ...BoxBase, type, port: value,
      ...(id ? { autoBox: true, id } : {}),
    } as BoxedMessagePort<T>
  }

  const state = getState(context)
  const liveRef: AnyPort<T> = value
  const portId: Uuid = globalThis.crypto.randomUUID()
  const send = sendOver(context, portId)

  let cleanedUp = false
  const performCleanup = () => {
    if (cleanedUp) return
    cleanedUp = true
    tombstonePort(state, portId)
    if (liveRef instanceof EventPort) {
      liveRef._senders = liveRef._senders.filter(other => other !== send)
      liveRef._onClose = undefined
    } else liveRef.removeEventListener('message', outgoingListener as EventListener)
  }

  const handler = (message: PortMessage) => {
    if (message.type === 'message-port-close') {
      performCleanup()
      liveRef.dispatchEvent(new Event('close'))
      liveRef.close()
      return
    }
    reviveInbound<T>(message.data, context, revived => postRevived(liveRef, revived), event => {
      // the other end of a real MessagePort, which the app holds, is out of reach
      if (liveRef instanceof EventPort) tellUnread(liveRef._peer, event)
    })
  }

  function outgoingListener({ data }: MessageEvent<Capable>) {
    try {
      send(data)
    } catch (error) {
      globalThis.reportError?.(error)
    }
  }

  // The message that carries the port may not leave after all
  onBoxWalkSettled(() => {}, performCleanup)
  if (liveRef instanceof EventPort) {
    liveRef._forward(send)
    liveRef._onClose = () => {
      if (cleanedUp) return
      sendClose(context, portId)
      performCleanup()
    }
  } else {
    liveRef.addEventListener('message', outgoingListener as EventListener)
    liveRef.start()
  }

  registerPortHandler(context, portId, handler)

  return { ...BoxBase, type, portId, synthetic } as BoxedMessagePort<T>
}

export const revive = <T extends Capable, T2 extends RevivableContext>(
  value: BoxedMessagePort<T>,
  context: T2,
): TypedMessagePort<T> => {
  if ('port' in value) {
    if (value.autoBox) return createProtocolPort<T>(value.port as TypedMessagePort<Capable>, context, value.id)
    return value.port
  }
  return reviveViaPortId<T>(value.portId, context, value.synthetic)
}

const movedRevivedPorts = new WeakMap<object, () => void>()

/** Called after a post with its transfer list. A revived port that has moved on to another realm leaves an empty wrapper here, and
 *  the collection of that must not end the tunnel. */
export const notePortsMoved = (transferables: readonly Transferable[]): void => {
  for (const transferable of transferables) {
    movedRevivedPorts.get(transferable)?.()
    movedRevivedPorts.delete(transferable)
  }
}

/** Lists a MessagePort for messages of osra's own among the ports of the connection, whose checks then cover it, and gives the
 *  counts for it. The platform decides how long it lives, so nothing in here may lead to `target`. */
const listPort = (target: TypedMessagePort<any>, context: RevivableContext, id: Uuid): { counts: PortRouting, unlist: () => void } => {
  const state = getState(context)
  const port = new WeakRef(target)
  registerPortHandler(context, id, ({ type }) => {
    if (type === 'message') port.deref()?.dispatchEvent(new MessageEvent('messageerror'))
    else port.deref()?.close()
  })
  const counts = getPort(state, id)
  counts.outlives = true
  const remove = () => { state.ports.delete(id) }
  const untrack = trackGc(target, remove, context)
  return {
    counts,
    unlist: () => {
      untrack()
      remove()
    },
  }
}

/** Wraps a real MessagePort so revivables can treat it like a transparent
 *  EventTarget that auto-boxes/revives - letting live values (Promises,
 *  Functions, …) ride a clone-only transport. */
const createProtocolPort = <T>(
  port: TypedMessagePort<Capable>,
  ctx: RevivableContext,
  id: Uuid | undefined,
): TypedMessagePort<T> => {
  const target = new EventTarget() as TypedMessagePort<T>
  const { counts, unlist } = id ? listPort(target, ctx, id) : {}
  const onMessage = ({ data }: MessageEvent<Capable>): void => {
    const { seq } = data as { seq?: number }
    if (counts && seq !== undefined) {
      const missed = seq > counts.nextSeq
      counts.nextSeq = seq + 1
      if (missed) target.dispatchEvent(new MessageEvent('messageerror'))
    }
    reviveInbound<T>(
      data,
      ctx,
      revived => target.dispatchEvent(new MessageEvent('message', { data: revived })),
      event => target.dispatchEvent(event),
    )
  }
  // A message the platform cannot deserialize (e.g. Gecko dropping a transferred VideoFrame)
  // is silently discarded by the port; forward it so consumers can error instead of losing data.
  const onMessageError = (): void => {
    target.dispatchEvent(new Event('messageerror'))
  }
  const onClose = (): void => {
    target.dispatchEvent(new Event('close'))
  }
  port.addEventListener('message', onMessage)
  port.addEventListener('messageerror', onMessageError as EventListener)
  port.addEventListener('close', onClose as EventListener)
  target.postMessage = (data: T, opt?: Transferable[] | StructuredSerializeOptions) => {
    boxMessage(data as Capable, ctx, boxed => {
      const transferables = [...getTransferableObjects(boxed), ...(Array.isArray(opt) ? opt : [])]
      port.postMessage(counts ? { ...boxed as object, seq: counts.outSeq } : boxed, transferables)
      if (counts) counts.outSeq++
      notePortsMoved(transferables)
    })
  }
  target.start = () => port.start()
  target.close = () => {
    port.removeEventListener('message', onMessage)
    port.removeEventListener('messageerror', onMessageError as EventListener)
    port.removeEventListener('close', onClose as EventListener)
    port.close()
    unlist?.()
  }
  return target
}

/** Factory for revivable-internal channels. Returns a local port that
 *  auto-boxes live values regardless of transport, plus a pre-boxed remote
 *  port the revivable embeds in its Boxed* structure. */
export const createRevivableChannel = <T extends Capable>(
  context: RevivableContext,
): { localPort: AnyPort<T>, boxedRemote: BoxedMessagePort<T> } => {
  if (!canTransferTransport(context.transport)) {
    const { port1, port2 } = new EventChannel<T, T>()
    return {
      localPort: port1,
      boxedRemote: box(port2 as StructurableTransferablePort<T>, context),
    }
  }
  const { port1, port2 } = new MessageChannel() as unknown as TypedMessageChannel<Capable, Capable>
  const id = globalThis.crypto.randomUUID()
  return {
    localPort: createProtocolPort<T>(port1, context, id) as unknown as AnyPort<T>,
    boxedRemote: box(port2 as unknown as StructurableTransferablePort<T>, context, id),
  }
}

/** Has the connection hold a revived `port` until the returned function runs, for whoever waits on it. Otherwise it holds a port
 *  weakly, so that a value nobody uses any more closes. The browser holds a MessagePort only until its other end closes, and the
 *  last message may be lost. */
export const holdPort = <T>(port: AnyPort<T>, context: RevivableContext): (() => void) =>
  onTeardown(context, () => { if (port instanceof EventPort) port.close() })

const reviveViaPortId = <T extends Capable>(
  portId: Uuid,
  context: RevivableContext,
  synthetic: boolean,
): TypedMessagePort<T> => {
  const state = getState(context)
  const { port1: userPort, port2: internalPort } =
    synthetic
      ? new EventChannel<T, T>()
      : new MessageChannel() as unknown as TypedMessageChannel<T, T>
  const userPortRef = new WeakRef(userPort)
  // for synthetic EventChannels internalPort._peer === userPort, so holding internalPort strongly from the trackGc cleanup would re-pin userPort
  const internalPortRef = new WeakRef(internalPort)

  let cleanedUp = false
  let transferred = false
  let pinnedInternal: AnyPort<T> | undefined
  // node's MessagePort dispatches a close of its own once either end closes, after the one the
  // handler below dispatches, where a browser delivers none to a port whose local end is closed
  // (measured 2026-09-03, node 26.8.1 against the Playwright suite). The first listener on the port
  // swallows that second one, so a consumer sees exactly one close on every runtime.
  let closeDelivered = false
  if (!(userPort instanceof EventPort)) {
    userPort.addEventListener('close', event => {
      if (closeDelivered) event.stopImmediatePropagation()
    })
  }
  const performCleanup = () => {
    if (cleanedUp) return
    cleanedUp = true
    const internal = pinnedInternal ?? internalPortRef.deref()
    pinnedInternal = undefined
    tombstonePort(state, portId)
    internal?.removeEventListener('message', internalPortListener as EventListener)
    internal?.close()
    unregisterGc?.()
  }

  const handler = (message: PortMessage) => {
    if (message.type === 'message-port-close') {
      performCleanup()
      const user = userPortRef.deref()
      user?.dispatchEvent(new Event('close'))
      closeDelivered = true
      user?.close()
      return
    }
    if (!transferred && !userPortRef.deref()) {
      performCleanup()
      return
    }
    const internal = pinnedInternal ?? internalPortRef.deref()
    if (!internal) return
    reviveInbound<T>(
      message.data,
      context,
      revived => postRevived(internal, revived),
      event => tellUnread(userPortRef.deref(), event),
    )
  }

  const send = sendOver(context, portId)
  const internalPortListener = ({ data }: MessageEvent<T>) => {
    try {
      send(data)
    } catch (error) {
      tellUnread(userPortRef.deref(), unread(data, error))
      globalThis.reportError?.(error)
    }
  }

  const unregisterGc = trackGc(userPort, () => {
    sendClose(context, portId)
    performCleanup()
  }, context)

  if (!(userPort instanceof EventPort)) {
    movedRevivedPorts.set(userPort, () => {
      transferred = true
      // Deref rather than closing over internalPort so synthetic EventChannels (same scope) keep no strong ref via V8 closure context
      pinnedInternal = internalPortRef.deref()
      unregisterGc?.()
    })
    // Only runtimes that dispatch MessagePort close reach this (node; not Chromium 145 or Firefox 146, measured
    // 2026-11-26). Without it a transferred end lives until the peer closes or the connection ends.
    internalPort.addEventListener('close', () => {
      if (cleanedUp) return
      sendClose(context, portId)
      performCleanup()
    }, { once: true })
  }

  if (userPort instanceof EventPort) {
    userPort._onClose = () => {
      if (cleanedUp) return
      sendClose(context, portId)
      performCleanup()
    }
  }

  if (internalPort instanceof EventPort) internalPort._forward(send)
  else {
    internalPort.addEventListener('message', internalPortListener as EventListener)
    internalPort.start()
  }

  registerPortHandler(context, portId, handler)

  return userPort
}

const typeCheck = () => {
  const port = {} as TypedMessagePort<{ foo: string }>
  const boxed = box(port, {} as RevivableContext)
  const revived = revive(boxed, {} as RevivableContext)
  const expected: AnyPort<{ foo: string }> = revived
  // @ts-expect-error - wrong message type
  const wrongType: AnyPort<{ bar: number }> = revived
  box({} as TypedMessagePort<Promise<string>>, {} as RevivableContext)
}
