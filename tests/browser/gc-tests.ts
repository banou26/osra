import type { Transport } from '../../src'
import type { Message } from '../../src/types'

import { expect } from 'chai'

import { canTransferTransport, expose, identity } from '../../src/index'
import { EventChannel, EventPort } from '../../src/utils/event-channel'
import { Boom, withBoom } from './custom-revivables'
import { collect, makeJsonTransport, outcome } from './utils'

export const gcBracketCollectsUnreferencedObject = async (_transport: Transport) => {
  const probe = new WeakRef({ marker: 'unreferenced' })
  await collect(() => probe.deref() === undefined)
  expect(probe.deref(), 'plain object with no retaining refs should be collected').to.equal(undefined)
}

export const revivedEventTargetDroppedWithoutListenerIsCollected = async (transport: Transport) => {
  const _et = new EventTarget()
  const value = { et: _et }
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })

  const etRef = new WeakRef(remote.et)
  ;(remote as { et?: unknown }).et = undefined
  await collect(() => etRef.deref() === undefined)
  expect(etRef.deref(), 'revived EventTarget should be collected when user never added a listener').to.equal(undefined)
}

// osra internals retain the resolved init-object, so only scrubbing the field releases the revived value
export const revivedFunctionDroppedIsCollected = async (transport: Transport) => {
  const value = { foo: async () => 1 }
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  const fooRef = new WeakRef(remote.foo)
  ;(remote as { foo?: unknown }).foo = undefined
  await collect(() => fooRef.deref() === undefined)
  expect(fooRef.deref(), 'revived function should be collected after dropping the holding reference').to.equal(undefined)
}

export const revivedEventTargetDropTearsDownSource = async (transport: Transport) => {
  const _et = new EventTarget()
  let probeCount = 0
  _et.addEventListener('tick', () => { probeCount++ })

  // the forwarder fires before the probe listener (install order), so probe can't detect its presence
  let forwarderLive = 0
  const originalAdd = _et.addEventListener.bind(_et)
  const originalRemove = _et.removeEventListener.bind(_et)
  const wrapped = new WeakSet<EventListener>()
  _et.addEventListener = ((type: string, listener: EventListener, opts?: unknown) => {
    if (type === 'tick' && listener !== undefined && !wrapped.has(listener)) {
      forwarderLive++
      wrapped.add(listener)
    }
    return originalAdd(type, listener, opts as AddEventListenerOptions | boolean | undefined)
  }) as EventTarget['addEventListener']
  _et.removeEventListener = ((type: string, listener: EventListener, opts?: unknown) => {
    if (type === 'tick' && listener !== undefined && wrapped.has(listener)) {
      forwarderLive--
      wrapped.delete(listener)
    }
    return originalRemove(type, listener, opts as EventListenerOptions | boolean | undefined)
  }) as EventTarget['removeEventListener']

  const value = {
    et: _et,
    fire: async () => { _et.dispatchEvent(new Event('tick')) },
    probe: async () => probeCount,
    forwarderLive: async () => forwarderLive,
  }
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })

  remote.et.addEventListener('tick', () => {})
  await new Promise(r => setTimeout(r, 50))
  await remote.fire()
  await new Promise(r => setTimeout(r, 50))
  expect(await remote.forwarderLive()).to.equal(1)

  const etRef = new WeakRef(remote.et)
  ;(remote as { et?: unknown }).et = undefined
  await collect(() => forwarderLive === 0)
  expect(etRef.deref(), 'revived EventTarget should be collected after drop').to.equal(undefined)

  const probeBefore = await remote.probe()
  await remote.fire()
  await new Promise(r => setTimeout(r, 50))
  expect(await remote.probe()).to.equal(probeBefore + 1)
  expect(await remote.forwarderLive()).to.equal(0)
}

