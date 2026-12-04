import type { Message, Uuid } from '../../src/types'

import { expect } from 'chai'

import { expose, relay, transfer } from '../../src/index'
import { OSRA_DEFAULT_KEY, OSRA_KEY } from '../../src/types'
import {
  findWithKey, makeCloneOnlyPair, makeMockWebExtPortHub, makeMockWebExtPortPair,
  type MockPortMode, type MockWebExtPort,
} from './utils'

// Serialization (JSON or structured clone) and having a transfer list are two separate properties of
// a channel. These cover the combination the two older suites cannot: structured clone with NO
// transfer list, which is what a structured-clone WebExtension port is, and how a connection over a
// WebExtension port finds out which serialization it has.

const withTimeout = <T>(promise: Promise<T>, label: string, ms = 2_000): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`binary-transport timeout (${ms}ms): ${label}`)), ms),
    ),
  ])

const bytes = (length: number, start = 1) => Uint8Array.from({ length }, (_, i) => (start + i) & 0xff)

const rawBuffers = (wire: unknown) => findWithKey(wire, 'arrayBuffer')
const base64Buffers = (wire: unknown) => findWithKey(wire, 'base64Buffer')
const boxesOfType = (wire: unknown, type: string) => findWithKey(wire, 'type').filter(box => box.type === type)

const expectRawBuffersOnly = (wire: unknown, label: string) => {
  expect(base64Buffers(wire), `${label}: no buffer is base64 encoded`).to.have.length(0)
  const raw = rawBuffers(wire)
  expect(raw.length, `${label}: buffers cross as { arrayBuffer }`).to.be.greaterThan(0)
  for (const box of raw) expect(box.arrayBuffer, `${label}: the boxed buffer is a real ArrayBuffer`).to.be.instanceOf(ArrayBuffer)
}

const expectBase64BuffersOnly = (wire: unknown, label: string) => {
  expect(rawBuffers(wire), `${label}: no buffer crosses raw`).to.have.length(0)
  expect(base64Buffers(wire).length, `${label}: buffers cross as { base64Buffer }`).to.be.greaterThan(0)
}

const readAll = async <T>(stream: ReadableStream<T>): Promise<T[]> => {
  const reader = stream.getReader()
  const chunks: T[] = []
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return chunks
    chunks.push(value)
  }
}

const byteStream = (...chunks: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })

const makeApi = () => ({
  // rides the init message, so the very first payload of a connection is covered too
  initial: bytes(4, 0xa0),
  echo: async (value: unknown) => value,
  sum: async (data: Uint8Array) => data.reduce((total, byte) => total + byte, 0),
  callBack: async (callback: (n: number) => Promise<number>) => (await callback(20)) + 1,
  makeAdder: async (by: number) => async (n: number) => n + by,
  getStream: async () => byteStream(bytes(3, 1), bytes(3, 4)),
  drain: async (stream: ReadableStream<Uint8Array>) => (await readAll(stream)).map(chunk => Array.from(chunk)),
  count: async function* (to: number) { for (let i = 1; i <= to; i++) yield i },
})

type Api = ReturnType<typeof makeApi>

/** The checks every connection that settled on a serialization has to pass, whichever one it is:
 *  values JSON cannot hold arrive intact, and live values cross without a transfer list. */
const exerciseApi = async (remote: Awaited<ReturnType<typeof expose<Api>>>) => {
  expect(Array.from(remote.initial), 'the buffer in the init message').to.deep.equal([0xa0, 0xa1, 0xa2, 0xa3])
  const echoed = await remote.echo(bytes(8)) as Uint8Array
  expect(echoed).to.be.instanceOf(Uint8Array)
  expect(Array.from(echoed)).to.deep.equal(Array.from(bytes(8)))
  expect(await remote.sum(bytes(4))).to.equal(10)
  expect(await remote.echo([undefined, NaN, Infinity, -Infinity])).to.deep.equal([undefined, NaN, Infinity, -Infinity])
  expect(await remote.callBack(async n => n * 2)).to.equal(41)
  expect(await (await remote.makeAdder(2))(40)).to.equal(42)
  expect((await readAll(await remote.getStream())).map(chunk => Array.from(chunk))).to.deep.equal([[1, 2, 3], [4, 5, 6]])
  expect(await remote.drain(byteStream(bytes(2, 7)))).to.deep.equal([[7, 8]])
}

