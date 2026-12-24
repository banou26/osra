import type { Transport } from '../../src'
import type { Message, Uuid } from '../../src/types'
import type { MessageContext } from '../../src/utils/transport'

import { expect } from 'chai'

import { expose, identity, relay } from '../../src/index'
import { EventChannel } from '../../src/utils/event-channel'
import { OSRA_BOX, OSRA_KEY, OSRA_DEFAULT_KEY } from '../../src/types'
import { makeJsonTransport, outcome } from './utils'

// regression coverage for the per-port sequence + reorder-buffer fix (0.5.7): on a connectionless
// transport a reordered chunk storm corrupted a stream's content or wedged the consumer forever

type Listener = (message: Message, ctx: MessageContext) => void

// with `reorder`, every message emitted within one macrotask tick is flushed REVERSED on the next tick
const transportPair = (reorder: boolean): { a: Transport, b: Transport } => {
  const listeners: Partial<Record<'a' | 'b', Listener>> = {}
  const side = (self: 'a' | 'b', other: 'a' | 'b'): Transport => {
    let batch: Message[] = []
    let scheduled = false
    return {
      isJson: true,
      receive: (listener: Listener) => { listeners[self] = listener },
      emit: (message: Message) => {
        batch.push(JSON.parse(JSON.stringify(message)) as Message)
        if (scheduled) return
        scheduled = true
        setTimeout(() => {
          const out = reorder ? batch.reverse() : batch
          batch = []
          scheduled = false
          for (const m of out) listeners[other]?.(m, {})
        }, 0)
      },
    }
  }
  return { a: side('a', 'b'), b: side('b', 'a') }
}

const sequentialStream = (count: number): ReadableStream<number> => {
  let i = 0
  return new ReadableStream({
    pull: (controller) => {
      if (i < count) controller.enqueue(i++)
      else controller.close()
    },
  })
}

const readAll = async (stream: ReadableStream<number>): Promise<number[]> => {
  const reader = stream.getReader()
  const out: number[] = []
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    out.push(value as number)
  }
  return out
}

const CHUNKS = 300

export const streamSurvivesReorderingTransport = async () => {
  const { a, b } = transportPair(true)
  const apiA = { stream: async () => sequentialStream(CHUNKS) }
  expose(apiA, { transport: a })
  const remote = await expose<typeof apiA>({}, { transport: b })

  const received = await readAll(await remote.stream())
  expect(received, 'every chunk delivered').to.have.lengthOf(CHUNKS)
  expect(received, 'delivered in send-order').to.deep.equal([...Array(CHUNKS).keys()])
}

export const streamSurvivesReorderingRelay = async () => {
  const producerSide = transportPair(false)
  const consumerSide = transportPair(true)
  relay(producerSide.b, consumerSide.a)

  const apiA = { stream: async () => sequentialStream(CHUNKS) }
  expose(apiA, { transport: producerSide.a })
  const remote = await expose<typeof apiA>({}, { transport: consumerSide.b })

  const received = await readAll(await remote.stream())
  expect(received, 'every chunk delivered').to.have.lengthOf(CHUNKS)
  expect(received, 'delivered in send-order').to.deep.equal([...Array(CHUNKS).keys()])
}

export const callbackBurstSurvivesReorderingTransport = async () => {
  const { a, b } = transportPair(true)
  const seen: number[] = []
  const apiA = {
    drive: async (cb: (n: number) => void) => {
      for (let i = 0; i < 64; i++) cb(i)
    },
  }
  expose(apiA, { transport: a })
  const remote = await expose<typeof apiA>({}, { transport: b })

  await remote.drive((n) => { seen.push(n) })
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(seen, 'callbacks fire in call-order').to.deep.equal([...Array(64).keys()])
}

// mirror the (unexported) limits in src/revivables/message-port.ts
const REORDER_LIMIT = 2048
const PENDING_PORT_LIMIT = 1024

type TakenPort = { messages: unknown[], lost: number, closes: number }

const boxedPort = (portId: string, synthetic: boolean) => ({
  [OSRA_BOX]: 'revivable',
  type: 'messagePort',
  portId,
  synthetic,
})