// auto-rejecting would fire spuriously whenever V8's liveness analysis collects the proxy local mid-await
export const funcDropDoesNotRejectPending = async (transport: Transport) => {
  const value = { slow: (): Promise<number> => new Promise(() => {}) }
  expose(value, { transport })

  const remote = await expose<typeof value>({}, { transport })

  const callPromise = remote.slow().then(
    () => 'settled' as const,
    () => 'settled' as const,
  )

  await new Promise(r => setTimeout(r, 50))

  ;(remote as { slow?: unknown }).slow = undefined
  await collect()

  const settled = await Promise.race([
    callPromise,
    new Promise<'hung'>(r => setTimeout(() => r('hung'), 200)),
  ])
  expect(settled).to.equal('hung')
}

export const revivedPortDropSendsCloseToBoxSide = async (transport: Transport) => {
  const channel = new EventChannel<string, string>()
  let closes = 0
  const sourceReceived: string[] = []
  channel.port2.addEventListener('close', () => { closes++ })
  channel.port1.addEventListener('message', event => { sourceReceived.push((event as MessageEvent<string>).data) })
  channel.port1.start()

  const value = {
    getPort: async () => channel.port2,
    ping: async () => 'pong',
  }
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })

  const holder: { port?: unknown } = { port: await remote.getPort() }
  ;(holder.port as EventPort<string>).postMessage('hello')
  await new Promise(r => setTimeout(r, 50))
  expect(sourceReceived).to.deep.equal(['hello'])

  const portRef = new WeakRef(holder.port as object)
  holder.port = undefined
  await collect(() => closes > 0)
  expect(portRef.deref(), 'revived port should be collected after drop').to.equal(undefined)

  await new Promise(r => setTimeout(r, 50))
  expect(closes).to.equal(1)
  await expect(remote.ping()).to.eventually.equal('pong')
}

/** The peer holds a revived identity until the origin drops its own reference: the first assertion
 *  is the control, it proves the WeakRef can still see the value while the pin is in place. */
export const identityDropReleasesThePeersPin = async (transport: Transport) => {
  let held: { a: number } | undefined = { a: 1 }
  const value = { get: async () => identity(held!) }
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })

  const holder: { received?: unknown } = { received: await remote.get() }
  const receivedRef = new WeakRef(holder.received as object)
  holder.received = undefined
  await collect()
  expect(receivedRef.deref(), 'revived identity should be held while the origin still has its value').to.not.equal(undefined)

  held = undefined
  await collect(() => receivedRef.deref() === undefined)
  expect(receivedRef.deref(), 'revived identity should be released once the origin drops its value').to.equal(undefined)
}

/** The chain unwinds from the origin outward: the middle context holds its value only while the
 *  origin holds its own, and the far end holds its own only while the middle does. Each assertion is
 *  paired with the control that the value is still there before the drop it is waiting on. */
const identityChainUnwindsFromTheOrigin = async (_transport: Transport) => {
  const a = new MessageChannel()
  const b = new MessageChannel()

  let origin: { tag: string } | undefined = { tag: 'origin' }
  const originApi = { get: async () => identity(origin!) }
  expose(originApi, { transport: a.port1 })

  const upstream = await expose<typeof originApi>({}, { transport: a.port2 })
  const middleHeld: { value?: unknown } = {}
  const middleApi = { get: async () => (middleHeld.value = await upstream.get()) as { tag: string } }
  expose(middleApi, { transport: b.port1 })

  const farEnd = await expose<typeof middleApi>({}, { transport: b.port2 })
  const farHeld: { value?: unknown } = { value: await farEnd.get() }

  const middleRef = new WeakRef(middleHeld.value as object)
  const farRef = new WeakRef(farHeld.value as object)
  expect(middleRef.deref(), 'the middle context revived a value').to.not.equal(undefined)
  expect(farRef.deref(), 'the far end revived a value').to.not.equal(undefined)

  // nothing in user code holds either of them any more, but both pins do
  middleHeld.value = undefined
  farHeld.value = undefined
  await collect()
  expect(middleRef.deref(), 'the middle value is pinned while the origin holds its own').to.not.equal(undefined)
  expect(farRef.deref(), 'the far value is pinned while the middle holds its own').to.not.equal(undefined)

  origin = undefined
  await collect(() => middleRef.deref() === undefined && farRef.deref() === undefined)
  expect(middleRef.deref(), 'the middle pin is released when the origin drops its value').to.equal(undefined)
  expect(farRef.deref(), 'the far pin is released when the middle value goes with it').to.equal(undefined)
}