const connectCloneOnly = async () => {
  const { a, b, wire } = makeCloneOnlyPair()
  expose(makeApi(), { transport: a })
  const remote = await withTimeout(expose<Api>({}, { transport: b }), 'clone-only handshake')
  return { remote, wire }
}

export const cloneOnlyBuffersCrossRaw = async () => {
  const { remote, wire } = await connectCloneOnly()

  const buffer = bytes(8).buffer
  const echoedBuffer = await remote.echo(buffer) as ArrayBuffer
  expect(echoedBuffer).to.be.instanceOf(ArrayBuffer)
  expect(Array.from(new Uint8Array(echoedBuffer))).to.deep.equal([1, 2, 3, 4, 5, 6, 7, 8])

  const view = bytes(16)
  const echoedView = await remote.echo(view) as Uint8Array
  expect(echoedView).to.be.instanceOf(Uint8Array)
  expect(Array.from(echoedView)).to.deep.equal(Array.from(view))

  // a view over part of a larger buffer ships its own window, not the whole backing buffer
  const window = bytes(16).subarray(5, 11)
  expect(window.byteOffset).to.equal(5)
  const echoedWindow = await remote.echo(window) as Uint8Array
  expect(Array.from(echoedWindow)).to.deep.equal([6, 7, 8, 9, 10, 11])
  expect(echoedWindow.byteOffset).to.equal(0)

  const wide = new Float64Array([1.5, -2.25, 1e300]).subarray(1)
  const echoedWide = await remote.echo(wide) as Float64Array
  expect(echoedWide).to.be.instanceOf(Float64Array)
  expect(Array.from(echoedWide)).to.deep.equal([-2.25, 1e300])

  expectRawBuffersOnly(wire, 'clone-only')
  const sizes = rawBuffers(wire).map(box => (box.arrayBuffer as ArrayBuffer).byteLength)
  expect(sizes, 'the 6-byte window crossed as 6 bytes, both ways').to.include(6)
  expect(sizes.filter(size => size === 6)).to.have.length(2)
  // the sender keeps what it sent: nothing was transferred
  expect(buffer.byteLength).to.equal(8)
  expect(view.byteLength).to.equal(16)
}

export const cloneOnlyLiveValuesCrossWithoutATransferList = async () => {
  const { remote, wire } = await connectCloneOnly()
  await exerciseApi(remote)

  expect(await remote.drain(transfer(byteStream(bytes(2, 1), bytes(1, 9)))), 'transfer(stream)').to.deep.equal([[1, 2], [9]])

  const counted: number[] = []
  for await (const n of await remote.count(3)) counted.push(n)
  expect(counted, 'an async iterable').to.deep.equal([1, 2, 3])

  // every port on the wire is addressed by id; a real MessagePort in a message would have thrown in the transport
  const ports = boxesOfType(wire, 'messagePort')
  expect(ports.length).to.be.greaterThan(0)
  for (const port of ports) {
    expect(port, 'a port box carries a portId').to.have.property('portId')
    expect(port, 'and never the port itself').to.not.have.property('port')
  }
  expectRawBuffersOnly(wire, 'clone-only')
}

