import { expect } from 'chai'

import type { Connected } from '../../src/index'
import type { Context } from '../../src/utils/transport'

import { expose, context } from '../../src/index'
import { OSRA_DEFAULT_KEY, OSRA_KEY } from '../../src/types'

// The per-connection surface. Every case here stands for a defect that shipped once and must not again.

const newPair = () => new MessageChannel()

const pong = { ping: async () => 'pong' }

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export const theFactoryBuildsTheValuePerConnection = async () => {
  const { port1, port2 } = newPair()
  let built = 0
  expose(
    context(ctx => ({ who: async () => `peer-${built}-abort-${typeof ctx.abort}` })),
    { transport: port1 },
  )
  built += 1
  const remote = await expose<{ who: () => Promise<string> }>({}, { transport: port2 })
  await expect(remote.who()).to.eventually.equal('peer-1-abort-function')
}

export const bareFunctionValueIsStillAnEndpoint = async () => {
  const { port1, port2 } = newPair()
  const value = async (n: number) => n * 2
  expose(value, { transport: port1 })
  const remote = await expose<typeof value>({}, { transport: port2 })
  await expect(remote(21)).to.eventually.equal(42)
}

export const aPortObservesNothingButAbort = async () => {
  const { port1, port2 } = newPair()
  let seen: Record<string, unknown> | undefined
  expose(
    context(ctx => { seen = { ...ctx }; return { ping: async () => 'pong' } }),
    { transport: port1 },
  )
  const remote = await expose<{ ping: () => Promise<string> }>({}, { transport: port2 })
  await expect(remote.ping()).to.eventually.equal('pong')
  expect(Object.keys(seen ?? {}), 'a MessagePort observes no origin or source').to.deep.equal(['abort'])
}

export const iterationYieldsTheConnection = async () => {
  const { port1, port2 } = newPair()
  const exposed = expose(
    context(() => ({ ping: async () => 'pong' })),
    { transport: port1, connection: ({ context: ctx }) => ctx },
  )
  const seen: Record<string, unknown>[] = []
  const collecting = (async () => {
    for await (const connection of exposed) {
      seen.push(connection)
      break
    }
  })()
  await expose({}, { transport: port2 })
  await collecting
  expect(seen).to.have.lengthOf(1)
  expect(typeof seen[0]!.abort, 'iteration yields the selected shape').to.equal('function')
}

export const theSelectorDecidesWhatAConnectionIs = async () => {
  const { port1, port2 } = newPair()
  const api = { ping: async () => 'pong' }
  expose(api, { transport: port1 })
  expose(api, { transport: port1, key: 'paired' })

  const bare = await expose<typeof api>({}, { transport: port2 })
  await expect(bare.ping(), 'no selector gives the remote itself').to.eventually.equal('pong')

  // No explicit type argument here, deliberately: TypeScript has no partial type-argument inference, so supplying one makes the selector's return type stop being inferred
  const { value, context: ctx } = await expose({}, {
    transport: port2,
    key: 'paired',
    connection: ({ value, context }: Connected<typeof api>) => ({ value, context }),
  })
  await expect(value.ping()).to.eventually.equal('pong')
  expect(typeof ctx.abort, 'the context carries this peer\'s abort').to.equal('function')
}

export const theSelectorCanReturnAnything = async () => {
  const { port1, port2 } = newPair()
  expose({ ping: async () => 'pong' }, { transport: port1 })
  const canDrop = await expose({}, {
    transport: port2,
    connection: ({ context }) => typeof context.abort === 'function',
  })
  expect(canDrop, 'a connection can be just the one thing this caller cares about').to.equal(true)
}

export const everyLoopSeesEveryPeer = async () => {
  const { port1, port2 } = newPair()
  const api = { ping: async () => 'pong' }
  const exposed = expose<typeof api>({}, { transport: port1 })
  const first: unknown[] = []
  const second: unknown[] = []
  const collecting = Promise.all([
    (async () => { for await (const v of exposed) { first.push(v); break } })(),
    (async () => { for await (const v of exposed) { second.push(v); break } })(),
  ])
  expose(api, { transport: port2 })
  await Promise.race([collecting, new Promise(resolve => setTimeout(resolve, 3_000))])
  expect(first, 'the first loop saw the peer').to.have.lengthOf(1)
  expect(second, 'the second loop saw the same peer').to.have.lengthOf(1)
  expect(first[0]).to.equal(second[0])
}

export const abortClosesOnlyThatConnection = async () => {
  const { port1, port2 } = newPair()
  let abortIt: (() => void) | undefined
  expose(
    context(ctx => { abortIt = ctx.abort; return { ping: async () => 'pong' } }),
    { transport: port1 },
  )
  const remote = await expose<{ ping: () => Promise<string> }>({}, { transport: port2 })
  await expect(remote.ping()).to.eventually.equal('pong')
  expect(abortIt, 'abort is on the context').to.be.a('function')
  abortIt!()
  await expect(remote.ping()).to.eventually.be.rejected
}