/** An identity shared down a chain outlives the context that minted it.
 *
 *  Context 1 marks a value and hands it to context 2, which forwards it to context 3, which keeps
 *  it. Context 1 then lets go and its value is collected, so a dispose travels outward hop by hop.
 *  What context 3 still holds must keep its identity: a value coming back to it has to land on that
 *  same object, not on a fresh copy. A dispose says the peer forgot the id, which says nothing about
 *  whether this side still holds the value, and conflating those two was what broke this.
 *
 *  The dispose arriving at context 3 is asserted BEFORE the round trip, because without it the round
 *  trip would pass on any build and prove nothing. */
export const identityOutlivesTheContextThatMintedIt = async (_transport: Transport) => {
  const seen = { disposesAtC3: 0 }
  const countingPair = () => {
    const { port1, port2 } = new MessageChannel()
    const side = (port: MessagePort, count: boolean): Transport => ({
      emit: (message, transferables) => { port.postMessage(message, transferables ?? []) },
      receive: (listener) => {
        port.addEventListener('message', event => {
          const message = (event as MessageEvent).data as { type?: string }
          if (count && message?.type === 'identity-dispose') seen.disposesAtC3++
          listener(message as never, {})
        })
        port.start()
      },
    })
    return [side(port1, false), side(port2, true)] as const
  }

  type Shared = { tag: string }
  // context 3, the far end, keeps whatever it is handed for the whole test
  const kept = new Set<Shared>()
  const c3Api = {
    keep: async (value: Shared) => { kept.add(value); return kept.size },
    isTheOneIKept: async (value: Shared) => kept.has(value),
    sendBack: async () => [...kept][0] as Shared,
  }
  const [toC3, atC3] = countingPair()
  expose(c3Api, { transport: atC3 })
  const c3 = await expose<typeof c3Api>({}, { transport: toC3 })

  // context 2 forwards both ways and keeps nothing, so it lets go once context 1 does
  const c2Api = {
    keep: async (value: Shared) => c3.keep(value),
    isTheOneIKept: async (value: Shared) => c3.isTheOneIKept(value),
    sendBack: async () => c3.sendBack(),
  }
  const { port1, port2 } = new MessageChannel()
  expose(c2Api, { transport: port2 })
  const c2 = await expose<typeof c2Api>({}, { transport: port1 })

  // its own scope, so no sibling closure of this test keeps the value reachable
  const ownedRef = await (async () => {
    const owned: Shared = { tag: 'shared' }
    const ref = new WeakRef(owned)
    await c2.keep(identity(owned))
    return ref
  })()

  await collect(() => ownedRef.deref() === undefined)
  expect(ownedRef.deref(), 'context 1 let its own value go').to.equal(undefined)

  await collect(() => seen.disposesAtC3 > 0)
  expect(seen.disposesAtC3, 'the dispose reached context 3, without which the next assertion proves nothing')
    .to.be.greaterThan(0)

  const back = await c2.sendBack()
  expect(await c2.isTheOneIKept(back), 'context 3 resolves the round trip to the value it still holds')
    .to.equal(true)
}

/** What the middle context sees once the chain has unwound past it.
 *
 *  Context 2 losing its copy and context 3 losing its record are the SAME event: the registry
 *  callback that deletes the record is the one that sends the dispose. So there is no state where
 *  context 2 still resolves an id that context 3 has forgotten. What matters is what happens next,
 *  when context 3 hands the value back down: context 2 cannot resolve to the copy it let go, so it
 *  revives a fresh one, but the id travels with the value, so the pair stabilises on that object and
 *  a send back still lands on the object context 3 never stopped holding. Same identity, new local
 *  object for the context that forgot. */