export const cloneOnlyMessagePortAbortSignalAndEventTarget = async () => {
  const { a, b } = makeCloneOnlyPair()
  const channel = new MessageChannel()
  const target = new EventTarget()
  let aborted: unknown
  const api = {
    getPort: async () => channel.port2,
    watch: async (signal: AbortSignal) => { signal.addEventListener('abort', () => { aborted = signal.reason }) },
    getTarget: async () => target,
    fire: async (detail: string) => { target.dispatchEvent(new CustomEvent('ping', { detail })) },
  }
  expose(api, { transport: a })
  const remote = await withTimeout(expose<typeof api>({}, { transport: b }), 'clone-only handshake')

  const port = await remote.getPort()
  expect(port).to.be.instanceOf(MessagePort)
  port.start()
  channel.port1.start()
  try {
    const toServer = new Promise<unknown>(resolve => channel.port1.addEventListener('message', event => resolve(event.data), { once: true }))
    const toClient = new Promise<unknown>(resolve => port.addEventListener('message', event => resolve(event.data), { once: true }))
    port.postMessage({ from: 'client', data: bytes(3) })
    channel.port1.postMessage({ from: 'server', when: new Date(5) })
    const received = await withTimeout(toServer, 'port message to the server') as { from: string, data: Uint8Array }
    expect(received.from).to.equal('client')
    expect(Array.from(received.data)).to.deep.equal([1, 2, 3])
    expect(await withTimeout(toClient, 'port message to the client')).to.deep.equal({ from: 'server', when: new Date(5) })
  } finally {
    port.close()
    channel.port1.close()
  }

  const controller = new AbortController()
  await remote.watch(controller.signal)
  controller.abort('stop')
  await withTimeout((async () => { while (aborted === undefined) await new Promise(resolve => setTimeout(resolve, 5)) })(), 'abort reaches the server')
  expect(aborted).to.equal('stop')

  const remoteTarget = await remote.getTarget()
  const heard = new Promise<unknown>(resolve =>
    remoteTarget.addEventListener('ping', event => resolve((event as CustomEvent).detail), { once: true }))
  // the listener registration is itself a message, so give it a task to land before firing
  await new Promise(resolve => setTimeout(resolve, 20))
  await remote.fire('hello')
  expect(await withTimeout(heard, 'event from the remote target')).to.equal('hello')
}

export const cloneOnlyValuesKeepStructuredCloneSemantics = async () => {
  const { remote, wire } = await connectCloneOnly()

  const date = await remote.echo(new Date(1_700_000_000_000)) as Date
  expect(date).to.be.instanceOf(Date)
  expect(date.getTime()).to.equal(1_700_000_000_000)
  expect(await remote.echo(2n ** 70n)).to.equal(2n ** 70n)
  expect(await remote.echo({ nan: NaN, inf: Infinity, negInf: -Infinity, undef: undefined }))
    .to.deep.equal({ nan: NaN, inf: Infinity, negInf: -Infinity, undef: undefined })
  expect(await remote.echo(undefined)).to.equal(undefined)

  const regexp = await remote.echo(/a+b/gi) as RegExp
  expect(regexp).to.be.instanceOf(RegExp)
  expect([regexp.source, regexp.flags]).to.deep.equal(['a+b', 'gi'])

  const blob = await remote.echo(new Blob(['clone me'], { type: 'text/plain' })) as Blob
  expect(blob).to.be.instanceOf(Blob)
  expect(blob.type).to.equal('text/plain')
  expect(await blob.text()).to.equal('clone me')

  // structured clone holds these as they are, so the JSON boxes for them must not appear
  expect(boxesOfType(wire, 'nonFiniteNumber'), 'NaN and Infinity cross unboxed').to.have.length(0)
  expect(boxesOfType(wire, 'undefined'), 'undefined crosses unboxed').to.have.length(0)
}

export const cloneOnlyTransferDegradesToACopy = async () => {
  const { remote, wire } = await connectCloneOnly()

  const view = bytes(1024)
  expect(await remote.sum(transfer(view))).to.equal(view.reduce((total, byte) => total + byte, 0))
  expect(view.byteLength, 'the source view is not detached').to.equal(1024)
  expect(view.buffer.byteLength, 'nor is its buffer').to.equal(1024)

  const buffer = bytes(64).buffer
  expect(new Uint8Array(await remote.echo(transfer(buffer)) as ArrayBuffer).byteLength).to.equal(64)
  expect(buffer.byteLength).to.equal(64)

  const transfers = boxesOfType(wire, 'transfer')
  expect(transfers.length).to.be.greaterThan(0)
  for (const box of transfers) expect(box.degraded, 'the transfer box is marked as a copy').to.equal(true)
  expectRawBuffersOnly(wire, 'clone-only')
  expect(rawBuffers(wire).map(box => (box.arrayBuffer as ArrayBuffer).byteLength)).to.include(1024)
}