const connectWirePeer = async () => {
  const { port1, port2 } = new MessageChannel()
  const peerUuid = crypto.randomUUID() as Uuid
  const taken: TakenPort[] = []
  const api = {
    take: async (port: MessagePort) => {
      const entry: TakenPort = { messages: [], lost: 0, closes: 0 }
      taken.push(entry)
      port.addEventListener('message', event => { entry.messages.push((event as MessageEvent).data) })
      port.addEventListener('messageerror', () => { entry.lost++ })
      port.addEventListener('close', () => { entry.closes++ })
      port.start()
    },
  }
  expose(api, { transport: makeJsonTransport(port1) })

  const received: Record<string, any>[] = []
  const waiters: { predicate: (message: Record<string, any>) => boolean, resolve: (message: Record<string, any>) => void }[] = []
  port2.addEventListener('message', event => {
    const message = JSON.parse((event as MessageEvent).data as string) as Record<string, any>
    received.push(message)
    const index = waiters.findIndex(waiter => waiter.predicate(message))
    if (index !== -1) waiters.splice(index, 1)[0]!.resolve(message)
  })
  port2.start()

  const waitFor = (predicate: (message: Record<string, any>) => boolean) => {
    const existing = received.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise<Record<string, any>>(resolve => { waiters.push({ predicate, resolve }) })
  }

  const send = (message: Record<string, unknown>) => {
    port2.postMessage(JSON.stringify({ [OSRA_KEY]: OSRA_DEFAULT_KEY, uuid: peerUuid, ...message }))
  }

  const announce = await waitFor(message => message.type === 'announce' && !message.remoteUuid)
  const localUuid = announce.uuid as Uuid
  send({ type: 'announce', remoteUuid: localUuid })
  const init = await waitFor(message => message.type === 'init')
  send({ type: 'init', remoteUuid: localUuid, data: null })
  const takePortId = init.data.take.port.portId as string

  let takeSeq = 0
  const sendPortMessage = (portId: string, seq: number, data: unknown) => {
    send({ type: 'message', remoteUuid: localUuid, portId, seq, data })
  }
  const sendPortClose = (portId: string, seq: number) => {
    send({ type: 'message-port-close', remoteUuid: localUuid, portId, seq })
  }
  const callTake = async (argPortId: string) => {
    const returnPortId = crypto.randomUUID()
    sendPortMessage(takePortId, takeSeq++, [boxedPort(returnPortId, true), [boxedPort(argPortId, false)]])
    await waitFor(message => message.type === 'message' && message.portId === returnPortId)
  }

  return { taken, sendPortMessage, sendPortClose, callTake }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 50))

export const closedPortIgnoresLateMessages = async () => {
  const peer = await connectWirePeer()
  const portId = crypto.randomUUID()
  await peer.callTake(portId)
  peer.sendPortMessage(portId, 0, 'pre-close')
  // WebKit drops in-flight local port messages when the entangled end closes right behind them
  await settle()
  peer.sendPortClose(portId, 1)
  peer.sendPortMessage(portId, 2, 'late-a')
  peer.sendPortMessage(portId, 3, 'late-b')

  const freshPortId = crypto.randomUUID()
  await peer.callTake(freshPortId)
  peer.sendPortMessage(freshPortId, 0, 'fresh')
  await settle()

  expect(peer.taken[0]!.messages).to.deep.equal(['pre-close'])
  expect(peer.taken[0]!.closes).to.equal(1)
  expect(peer.taken[1]!.messages).to.deep.equal(['fresh'])
  expect(peer.taken[1]!.closes).to.equal(0)
}

export const reviveOfTombstonedPortIdFiresClose = async () => {
  const peer = await connectWirePeer()
  const portId = crypto.randomUUID()
  await peer.callTake(portId)
  peer.sendPortClose(portId, 0)
  await peer.callTake(portId)
  await settle()

  expect(peer.taken[0]!.closes).to.equal(1)
  expect(peer.taken[1]!.closes).to.equal(1)
  expect(peer.taken[1]!.messages).to.deep.equal([])
}

/** Else a port that waits for one message would keep all the others. */
export const whatManyHaveOvertakenIsLost = async () => {
  const peer = await connectWirePeer()
  const taken = crypto.randomUUID(), untaken = crypto.randomUUID()
  await peer.callTake(taken)
  // Number 0 never arrives
  for (let seq = 1; seq <= REORDER_LIMIT; seq++) for (const portId of [taken, untaken]) peer.sendPortMessage(portId, seq, seq)
  await peer.callTake(crypto.randomUUID())
  await settle()
  expect(peer.taken[0]).to.deep.equal({ messages: [], lost: 0, closes: 0 })

  for (const portId of [taken, untaken]) peer.sendPortMessage(portId, REORDER_LIMIT + 1, 'one more')
  peer.sendPortMessage(taken, 0, 'too late')
  await peer.callTake(untaken)
  for (let i = 0; i < 50 && !(peer.taken[0]!.messages.length > REORDER_LIMIT && peer.taken[2]?.closes); i++) await settle()
  expect(peer.taken[0]).to.deep.equal({
    messages: [...Array.from({ length: REORDER_LIMIT }, (_, i) => i + 1), 'one more'],
    lost: 1,
    closes: 0,
  })
  expect(peer.taken[2], 'nobody could hear them, so the port is closed').to.deep.equal({ messages: [], lost: 0, closes: 1 })
}