export const identityRebindsOnTheContextThatForgot = async (_transport: Transport) => {
  const seen = { disposesAtC3: 0 }
  const countingPair = () => {
    const { port1, port2 } = new MessageChannel()
    const side = (port: MessagePort, count: boolean): Transport => ({
      emit: (message, transferables) => { port.postMessage(message, transferables ?? []) },
      receive: (listener) => {
        port.addEventListener('message', event => {
          const message = (event as MessageEvent).data as { type?: string }
          if (count && message?.type === 'identity-dispose') seen.disposesAtC3++
          listener(message as never, {})
        })
        port.start()
      },
    })
    return [side(port1, false), side(port2, true)] as const
  }

  type Shared = { tag: string }
  const kept = new Set<Shared>()
  const c3Api = {
    keep: async (value: Shared) => { kept.add(value); return kept.size },
    isTheOneIKept: async (value: Shared) => kept.has(value),
    sendBack: async () => [...kept][0] as Shared,
  }
  const [toC3, atC3] = countingPair()
  expose(c3Api, { transport: atC3 })
  const c3 = await expose<typeof c3Api>({}, { transport: toC3 })

  // context 2 keeps nothing at first, so it lets go when context 1 does, then holds what it pulls back
  let c2Held: Shared | undefined
  const c2Api = {
    keep: async (value: Shared) => c3.keep(value),
    pull: async () => { c2Held = await c3.sendBack(); return c2Held.tag },
    pullAgainIsTheSameObject: async () => (await c3.sendBack()) === c2Held,
    pushBackLandsOnTheOneC3Kept: async () => c3.isTheOneIKept(c2Held as Shared),
  }
  const { port1, port2 } = new MessageChannel()
  expose(c2Api, { transport: port2 })
  const c2 = await expose<typeof c2Api>({}, { transport: port1 })

  const ownedRef = await (async () => {
    const owned: Shared = { tag: 'shared' }
    const ref = new WeakRef(owned)
    await c2.keep(identity(owned))
    return ref
  })()

  await collect(() => ownedRef.deref() === undefined)
  expect(ownedRef.deref(), 'context 1 let its own value go').to.equal(undefined)
  await collect(() => seen.disposesAtC3 > 0)
  // the dispose is what deletes context 2's record too, so this is the control for BOTH halves
  expect(seen.disposesAtC3, 'context 2 let go, which is what forgets the id on both sides')
    .to.be.greaterThan(0)

  await c2.pull()
  expect(await c2.pullAgainIsTheSameObject(), 'context 2 settles on one object for the id it re-learned')
    .to.equal(true)
  expect(await c2.pushBackLandsOnTheOneC3Kept(), 'and it still resolves to the object context 3 never let go of')
    .to.equal(true)
}

export const relayedNestedPortSurvivesGcAfterTransfer = async (transport: Transport) => {
  const inner = new MessageChannel()
  const nested = new MessageChannel()
  let heldPort: MessagePort | undefined
  let resolvedPing!: (msg: string) => void
  const pingPromise = new Promise<string>(resolve => { resolvedPing = resolve })

  const innerApi = {
    takePort: async (port: MessagePort) => {
      heldPort = port
      port.addEventListener('message', event => resolvedPing(String((event as MessageEvent).data)), { once: true })
      port.start()
    },
  }
  expose(innerApi, { transport: inner.port1 })
  inner.port1.start()

  expose({ getPort: async () => inner.port2 }, { transport })
  const outer = await expose<{ getPort: () => Promise<MessagePort> }>({}, { transport })
  const remotePort = await outer.getPort()
  const remoteInnerPromise = expose<typeof innerApi>({}, { transport: remotePort })
  remotePort.start()
  const remoteInner = await remoteInnerPromise

  try {
    await remoteInner.takePort(nested.port2)
    await collect()
    nested.port1.start()
    nested.port1.postMessage('survived-gc')
    expect(await pingPromise).to.equal('survived-gc')
  } finally {
    heldPort?.close()
    nested.port1.close()
    remotePort.close()
    inner.port1.close()
  }
}