export const cloneOnlyRefusesValuesThatCanOnlyBeTransferred = async () => {
  const { remote } = await connectCloneOnly()

  await expect(remote.echo(new TransformStream())).to.eventually.be.rejectedWith(
    TypeError,
    'osra: TransformStream can only be transferred, and this transport has no transfer list (canTransfer: false)',
  )
  if (typeof OffscreenCanvas !== 'undefined') {
    await expect(remote.echo(new OffscreenCanvas(4, 4))).to.eventually.be.rejectedWith(
      TypeError,
      'osra: OffscreenCanvas can only be transferred, and this transport has no transfer list (canTransfer: false)',
    )
  }
  await expect(remote.echo({ nested: [transfer(new TransformStream())] }), 'transfer() does not make it crossable')
    .to.eventually.be.rejectedWith(TypeError, /can only be transferred/)

  // the refusal is per value: the connection carries on
  expect(await remote.sum(bytes(4))).to.equal(10)
}

// A WritableStream is not in that list: osra carries it over its own channel on every transport,
// so it needs no transfer list, exactly as on JSON.
export const cloneOnlyWritableStreamStillCrosses = async () => {
  const { a, b } = makeCloneOnlyPair()
  const written: number[][] = []
  let closed = false
  const api = {
    getSink: async () => new WritableStream<Uint8Array>({
      write: (chunk) => { written.push(Array.from(chunk)) },
      close: () => { closed = true },
    }),
  }
  expose(api, { transport: a })
  const remote = await withTimeout(expose<typeof api>({}, { transport: b }), 'clone-only handshake')

  const writer = (await remote.getSink()).getWriter()
  await writer.write(bytes(3))
  await writer.write(bytes(2, 8))
  await writer.close()
  expect(written).to.deep.equal([[1, 2, 3], [8, 9]])
  expect(closed).to.equal(true)
}

// An ImageBitmap can be transferred OR cloned, so it is not refused: it is copied. This is the case
// where the compile-time check (`Structurable` holds ImageBitmap) and the runtime must agree.
export const cloneOnlyImageBitmapIsCloned = async () => {
  if (typeof createImageBitmap === 'undefined' || typeof ImageData === 'undefined') return
  const { remote } = await connectCloneOnly()
  const bitmap = await createImageBitmap(new ImageData(3, 2))
  try {
    const echoed = await remote.echo(bitmap) as ImageBitmap
    expect(echoed).to.be.instanceOf(ImageBitmap)
    expect([echoed.width, echoed.height]).to.deep.equal([3, 2])
    expect(bitmap.width, 'the source is still usable').to.equal(3)
    echoed.close()
  } finally {
    bitmap.close()
  }
}

/** A relay forwards what it is given, so its two ends have to be set up for the weakest hop between
 *  them. Here that is the hop with no transfer list: the end on the MessagePort says so as well. */
export const relayBetweenCloneOnlyAndMessagePortHops = async () => {
  const { a, b, wire } = makeCloneOnlyPair()
  const channel = new MessageChannel()
  relay(b, channel.port1)

  expose(makeApi(), { transport: a })
  const remote = await withTimeout(
    expose<Api>({}, { transport: { canTransfer: false, emit: channel.port2, receive: channel.port2 } }),
    'relayed handshake',
  )
  await exerciseApi(remote)
  expectRawBuffersOnly(wire, 'the clone-only hop')
}

// The end on the MessagePort may transfer. The relay must still not pass that transfer list on to
// a hop that has none: the buffer arrives there by copy.
export const relayHandsNoTransferListToAHopWithoutOne = async () => {
  const { a, b } = makeCloneOnlyPair()
  const channel = new MessageChannel()
  relay(b, channel.port1)

  const moved = bytes(32)
  expose({ data: transfer(moved), label: 'from the port side' }, { transport: channel.port2 })
  const remote = await withTimeout(
    expose<{ data: Uint8Array, label: string }>({}, { transport: a }),
    'relayed handshake',
  )
  expect(remote.label).to.equal('from the port side')
  expect(Array.from(remote.data)).to.deep.equal(Array.from(bytes(32)))
  expect(moved.byteLength, 'the first hop did transfer it').to.equal(0)
}

// ---- WebExtension ports: finding out at runtime which serialization the port has ----

type Side = 'bare' | 'wrapped' | 'json' | 'binary'

/** How a consumer hands a port to `expose`: as it is, wrapped with no `isJson`, or with an explicit one. */
const transportFor = (port: MockWebExtPort, side: Side) =>
  side === 'bare' ? port
  : side === 'wrapped' ? { emit: port, receive: port }
  : { isJson: side === 'json', emit: port, receive: port }