export const earlyPortMessageBuffersBelowPendingCap = async () => {
  const peer = await connectWirePeer()
  for (let i = 0; i < PENDING_PORT_LIMIT - 1; i++) {
    peer.sendPortMessage(crypto.randomUUID(), 0, i)
  }
  const portId = crypto.randomUUID()
  peer.sendPortMessage(portId, 0, 'early')
  await peer.callTake(portId)
  peer.sendPortMessage(portId, 1, 'follow-up')
  await settle()

  expect(peer.taken[0]!.messages).to.deep.equal(['early', 'follow-up'])
}

/** `refuses` decides about each message of a port. */
const refusing = (transport: Transport, refuses: () => boolean) => ({
  ...transport,
  emit: (message: Message) => {
    if (message.type === 'message' && refuses()) throw new Error('refused')
    ;(transport as unknown as { emit: (message: Message) => void }).emit(message)
  },
}) as Transport

/** A port whose first messages the transport refuses never crosses, and must leave nothing that counts against the cap. */
export const refusedPortsLeaveNothingPending = async () => {
  const { a, b } = transportPair(true)
  let refuses = false
  const api = {
    take: async (_port: unknown) => {},
    // over this transport the value arrives before the message that brings its promise
    early: async () => ({ later: Promise.resolve('arrived') }),
  }
  expose(api, { transport: b })
  const remote = await expose<typeof api>({}, { transport: refusing(a, () => refuses) })
  for (let i = 0; i < PENDING_PORT_LIMIT; i++) {
    const { port1, port2 } = new EventChannel<string, string>()
    port1.postMessage('waiting')
    await Promise.resolve()
    refuses = true
    await expect(remote.take(port2)).to.eventually.be.rejectedWith('refused')
    refuses = false
  }
  const { later } = await remote.early()
  expect(await Promise.race([later, new Promise(resolve => setTimeout(resolve, 500, 'dropped'))])).to.equal('arrived')
}

/** The peer delivers in order and takes our word for what it knows, so a message that never left must not count. */
export const aRefusedMessageFailsItsCallAlone = async () => {
  const { a, b } = transportPair(false)
  let refuses = false
  const once = () => {
    const refused = refuses
    refuses = false
    return refused
  }
  const api = {
    nameOf: async (thing: { name: string }) => thing.name,
    refusedAnswer: async () => {
      refuses = true
      return 'never leaves'
    },
  }
  expose(api, { transport: refusing(b, once) })
  const remote = await expose<typeof api>({}, { transport: refusing(a, once) })

  const thing = identity({ name: 'thing' })
  refuses = true
  expect(await outcome(remote.nameOf(thing)), 'the refused call').to.equal('refused')
  expect(await outcome(remote.nameOf(thing)), 'the next one').to.equal('thing')
  expect(await outcome(remote.refusedAnswer()), 'a refused answer').to.equal('refused')
}

/** A transport that is gone refuses every message, and nobody may wait for the answer to one. */
export const aTransportThatIsGoneKeepsNobodyWaiting = async () => {
  const { a, b } = transportPair(false)
  let gone = false
  let stopped: unknown
  const api = {
    numbers: async () => new ReadableStream<number>({
      pull: async controller => {
        await new Promise(resolve => setTimeout(resolve, 10))
        controller.enqueue(1)
      },
      cancel: reason => { stopped = reason },
    }, { highWaterMark: 0 }),
    sink: async () => new WritableStream({ write: () => { gone = true } }),
  }
  expose(api, { transport: refusing(b, () => gone) })
  const remote = await expose<typeof api>({}, { transport: refusing(a, () => gone) })
  await (await remote.numbers()).getReader().read()
  const sink = await remote.sink()
  gone = true
  expect(await outcome(remote.sink()), 'a call').to.equal('refused')
  expect(await outcome(sink.abort('enough')), 'an abort').to.equal(undefined)
  await new Promise(resolve => setTimeout(resolve, 100))
  expect((stopped as Error | undefined)?.message, 'what feeds the stream').to.equal('refused')

  // Written, and the word of it cannot leave: an unhandled rejection there would end a node process
  gone = false
  const written = (await remote.sink()).getWriter().write('one')
  expect(await outcome(written)).to.equal('waits')
  expect(gone).to.equal(true)
}