export const anAbortIsNotMeantForALaterConnection = async () => {
  const { port1, port2 } = newPair()
  const uuid = globalThis.crypto.randomUUID()
  const first = new AbortController(), end = new AbortController()
  const peers = expose(pong, { transport: port1, unregisterSignal: end.signal, connection: ({ context }) => context })
  const dropped = await expose<typeof pong>({}, { transport: port2, uuid, unregisterSignal: first.signal })
  const { abort } = await peers
  abort?.()
  abort?.()
  await expect(dropped.ping()).to.eventually.be.rejected
  first.abort()
  const remote = await expose<typeof pong>({}, { transport: port2, uuid, unregisterSignal: end.signal })
  abort?.()
  await expect(remote.ping()).to.eventually.equal('pong')
  end.abort()
}

export const aConnectionCanBeReplacedUnderItsName = async () => {
  const { port1, port2 } = newPair()
  const uuid = globalThis.crypto.randomUUID()
  const first = new AbortController(), end = new AbortController()
  expose(pong, { transport: port1, unregisterSignal: end.signal })
  await expose({}, { transport: port2, uuid, unregisterSignal: first.signal })
  // until neither side calls out any more
  await wait(100)
  const next = expose<typeof pong>({}, { transport: port2, uuid, unregisterSignal: end.signal })
  first.abort()
  await expect(next.then(remote => remote.ping())).to.eventually.equal('pong')
  end.abort()
}

export const abortInsideTheFactoryRefusesTheConnection = async () => {
  const { port1, port2 } = newPair()
  expose(
    context(ctx => { ctx.abort?.(); return { ping: async () => 'pong' } }),
    { transport: port1 },
  )
  await expect(expose<{ ping: () => Promise<string> }>({}, { transport: port2 })).to.eventually.be.rejected
}

export const throwingContextFactoryRejectsBothSides = async () => {
  const { port1, port2 } = newPair()
  const server = expose(
    context(() => { throw new Error('refused by policy') }),
    { transport: port1 },
  )
  const client = expose<{ ping: () => Promise<string> }>({}, { transport: port2 })
  await expect(server).to.eventually.be.rejectedWith('refused by policy')
  await expect(client).to.eventually.be.rejected
}

export const throwingContextFactoryRejectsBothSidesWithPresetUuids = async () => {
  const { port1, port2 } = newPair()
  const a = globalThis.crypto.randomUUID()
  const b = globalThis.crypto.randomUUID()
  const server = expose(
    context(() => { throw new Error('refused by policy') }),
    { transport: port1, uuid: a, remoteUuid: b },
  )
  const client = expose({}, { transport: port2, uuid: b, remoteUuid: a })
  await expect(server).to.eventually.be.rejectedWith('refused by policy')
  await expect(client).to.eventually.be.rejected
}

const refusals: Record<string, (peer: Context) => typeof pong> = {
  throws: () => { throw new Error('refused by policy') },
  aborts: peer => { peer.abort?.(); return pong },
  abortsRightAfter: peer => { queueMicrotask(() => peer.abort?.()); return pong },
  offersWhatCannotBeSent: () => ({ get ping(): never { throw new Error('no value') } }),
}

/** Every way to refuse, for a second. Each side calls out about five times in it, and is answered by the peer each time */
const expectToComeToRest = async (connect: (transport: MessagePort, unregisterSignal: AbortSignal) => void) => {
  const end = new AbortController()
  const asked = Object.fromEntries(Object.entries(refusals).map(([name, refuse]) => {
    const { port1, port2 } = newPair()
    const count = { times: 0 }
    expose(context(peer => { count.times++; return refuse(peer) }), { transport: port1, unregisterSignal: end.signal })
    connect(port2, end.signal)
    return [name, count]
  }))
  await wait(1_000)
  end.abort()
  for (const [name, { times }] of Object.entries(asked)) expect(times, name).to.be.within(2, 30)
}

export const aRefusedPeerIsNotAskedWithoutEnd = () =>
  expectToComeToRest((transport, unregisterSignal) => { expose({}, { transport, unregisterSignal }) })

// Up to 0.6.18 a peer greets whoever greets it, also right after it was refused
export const anOlderPeerIsNotRefusedWithoutEnd = () =>
  expectToComeToRest(port => {
    const uuid = globalThis.crypto.randomUUID()
    const connected = new Set<string>()
    const announce = (remoteUuid?: string) => port.postMessage({ [OSRA_KEY]: OSRA_DEFAULT_KEY, uuid, type: 'announce', remoteUuid })
    port.addEventListener('message', ({ data: { type, uuid: peer, remoteUuid } }) => {
      if (type === 'close') connected.delete(peer)
      if (type !== 'announce' || (remoteUuid && connected.has(peer))) return
      announce(peer)
      if (remoteUuid) connected.add(peer)
    })
    port.start()
    announce()
  })