const announces = (sent: unknown[]) =>
  (sent as Message[]).filter(message => message.type === 'announce') as (Message & { remoteUuid?: Uuid, binaryProbe?: unknown })[]

const isIntactProbe = (probe: unknown) =>
  probe instanceof ArrayBuffer && probe.byteLength === 1 && new Uint8Array(probe)[0] === 0xa5

type Order = 'together' | 'aFirst' | 'bFirst'

/** Connects two ends over one mock port pair and runs the shared checks. `order` staggers the two
 *  `expose` calls past the first announce retry, so each end gets to be the one that hears a bare
 *  announce first, and `together` is the case where both announce in the same tick. */
const negotiate = async (mode: MockPortMode, sideA: Side, sideB: Side, order: Order) => {
  const pair = makeMockWebExtPortPair(mode)
  const label = `${sideA} <-> ${sideB} over a ${mode} port, ${order}`
  const startA = () => expose<Api>(makeApi(), { transport: transportFor(pair.a, sideA) })
  const startB = () => expose<Api>(makeApi(), { transport: transportFor(pair.b, sideB) })
  let exposedA: ReturnType<typeof startA>
  let exposedB: ReturnType<typeof startB>
  if (order === 'bFirst') {
    exposedB = startB()
    await new Promise(resolve => setTimeout(resolve, 80))
    exposedA = startA()
  } else {
    exposedA = startA()
    if (order === 'aFirst') await new Promise(resolve => setTimeout(resolve, 80))
    exposedB = startB()
  }
  const [remoteOfA, remoteOfB] = await withTimeout(Promise.all([exposedA, exposedB]), `handshake: ${label}`)
  await exerciseApi(remoteOfA)
  await exerciseApi(remoteOfB)
  return { ...pair, label }
}

const orders: Order[] = ['together', 'aFirst', 'bFirst']

export const barePortsOverAStructuredClonePortUseRawBuffers = async () => {
  for (const order of orders) {
    for (const sides of [['bare', 'bare'], ['wrapped', 'bare'], ['wrapped', 'wrapped']] as const) {
      const { wire, sentByA, sentByB, label } = await negotiate('clone', sides[0], sides[1], order)
      // the whole wire, the two init messages included: nothing was sent before the upgrade
      expectRawBuffersOnly(wire, label)
      expect(boxesOfType(wire, 'nonFiniteNumber'), `${label}: NaN crosses unboxed`).to.have.length(0)
      for (const sent of [sentByA, sentByB]) {
        expect(announces(sent).every(announce => isIntactProbe(announce.binaryProbe)), `${label}: every announce carries the probe`).to.equal(true)
      }
      // structured clone, and still no transfer list: ports are addressed by id
      for (const port of boxesOfType(wire, 'messagePort')) expect(port, label).to.have.property('portId')
    }
  }
}

export const barePortsOverAJsonPortStayOnBase64 = async () => {
  for (const order of orders) {
    const { wire, label } = await negotiate('json', 'bare', 'bare', order)
    expectBase64BuffersOnly(wire, label)
    expect(boxesOfType(wire, 'nonFiniteNumber').length, `${label}: NaN is boxed for JSON`).to.be.greaterThan(0)
    // what the port made of the probe: an empty object, which is not a probe
    const probes = announces(wire).filter(announce => 'binaryProbe' in announce).map(announce => announce.binaryProbe)
    expect(probes.length, `${label}: the probe was sent`).to.be.greaterThan(0)
    for (const probe of probes) expect(probe, label).to.deep.equal({})
  }
}

// A port that refuses an ArrayBuffer outright, where Chromium turns it into `{}`: the announce has
// to get through without the probe, or the two ends never meet.
export const barePortsOverAPortThatRejectsBuffersStillConnect = async () => {
  for (const order of orders) {
    const { wire, label } = await negotiate('strictJson', 'bare', 'bare', order)
    expectBase64BuffersOnly(wire, label)
    expect(announces(wire).some(announce => 'binaryProbe' in announce), `${label}: no probe got onto the wire`).to.equal(false)
  }
}