const runtimeDispatchesPortClose = async () => {
  const { port1, port2 } = new MessageChannel()
  const fired = new Promise<boolean>(resolve => {
    port1.addEventListener('close', () => resolve(true), { once: true })
    setTimeout(() => resolve(false), 100)
  })
  port1.start()
  port2.close()
  const result = await fired
  port1.close()
  return result
}

/** Where the runtime dispatches MessagePort close, closing a revived port reaches the side that sent
 *  it right away, without waiting for the port to be collected. A no-op on engines without the event. */
export const closingARevivedPortClosesTheSenderSide = async (transport: Transport) => {
  if (!(await runtimeDispatchesPortClose())) return
  const inner = new MessageChannel()
  const senderClosed = new Promise<'closed'>(resolve => {
    inner.port1.addEventListener('close', () => resolve('closed'), { once: true })
  })
  inner.port1.start()
  expose({ getPort: async () => inner.port2 }, { transport })
  const remote = await expose<{ getPort: () => Promise<MessagePort> }>({}, { transport })
  const port = await remote.getPort()
  port.start()
  try {
    port.close()
    const settled = await Promise.race([senderClosed, new Promise<'open'>(r => setTimeout(() => r('open'), 500))])
    expect(settled).to.equal('closed')
  } finally {
    inner.port1.close()
  }
}

/** A relayed port the caller received and dropped closes the side that sent it once it is collected.
 *  Only a transport with no transfer list relays a MessagePort; another transfers it outright. */
export const droppedRelayedPortClosesTheSenderSide = async (transport: Transport) => {
  if (canTransferTransport(transport)) return
  const inner = new MessageChannel()
  let senderCloses = 0
  inner.port2.addEventListener('close', () => { senderCloses++ })
  expose({ getPort: async () => inner.port2 }, { transport })
  const remote = await expose<{ getPort: () => Promise<MessagePort> }>({}, { transport })
  // taken in a frame that ends, so the suspended test frame cannot keep the awaited port alive
  const portRef = await (async () => new WeakRef(await remote.getPort()))()
  // control: Firefox 146 and node keep an entangled port alive while its peer lives, so nothing can collect it there
  const control = (() => {
    const { port1, port2 } = new MessageChannel()
    return { port1, port2Ref: new WeakRef(port2) }
  })()
  try {
    await collect()
    if (control.port2Ref.deref() !== undefined) return
    expect(portRef.deref() === undefined, 'revived port should be collected after drop').to.equal(true)
    await new Promise(r => setTimeout(r, 50))
    expect(senderCloses).to.equal(1)
  } finally {
    inner.port1.close()
  }
}

/** A weak reference to what `connect` kept of a connection that then ends the way a stopped worker ends one: nothing
 *  arrives any more, and nobody says so. The two ends hold only each other, so nothing but osra can keep them. A callback
 *  has to return what it reaches: a bundler drops a mention without an effect, and with it what these tests are about. */
const keptOnceStopped = async (connect: (here: Transport, there: Transport) => Promise<WeakKey>) => {
  let stopped = false
  const end = (mine: Set<(message: Message) => void>, theirs: Set<(message: Message) => void>): Transport => ({
    canTransfer: false,
    emit: message => {
      const copy = structuredClone(message)
      queueMicrotask(() => { if (!stopped) for (const listener of theirs) listener(copy) })
    },
    receive: listener => { mine.add(message => listener(message, {})) },
  })
  const [a, b] = [new Set<(message: Message) => void>(), new Set<(message: Message) => void>()]
  const kept = new WeakRef(await connect(end(a, b), end(b, a)))
  stopped = true
  return kept
}