export const aYesAfterANoReachesThePeer = async () => {
  const { port1, port2 } = newPair()
  // so long on the way that an answer from before the refusal arrives after the next call
  const slow = (port: MessagePort) =>
    ({ emit: (message: unknown) => { setTimeout(() => port.postMessage(message), 30) }, receive: port, canTransfer: false })
  const end = new AbortController()
  let asked = 0
  expose(
    context(() => { if (asked++ === 0) throw new Error('not yet'); return pong }),
    { transport: slow(port1), unregisterSignal: end.signal },
  )
  const connections = expose<typeof pong>({}, { transport: slow(port2), unregisterSignal: end.signal })
  const answer = (async () => { for await (const remote of connections) return remote.ping() })()
  await expect(connections).to.eventually.be.rejectedWith('peer closed')
  await expect(answer).to.eventually.equal('pong')
  end.abort()
}

export const callingOutEndsOnceAPeerIsThere = async () => {
  const { port1, port2 } = newPair()
  const end = new AbortController()
  const uuid = globalThis.crypto.randomUUID()
  let calls = 0, remoteUuid: string | undefined
  const heard: Record<string, () => void> = {}
  const next = (what: string) => new Promise<void>(resolve => { heard[what] = resolve })
  port2.addEventListener('message', ({ data }) => {
    const call = data.type === 'announce' && !data.remoteUuid
    if (call) { calls++; remoteUuid = data.uuid }
    heard[call ? 'call' : data.type]?.()
  })
  port2.start()
  const send = (message: { type: string, data?: unknown }) => port2.postMessage({ [OSRA_KEY]: OSRA_DEFAULT_KEY, uuid, remoteUuid, ...message })
  const connections = expose({}, { transport: port1, unregisterSignal: end.signal })
  const connected = (async () => { for await (const _ of connections) return })()

  await next('call')
  send({ type: 'announce' })
  await next('init')
  const begun = calls
  await wait(200)
  expect(calls, 'while a connection has begun').to.equal(begun)

  send({ type: 'close' })
  await next('call')
  send({ type: 'announce' })
  send({ type: 'init', data: {} })
  await connected
  // past the next timer, which is the last one
  await wait(600)
  const there = calls
  send({ type: 'close' })
  await wait(1_100)
  expect(calls, 'after a peer was there').to.equal(there)
  end.abort()
}

export const aRefusedPeerCanComeBackUnderItsName = async () => {
  const { port1, port2 } = newPair()
  const uuid = globalThis.crypto.randomUUID()
  const first = new AbortController(), end = new AbortController()
  let open = true
  expose(
    context(() => { if (!open) throw new Error('not yet'); return pong }),
    { transport: port1, unregisterSignal: end.signal },
  )
  // with somebody there, the refusing side does not call out itself
  await expose({}, { transport: port2, unregisterSignal: end.signal })
  open = false
  await expect(expose({}, { transport: port2, uuid, unregisterSignal: first.signal })).to.eventually.be.rejectedWith('peer closed')
  first.abort()
  open = true
  const remote = await expose<typeof pong>({}, { transport: port2, uuid, unregisterSignal: end.signal })
  await expect(remote.ping()).to.eventually.equal('pong')
  end.abort()
}

export const unregisterAbortEndsIteration = async () => {
  const { port1, port2 } = newPair()
  const controller = new AbortController()
  const connections = expose({}, { transport: port1, unregisterSignal: controller.signal })
  expose({}, { transport: port2 })
  let ended = false
  const looping = (async () => {
    for await (const _ of connections) {}
    ended = true
  })()
  controller.abort()
  await Promise.race([looping, new Promise(resolve => setTimeout(resolve, 2_000))])
  expect(ended, 'iteration terminated after the signal aborted').to.equal(true)
}

export const abandonedIteratorDoesNotSwallowAConnection = async () => {
  const { port1, port2 } = newPair()
  const connections = expose({}, { transport: port1 })
  const iterator = connections[Symbol.asyncIterator]()
  const firstNext = iterator.next()
  await iterator.return?.()
  await expose({}, { transport: port2 })
  const delivered = await Promise.race([
    (async () => { for await (const c of connections) return c })(),
    new Promise(resolve => setTimeout(() => resolve('lost'), 2_000)),
  ])
  expect(delivered, 'a later iterator still receives the connection').to.not.equal('lost')
  await firstNext.catch(() => {})
}

export const invalidTransportRejectsRatherThanThrows = async () => {
  const emitOnly = { emit: (() => {}) as never }
  let threw = false
  let rejected = false
  try {
    await expose({}, { transport: emitOnly as never }).catch(() => { rejected = true })
  } catch {
    threw = true
  }
  expect(threw, 'expose did not throw synchronously').to.equal(false)
  expect(rejected, 'expose rejected instead').to.equal(true)
}