export const anExplicitJsonEndKeepsABarePortOnBase64 = async () => {
  for (const order of orders) {
    const { wire, sentByA, sentByB, label } = await negotiate('clone', 'json', 'bare', order)
    expectBase64BuffersOnly(wire, label)
    expect(announces(sentByA).some(announce => 'binaryProbe' in announce), `${label}: an explicit JSON end never probes`).to.equal(false)
    // the bare end offers the probe unprompted, and never in answer to an end that sent none
    const answers = announces(sentByB).filter(announce => announce.remoteUuid)
    expect(answers.length).to.be.greaterThan(0)
    expect(answers.some(announce => 'binaryProbe' in announce), `${label}: no probe in an answer to a JSON end`).to.equal(false)
  }
}

export const anExplicitBinaryEndBringsABarePortToRawBuffers = async () => {
  for (const order of orders) {
    const { wire, label } = await negotiate('clone', 'binary', 'bare', order)
    expectRawBuffersOnly(wire, label)
    expect(boxesOfType(wire, 'nonFiniteNumber'), `${label}: NaN crosses unboxed`).to.have.length(0)
    for (const port of boxesOfType(wire, 'messagePort')) expect(port, label).to.have.property('portId')
  }
}

export const twoExplicitBinaryEndsUseRawBuffersWithoutATransferList = async () => {
  const { wire, label } = await negotiate('clone', 'binary', 'binary', 'together')
  expectRawBuffersOnly(wire, label)
  for (const port of boxesOfType(wire, 'messagePort')) expect(port, label).to.have.property('portId')
}

/** The peer here is scripted from what osra 0.6.16 puts on the wire: an announce with no probe, and
 *  no reaction to one. It checks the two things a new end must do for it: answer without a probe,
 *  and send its value base64 encoded. */
export const aPeerFromBeforeTheProbeKeepsABarePortOnBase64 = async () => {
  const { a, b, sentByA } = makeMockWebExtPortPair('clone')
  const legacyUuid = globalThis.crypto.randomUUID()
  const received: Message[] = []
  const init = new Promise<Message>(resolve => {
    b.onMessage.addListener((message: Message) => {
      received.push(message)
      if (message.type === 'announce' && !('remoteUuid' in message && message.remoteUuid)) {
        b.postMessage({ [OSRA_KEY]: OSRA_DEFAULT_KEY, uuid: legacyUuid, type: 'announce', remoteUuid: message.uuid })
      }
      if ((message as { type: string }).type === 'init') resolve(message)
    })
  })

  expose({ data: bytes(4), nothing: undefined, ping: async () => 'pong' }, { transport: a })
  const initMessage = await withTimeout(init, 'init for the legacy peer')

  expect(base64Buffers(initMessage), 'the value is base64 encoded').to.have.length(1)
  expect(rawBuffers(initMessage)).to.have.length(0)
  expect(boxesOfType(initMessage, 'undefined'), 'and undefined is boxed, as JSON needs').to.have.length(1)
  const answers = announces(sentByA).filter(announce => announce.remoteUuid === legacyUuid)
  expect(answers.length).to.be.greaterThan(0)
  expect(answers.some(announce => 'binaryProbe' in announce), 'no probe in the answer to a peer that sent none').to.equal(false)
}

export const oneServerHoldsARawClientAndAJsonClientAtOnce = async () => {
  const hub = makeMockWebExtPortHub('clone', 3)
  const uuids = [0, 1, 2].map(() => globalThis.crypto.randomUUID())
  const sides: Side[] = ['bare', 'json', 'binary']

  expose(makeApi(), { transport: hub.server })
  const remotes = await withTimeout(
    Promise.all(hub.clients.map((port, i) => expose<Api>({}, { transport: transportFor(port, sides[i]!), uuid: uuids[i] }))),
    'three clients on one server',
  )
  await Promise.all(remotes.map(remote => exerciseApi(remote)))

  const toClient = (i: number) =>
    (hub.sentByServer as (Message & { remoteUuid?: Uuid })[]).filter(message => message.type !== 'announce' && message.remoteUuid === uuids[i])

  expectRawBuffersOnly(hub.sentByClients[0], 'the bare client')
  expectRawBuffersOnly(toClient(0), 'the server, to the bare client')
  expectBase64BuffersOnly(hub.sentByClients[1], 'the explicit JSON client')
  expectBase64BuffersOnly(toClient(1), 'the server, to the explicit JSON client')
  expectRawBuffersOnly(hub.sentByClients[2], 'the explicit binary client')
  expectRawBuffersOnly(toClient(2), 'the server, to the explicit binary client')
}