/** An app keeps what it got from a worker in an object of its own, and hands the worker a callback that reaches it. */
export const aStoppedConnectionFreesWhatItsFunctionsReach = async (_transport: Transport) => {
  const player = await keptOnceStopped(async (here, there) => {
    const api = { watch: async (_onChange: () => unknown) => {} }
    expose(api, { transport: there })
    const player = { remote: await expose<typeof api>({}, { transport: here }) }
    await player.remote.watch(() => player)
    return player
  })
  await collect(() => player.deref() === undefined)
  expect(player.deref() === undefined, 'nothing holds the stopped connection').to.equal(true)
}

/** A listener nearly always reaches the target it listens to. */
export const aStoppedConnectionFreesWhatItsListenersReach = async (_transport: Transport) => {
  const player = await keptOnceStopped(async (here, there) => {
    const api = { events: new EventTarget(), ping: async () => {} }
    expose(api, { transport: there })
    const remote = await expose<typeof api>({}, { transport: here })
    const player = { events: remote.events }
    player.events.addEventListener('change', () => player)
    // a later call is answered, so the listener has crossed
    await remote.ping()
    return player
  })
  await collect(() => player.deref() === undefined)
  expect(player.deref() === undefined, 'nothing holds the stopped connection').to.equal(true)
}

/** An open write or signal is held by its connection, which nothing holds once the other side is gone. The browsers keep a
 *  stream with an open read themselves. */
export const aStoppedConnectionFreesWhatIsOpen = async (_transport: Transport) => {
  const player = await keptOnceStopped(async (here, there) => {
    const never = new AbortController()
    const api = {
      sink: async () => new WritableStream<number>({ write: () => new Promise(() => {}) }),
      signal: async () => never.signal,
    }
    expose(api, { transport: there })
    const remote = await expose<typeof api>({}, { transport: here })
    const player = { signal: await remote.signal() }
    player.signal.addEventListener('abort', () => player)
    void (await remote.sink()).getWriter().write(1).then(() => player)
    return player
  })
  await collect(() => player.deref() === undefined)
  expect(player.deref() === undefined, 'nothing holds the stopped connection').to.equal(true)
}

/** What cleans up after a revived event target stays with the connection, so it must not reach the listeners of the user. */
export const aDroppedEventTargetIsFreedAfterItsConnectionEnded = async (_transport: Transport) => {
  const { port1, port2 } = new MessageChannel()
  const api = { events: new EventTarget(), ping: async () => {} }
  expose(api, { transport: port1 })
  const connection = new AbortController()
  const held: { ping?: unknown } = {}
  const player = await (async () => {
    const remote: { events?: EventTarget, ping: () => Promise<void> } =
      await expose<typeof api>({}, { transport: port2, unregisterSignal: connection.signal })
    const player = { events: remote.events! }
    player.events.addEventListener('change', () => player)
    await remote.ping()
    held.ping = remote.ping
    remote.events = undefined
    connection.abort()
    return new WeakRef(player)
  })()
  await collect(() => player.deref() === undefined)
  expect(player.deref() === undefined, 'only the rest of the connection is held').to.equal(true)
  expect(held.ping, 'and that is still held here').to.not.equal(undefined)
}