/** What runs while a message is sent may post on the same port: a getter in it, or the transport itself. */
export const callsMadeWhileOneIsSentAreAnswered = async () => {
  const { a, b } = transportPair(false)
  let during: (() => void) | undefined
  const api = { echo: async (value: string) => value }
  expose(api, { transport: b })
  const remote = await expose<typeof api>({}, {
    transport: {
      ...a,
      emit: (message: Message) => {
        const run = during
        during = undefined
        run?.()
        ;(a as unknown as { emit: (message: Message) => void }).emit(message)
      },
    } as Transport,
  })
  let nested!: Promise<string>
  during = () => { nested = remote.echo('nested') }
  const first = remote.echo('first')
  expect(await Promise.all([first, nested, remote.echo('second')].map(call => outcome(call)))).to.deep.equal(['first', 'nested', 'second'])

  // The number of the refused one goes to the next call
  during = () => {
    nested = remote.echo('nested')
    throw new Error('refused')
  }
  const refused = remote.echo('never')
  expect(await Promise.all([refused, nested, remote.echo('third')].map(call => outcome(call)))).to.deep.equal(['refused', 'nested', 'third'])
}

/** A reader asks for more chunks as it goes. When that is refused, what has arrived is still there to read. */
export const aRefusedRequestForMoreKeepsWhatHasArrived = async () => {
  const { a, b } = transportPair(false)
  let refuses = 0
  let cancelled = 0
  const api = {
    numbers: async () => {
      let next = 0
      return new ReadableStream<number>({
        pull: controller => { controller.enqueue(next++) },
        cancel: () => { cancelled++ },
      }, { highWaterMark: 0 })
    },
  }
  expose(api, { transport: b })
  const remote = await expose<typeof api>({}, { transport: refusing(a, () => refuses-- === 1) })
  const readAll = async (stream: ReadableStream<number>) => {
    const reader = stream.getReader()
    for (let count = 0; ; count++) {
      const read = await reader.read().catch((error: Error) => error.message)
      if (typeof read === 'string') return [count, read]
    }
  }

  const stream = await remote.numbers()
  await new Promise(resolve => setTimeout(resolve, 50))
  refuses = 1
  const [count, error] = await readAll(stream)
  expect([count, error], 'the first eight and the reason').to.deep.equal([8, 'refused'])

  // The very first request, just after the call itself
  refuses = 2
  const answer = await outcome(remote.numbers())
  expect(answer).to.be.instanceOf(ReadableStream)
  expect(await readAll(answer as ReadableStream<number>)).to.deep.equal([0, 'refused'])
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(cancelled).to.equal(2)
}

/** The word of the end cannot leave, and the end happens all the same. */
export const aConnectionEndsWithoutItsTransport = async () => {
  const { a, b } = transportPair(false)
  let gone = false
  const orGone = (transport: Transport): Transport => ({
    ...transport,
    emit: (message: Message) => {
      if (gone) throw new Error('gone')
      ;(transport as unknown as { emit: (message: Message) => void }).emit(message)
    },
  }) as Transport
  const api = {
    never: () => new Promise<void>(() => {}),
    silent: async () => new ReadableStream(),
    stuck: async () => new WritableStream({ write: () => new Promise(() => {}) }),
  }
  expose(api, { transport: b })
  const ending = new AbortController()
  const remote = await expose<typeof api>({}, { transport: orGone(a), unregisterSignal: ending.signal })
  const waiting = [remote.never(), (await remote.silent()).getReader().read(), (await remote.stuck()).getWriter().write('one')]
  await new Promise(resolve => setTimeout(resolve, 20))
  gone = true
  ending.abort()
  expect(await Promise.all(waiting.map(call => outcome(call)))).to.deep.equal(Array(3).fill('osra: connection closed'))

  const { a: c } = transportPair(false)
  expect(await outcome(expose({}, { transport: orGone(c), remoteUuid: crypto.randomUUID() }))).to.equal('gone')
}

const threeMessages = (port: MessagePort) => new Promise<unknown[]>(resolve => {
  const messages: unknown[] = []
  port.addEventListener('message', ({ data }) => { if (messages.push(data) === 3) resolve(messages) })
  port.start()
})