// With both uuids given up front there is no announce, so nothing can be negotiated: a bare port
// stays on the serialization that always works, and an explicit `isJson: false` is taken at its word.
export const presetUuidsSkipTheNegotiation = async () => {
  for (const [side, expectBuffers] of [['bare', expectBase64BuffersOnly], ['binary', expectRawBuffersOnly]] as const) {
    const { a, b, wire } = makeMockWebExtPortPair('clone')
    const uuidA = globalThis.crypto.randomUUID()
    const uuidB = globalThis.crypto.randomUUID()
    expose(makeApi(), { transport: transportFor(a, side), uuid: uuidA, remoteUuid: uuidB })
    const remote = await withTimeout(
      expose<Api>({}, { transport: transportFor(b, side), uuid: uuidB, remoteUuid: uuidA }),
      `preset handshake, ${side}`,
    )
    await exerciseApi(remote)
    expectBuffers(wire, `preset uuids, ${side} port`)
    expect(announces(wire), 'no announce was needed').to.have.length(0)
    for (const port of boxesOfType(wire, 'messagePort')) expect(port).to.have.property('portId')
  }
}

// The probe crosses a relay like any other field, so the two ends settle on what the whole path can
// carry: raw buffers when every hop is structured clone, base64 as soon as one hop is JSON.
export const negotiationSeesThroughARelay = async () => {
  for (const [modes, expectBuffers] of [
    [['clone', 'clone'], expectRawBuffersOnly],
    [['clone', 'json'], expectBase64BuffersOnly],
    [['json', 'clone'], expectBase64BuffersOnly],
  ] as const) {
    const left = makeMockWebExtPortPair(modes[0])
    const right = makeMockWebExtPortPair(modes[1])
    relay(left.b, right.a)
    expose(makeApi(), { transport: left.a })
    const remote = await withTimeout(expose<Api>({}, { transport: right.b }), `handshake through a ${modes.join(' + ')} relay`)
    await exerciseApi(remote)
    expectBuffers(left.sentByA, `first end, ${modes.join(' + ')}`)
    expectBuffers(right.sentByB, `second end, ${modes.join(' + ')}`)
  }
}

// `runtime` is one object per realm, found by identity, so the mock is installed as the `browser`
// global for the length of the test. Every `expose` on it hears every message, as on `window`.
export const bareRuntimeNegotiatesLikeAPort = async () => {
  for (const [mode, expectBuffers] of [['clone', expectRawBuffersOnly], ['json', expectBase64BuffersOnly]] as const) {
    const { a: port, wire } = makeMockWebExtPortPair(mode)
    // a pair whose two ends are the same object: what is posted comes back to its own listeners
    const loop = makeMockWebExtPortPair(mode)
    const listeners = new Set<(message: unknown, sender: unknown) => void>()
    loop.b.onMessage.addListener((message: unknown) => { for (const listener of Array.from(listeners)) listener(message, {}) })
    const event = {
      addListener: (listener: (message: unknown, sender: unknown) => void) => { listeners.add(listener) },
      removeListener: (listener: (message: unknown, sender: unknown) => void) => { listeners.delete(listener) },
      hasListener: (listener: (message: unknown, sender: unknown) => void) => listeners.has(listener),
    }
    const runtime = {
      id: 'mock-extension',
      connect: () => port,
      sendMessage: (message: unknown) => { loop.a.postMessage(message); return Promise.resolve() },
      onMessage: event,
      onConnect: { addListener: () => {}, removeListener: () => {}, hasListener: () => false },
    }
    const globals = globalThis as { browser?: unknown }
    const previous = globals.browser
    globals.browser = { runtime }
    const controller = new AbortController()
    try {
      expose(makeApi(), { transport: runtime, unregisterSignal: controller.signal })
      const remote = await withTimeout(
        expose<Api>({}, { transport: runtime, unregisterSignal: controller.signal }),
        `handshake over runtime, ${mode}`,
      )
      await exerciseApi(remote)
      expectBuffers(loop.wire, `runtime, ${mode}`)
      expect(wire, 'the port the mock can hand out was never used').to.have.length(0)
    } finally {
      controller.abort()
      if (previous === undefined) delete globals.browser
      else globals.browser = previous
    }
  }
}