/** Nothing but the connection holds an answer that is still open, and it has to hold it. */
export const anOpenAnswerSurvivesACollection = async (transport: Transport) => {
  const open: Array<(value: string) => void> = []
  const later = () => new Promise<string>(resolve => { open.push(resolve) })
  const stream = () => new ReadableStream<Uint8Array>({
    start: async controller => {
      controller.enqueue(new TextEncoder().encode('first, then '))
      controller.enqueue(new TextEncoder().encode(await later()))
      controller.close()
    },
  })
  const textOf = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader()
    for (let text = ''; ;) {
      const { value, done } = await reader.read()
      if (done) return text
      text += new TextDecoder().decode(value)
    }
  }
  const api = {
    call: later,
    give: async () => ({ later: later() }),
    take: async (value: { later: Promise<string> }) => value.later,
    stream: async () => stream(),
    response: async () => new Response(stream()),
    read: async (stream: ReadableStream<Uint8Array>) => textOf(stream),
    sink: async () => new WritableStream<string>({ write: async () => { await later() } }),
    wait: (signal: AbortSignal) => new Promise<never>((_, reject) => { signal.addEventListener('abort', () => { reject(signal.reason) }) }),
    settle: async () => { for (const resolve of open.splice(0)) resolve('arrived') },
  }
  expose(api, { transport })
  const remote = await expose<typeof api>({}, { transport })
  const answers: string[] = []
  const note = (what: string) => (value: string) => { answers.push(`${what} ${value}`) }
  const controller = new AbortController()
  void remote.call().then(note('call'))
  await remote.give().then(({ later }) => { void later.then(note('given')) })
  void remote.take({ later: later() }).then(note('taken'))
  void remote.stream().then(textOf).then(note('read'))
  void remote.response().then(response => response.text()).then(note('response'))
  void remote.read(stream()).then(note('sent stream'))
  void remote.sink().then(sink => sink.getWriter().write('x')).then(() => { note('write')('arrived') })
  void remote.wait(controller.signal).catch(error => { note('signal')(error.message) })
  void remote.wait(AbortSignal.any([controller.signal])).catch(error => { note('derived signal')(error.message) })
  await new Promise(resolve => setTimeout(resolve, 50))
  await collect()
  controller.abort(new Error('arrived'))
  await remote.settle()
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(answers.sort()).to.deep.equal([
    'call arrived', 'derived signal arrived', 'given arrived', 'read first, then arrived', 'response first, then arrived',
    'sent stream first, then arrived', 'signal arrived', 'taken arrived', 'write arrived',
  ])
}

/** A stream that its user has dropped tells the other side, however silent that is: only a read or write that still waits keeps
 *  one, a released read included. A browser keeps the MessagePort of a transport that transfers, so nothing can tell there. */
export const aDroppedStreamCancelsItsSource = async (transport: Transport) => {
  if (canTransferTransport(transport)) return
  const cancelled: string[] = []
  const api = {
    stream: async (name: string, chunks: number) => new ReadableStream<number>({
      start: controller => { for (let i = 0; i < chunks; i++) controller.enqueue(i) },
      cancel: () => { cancelled.push(name) },
    }),
    sink: async () => new WritableStream<number>({ abort: () => { cancelled.push('written once') } }),
  }
  expose(api, { transport })
  const remote = await expose<typeof api>({}, { transport })
  const reader = await (async () => {
    await remote.stream('unread', 0)
    await remote.stream('unread, with data', 3)
    await (await remote.stream('read once', 1)).getReader().read()
    await (await remote.sink()).getWriter().write(1)
    const reader = (await remote.stream('cancelled', 0)).getReader()
    void reader.read()
    await reader.cancel()
    return new WeakRef(reader)
  })()
  await collect(() => cancelled.length === 5 && reader.deref() === undefined)
  expect(cancelled.sort()).to.deep.equal(['cancelled', 'read once', 'unread', 'unread, with data', 'written once'])
  expect(reader.deref() === undefined, 'a cancelled read is over').to.equal(true)
}

/** The other side keeps a signal for as long as it can abort, and no longer: an app makes one for each request. */
export const aSignalIsKeptWhileItCanAbort = async (transport: Transport) => {
  const revived: WeakRef<AbortSignal>[] = []
  const api = { hear: async (signal: AbortSignal) => { revived.push(new WeakRef(signal)) } }
  expose(api, { transport })
  const remote = await expose<typeof api>({}, { transport })
  const held: { controller?: AbortController } = { controller: new AbortController() }
  await (async () => { await remote.hear(held.controller!.signal) })()
  await collect()
  expect(revived[0]!.deref() === undefined, 'it can still abort').to.equal(false)
  held.controller = undefined
  await collect(() => revived[0]!.deref() === undefined)
  expect(revived[0]!.deref() === undefined, 'nobody can abort it any more').to.equal(true)
}