export const aRefusedPortCanBeSentAgain = async () => {
  const { a, b } = transportPair(false)
  let refuses = false
  const api = { take: threeMessages }
  expose(api, { transport: b })
  const remote = await expose<typeof api>({}, { transport: refusing(a, () => refuses) })
  // Refused with a message that waits in the port, and with the call that brings it
  for (const waiting of [1, 0]) {
    const { port1, port2 } = new EventChannel<string, string>()
    const messages = ['one', 'two', 'three']
    const post = (count: number) => { for (const message of messages.splice(0, count)) port1.postMessage(message) }
    post(waiting)
    refuses = true
    expect(await outcome(remote.take(port2 as unknown as MessagePort))).to.equal('refused')
    refuses = false
    post(1)
    const taken = remote.take(port2 as unknown as MessagePort)
    post(2)
    expect(await outcome(taken)).to.deep.equal(['one', 'two', 'three'])
  }
}

/** What arrives for a port that was passed on leaves over the next connection. When that refuses it, the first one carries on. */
export const aPortPassedOnToAConnectionThatRefuses = async () => {
  const [first, second] = [transportPair(false), transportPair(false)]
  const heard: unknown[] = []
  let refuses = false
  // a port of osra's own goes when nobody holds it, whoever listens
  const held: MessagePort[] = []
  const last = {
    take: async (port: MessagePort) => {
      held.push(port)
      port.addEventListener('message', ({ data }) => { heard.push(data) })
      port.start()
    },
  }
  expose(last, { transport: second.b })
  const onward = await expose<typeof last>({}, { transport: refusing(second.a, () => refuses) })
  const middle = {
    pass: async (port: MessagePort) => {
      port.addEventListener('messageerror', () => { heard.push('refused') })
      await onward.take(port)
    },
    ping: async () => 'pong',
  }
  expose(middle, { transport: first.b })
  const remote = await expose<typeof middle>({}, { transport: first.a })
  const { port1, port2 } = new EventChannel<string, string>()
  await remote.pass(port2 as unknown as MessagePort)
  for (const message of ['one', 'two', 'three']) {
    refuses = message === 'two'
    port1.postMessage(message)
    expect(await outcome(remote.ping())).to.equal('pong')
  }
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(heard).to.deep.equal(['one', 'refused', 'three'])
  expect(held).to.have.length(1)
}

export const aPortCrossesItsOwnChannel = async () => {
  const { a, b } = transportPair(false)
  const heard: unknown[] = []
  const api = {
    take: async (port: MessagePort) => {
      port.addEventListener('message', ({ data }) => { heard.push(typeof (data as { again: unknown }).again) })
      port.start()
    },
  }
  expose(api, { transport: b })
  const remote = await expose<typeof api>({}, { transport: a })
  const { port1, port2 } = new EventChannel<unknown, unknown>()
  await remote.take(port2 as unknown as MessagePort)
  port1.postMessage({ again: port2 })
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(heard).to.deep.equal(['object'])
}

export const aPortSentToTwoPeersReachesBoth = async () => {
  const { port1, port2 } = new EventChannel<string, string>()
  const heard: Promise<unknown[]>[] = []
  for (const { a, b } of [transportPair(false), transportPair(false)]) {
    const api = { take: threeMessages }
    expose(api, { transport: b })
    const remote = await expose<typeof api>({}, { transport: a })
    heard.push(remote.take(port2 as unknown as MessagePort))
  }
  for (const message of ['one', 'two', 'three']) port1.postMessage(message)
  expect(await outcome(Promise.all(heard))).to.deep.equal([['one', 'two', 'three'], ['one', 'two', 'three']])
}

/** What was posted before a port crosses stays ahead of what is posted after, and what cannot cross throws where it is posted. */
export const messagesKeepTheirOrderWhileTheirPortCrosses = async () => {
  const { a, b } = transportPair(false)
  const api = { take: threeMessages }
  expose(api, { transport: b })
  const remote = await expose<typeof api>({}, { transport: a })
  const { port1, port2 } = new EventChannel<unknown, unknown>()
  port1.postMessage('long before')
  await new Promise(resolve => setTimeout(resolve))
  port1.postMessage('just before')
  const messages = remote.take(port2 as unknown as MessagePort)
  expect(() => port1.postMessage({ get value() { throw new Error('cannot cross') } })).to.throw('cannot cross')
  port1.postMessage('after')
  expect(await messages).to.deep.equal(['long before', 'just before', 'after'])
}

export const earlyPortMessageDroppedAtPendingCap = async () => {
  const peer = await connectWirePeer()
  for (let i = 0; i < PENDING_PORT_LIMIT; i++) {
    peer.sendPortMessage(crypto.randomUUID(), 0, i)
  }
  const portId = crypto.randomUUID()
  peer.sendPortMessage(portId, 0, 'dropped-early')
  await peer.callTake(portId)
  peer.sendPortMessage(portId, 0, 'delivered')
  await settle()

  expect(peer.taken[0]!.messages).to.deep.equal(['delivered'])
}