/** A peer up to 0.6.18 never says when nobody can abort a signal any more, and each of its requests brings one. */
export const aSignalOfAnOlderPeerIsNotKept = async (_transport: Transport) => {
  const { port1, port2 } = new MessageChannel()
  const json = (port: MessagePort): Transport => ({
    isJson: true,
    emit: message => { port.postMessage(JSON.stringify(message).replaceAll('"ends":true', '"ends":false')) },
    receive: listener => {
      port.addEventListener('message', ({ data }) => { listener(JSON.parse(data), {}) })
      port.start()
    },
  })
  const revived: WeakRef<AbortSignal>[] = []
  const api = { hear: async (signal: AbortSignal) => { revived.push(new WeakRef(signal)) } }
  expose(api, { transport: json(port1) })
  const remote = await expose<typeof api>({}, { transport: json(port2) })
  const controller = new AbortController()
  await (async () => { await remote.hear(controller.signal) })()
  await collect(() => revived[0]!.deref() === undefined)
  expect(controller.signal.aborted, 'its source is still here').to.equal(false)
  expect(revived[0]!.deref() === undefined, 'nothing holds the signal').to.equal(true)
}

/** Nothing was lost, so a page that is shown again must not say so. Chromium collects a port that was never started. */
export const aPromiseNobodyCanSettleIsNotLost = async (transport: Transport) => {
  const value = { give: async () => ({ later: new Promise(() => {}) }) }
  expose(value, { transport })
  const remote = await expose<typeof value>({}, { transport })
  const { later } = await remote.give()
  await collect()
  globalThis.dispatchEvent?.(Object.assign(new Event('pageshow'), { persisted: true }))
  expect(await outcome(later, 3_000)).to.equal('waits')
}

/** The other side may have forgotten the port by then, and would keep an entry that nobody takes. */
export const aPortIsClosedOnce = async (_transport: Transport) => {
  const { port1, port2 } = new MessageChannel()
  const { emit, ...rest } = makeJsonTransport(port1)
  const closed: string[] = []
  const value = { take: async (_value: unknown) => {} }
  expose(value, { transport: { ...rest, emit: message => {
    if (message.type === 'message-port-close') closed.push(message.portId)
    emit(message)
  } }, revivableModules: withBoom })
  const remote = await expose<typeof value, ReturnType<typeof withBoom>>({}, { transport: makeJsonTransport(port2), revivableModules: withBoom })
  for (let i = 0; i < 5; i++) await outcome(remote.take(new Boom()))
  await collect()
  expect(closed.length).to.equal(new Set(closed).size)
}

export const gc = {
  aPromiseNobodyCanSettleIsNotLost,
  aPortIsClosedOnce,
  anOpenAnswerSurvivesACollection,
  aDroppedStreamCancelsItsSource,
  aSignalIsKeptWhileItCanAbort,
  aSignalOfAnOlderPeerIsNotKept,
  aStoppedConnectionFreesWhatItsFunctionsReach,
  aStoppedConnectionFreesWhatItsListenersReach,
  aStoppedConnectionFreesWhatIsOpen,
  aDroppedEventTargetIsFreedAfterItsConnectionEnded,
  droppedRelayedPortClosesTheSenderSide,
  closingARevivedPortClosesTheSenderSide,
  relayedNestedPortSurvivesGcAfterTransfer,
  identityChainUnwindsFromTheOrigin,
  identityRebindsOnTheContextThatForgot,
  identityDropReleasesThePeersPin,
  identityOutlivesTheContextThatMintedIt,
  gcBracketCollectsUnreferencedObject,
  revivedEventTargetDroppedWithoutListenerIsCollected,
  revivedFunctionDroppedIsCollected,
  revivedEventTargetDropTearsDownSource,
  funcDropDoesNotRejectPending,
  revivedPortDropSendsCloseToBoxSide,
}
