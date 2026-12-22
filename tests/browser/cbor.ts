import type { ByteChannel, SocketLike } from '../../src/index'

import { expect } from 'chai'

import { cborTransport, expose, relay } from '../../src/index'
import { decodeCbor, encodeCbor } from '../../src/utils/cbor'
import { toHex } from './utils'

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], byte => parseInt(byte, 16))

/** RFC 8949, appendix A: the examples made of values osra sends. */
const RFC_EXAMPLES: [value: unknown, hex: string][] = [
  [0, '00'], [1, '01'], [10, '0a'], [23, '17'], [24, '1818'], [25, '1819'], [100, '1864'], [1000, '1903e8'],
  [1000000, '1a000f4240'], [1000000000000, '1b000000e8d4a51000'],
  [-1, '20'], [-10, '29'], [-100, '3863'], [-1000, '3903e7'],
  [1.1, 'fb3ff199999999999a'], [1.0e+300, 'fb7e37e43c8800759c'], [-4.1, 'fbc010666666666666'],
  [false, 'f4'], [true, 'f5'], [null, 'f6'], [undefined, 'f7'],
  ['', '60'], ['a', '6161'], ['IETF', '6449455446'], ['"\\', '62225c'],
  ['ü', '62c3bc'], ['水', '63e6b0b4'], ['𐅑', '64f0908591'],
  [[], '80'], [[1, 2, 3], '83010203'], [[1, [2, 3], [4, 5]], '8301820203820405'],
  [Array.from({ length: 25 }, (_, i) => i + 1), '98190102030405060708090a0b0c0d0e0f101112131415161718181819'],
  [{}, 'a0'], [{ a: 1, b: [2, 3] }, 'a26161016162820203'], [['a', { b: 'c' }], '826161a161626163'],
  [{ a: 'A', b: 'B', c: 'C', d: 'D', e: 'E' }, 'a56161614161626142616361436164614461656145'],
  [new ArrayBuffer(0), '40'], [Uint8Array.of(1, 2, 3, 4).buffer, '4401020304'],
]

export const writesAndReadsTheExamplesOfTheRfc = async () => {
  for (const [value, hex] of RFC_EXAMPLES) {
    expect(toHex(encodeCbor(value)), hex).to.equal(hex)
    expect(decodeCbor(fromHex(hex)), hex).to.deep.equal(value)
  }
}

export const roundTripsEverySizeOfItem = async () => {
  const edges = [0, 1, 22, 23, 24, 25, 62, 63, 64, 65, 255, 256, 257, 65535, 65536, 65537]
  for (const length of edges) {
    const texts = ['a'.repeat(length), 'é'.repeat(length), 'a'.repeat(length) + '水']
    // a byte order mark, and the half of an emoji that a text cut in two ends with
    texts.push('\ufeff' + texts[0], texts[1] + '\ud83d')
    const buffer = Uint8Array.from({ length }, (_, i) => i).buffer
    const list = Array.from({ length }, (_, i) => i % 7)
    const record = Object.fromEntries([...list.map((value, i) => [`key ${i}`, value]), ['\ufeffid', 1], ['\ude00', 2]])
    const value = { texts, buffer, list, record }
    expect(decodeCbor(encodeCbor(value)), String(length)).to.deep.equal(value)
  }
  const numbers = [...edges, 2 ** 32 - 1, 2 ** 32, 2 ** 53 - 1, 2 ** 53, 0.5, 1e-7, Number.MAX_VALUE, Number.MIN_VALUE]
    .flatMap(number => [number, -number, -number - 1])
  const read = decodeCbor(encodeCbor(numbers)) as number[]
  expect(read.length).to.equal(numbers.length)
  numbers.forEach((number, i) => { expect(Object.is(read[i], number), String(number)).to.equal(true) })
}

export const treatsObjectsAsJsonDoes = async () => {
  expect(decodeCbor(encodeCbor([{ cents: 250, toJSON: () => '2.50' }]))).to.deep.equal(['2.50'])
  // asked once, so one that answers itself is an object like any other
  class Same { a = 1; toJSON() { return this } }
  expect(decodeCbor(encodeCbor(new Same()))).to.deep.equal({ a: 1 })
  // an own `__proto__` stays a property, and never becomes the prototype of what is read
  const sent = JSON.parse('{ "__proto__": { "admin": true } }') as object
  const read = decodeCbor(encodeCbor(sent)) as { admin?: boolean }
  expect(Object.getPrototypeOf(read)).to.equal(Object.prototype)
  expect(read.admin).to.equal(undefined)
  expect(Object.keys(read)).to.deep.equal(['__proto__'])
}

export const readsAViewAndKeepsNothingOfIt = async () => {
  const message = encodeCbor({ buffer: Uint8Array.of(1, 2, 3).buffer, text: 'é' })
  // browsers offer shared memory, which a wasm module with threads hands out, only to isolated pages
  const memories = [ArrayBuffer, ...typeof SharedArrayBuffer === 'undefined' ? [] : [SharedArrayBuffer]]
  for (const Memory of memories) {
    const frame = new Uint8Array(new Memory(message.length + 20))
    frame.set(message, 7)
    const { buffer, text } = decodeCbor(frame.subarray(7, 7 + message.length)) as { buffer: ArrayBuffer, text: string }
    frame.fill(0)
    expect(text).to.equal('é')
    expect(buffer.byteLength).to.equal(3)
    expect([...new Uint8Array(buffer)]).to.deep.equal([1, 2, 3])
  }
}

export const refusesCutAndForeignBytes = async () => {
  const message = encodeCbor({ text: 'hello', list: [1, 70000, 2 ** 40, -5, 1.5, true], buffer: new ArrayBuffer(30) })
  for (let length = 0; length < message.length; length++) {
    expect(() => decodeCbor(message.subarray(0, length)), `first ${length} bytes`).to.throw()
  }
  // lengths of up to 2^64 - 1 with nothing behind them, then what CBOR has and osra never writes
  const lengths = ['5b', '7b', '9b', 'bb'].flatMap(kind => [kind + '7fffffffffffffff', kind + 'ffffffffffffffff'])
  const others = ['9f0102ff', '5f4101ff', 'c074', 'f93c00', 'fa47c35000', 'f0', '1c', 'ff']
  for (const hex of [...lengths, ...others]) expect(() => decodeCbor(fromHex(hex)), hex).to.throw()
  expect(() => encodeCbor(() => {})).to.throw('a function cannot be written as CBOR')
}

/** Two ends of a channel that carries bytes and nothing else. `frames` holds each message as it crossed. */
const makeBytePair = () => {
  const frames: Uint8Array[] = []
  const listeners: Record<'a' | 'b', Set<(bytes: ArrayBuffer | ArrayBufferView) => void>> = { a: new Set(), b: new Set() }
  const deliver = (to: 'a' | 'b', bytes: ArrayBuffer | ArrayBufferView) => {
    queueMicrotask(() => { for (const listener of listeners[to]) listener(bytes) })
  }
  const side = (self: 'a' | 'b', other: 'a' | 'b'): ByteChannel => ({
    emit: bytes => {
      frames.push(bytes)
      deliver(other, bytes.slice().buffer)
    },
    receive: listener => {
      listeners[self].add(listener)
      return () => { listeners[self].delete(listener) }
    },
  })
  return { a: side('a', 'b'), b: side('b', 'a'), frames, listeners, deliver }
}

export const buffersCrossAtTheirOwnSize = async () => {
  const { a, b, frames } = makeBytePair()
  const value = { echo: async <T extends ArrayBuffer | ArrayBufferView>(bytes: T) => bytes }
  expose(value, { transport: cborTransport(a) })
  const remote = await expose<typeof value>({}, { transport: cborTransport(b) })
  const bytes = crypto.getRandomValues(new Uint8Array(50_000))
  frames.length = 0
  expect(toHex(await remote.echo(bytes) as Uint8Array)).to.equal(toHex(bytes))
  const [request] = frames
  // base64 would need 66,668
  expect(request!.length).to.be.within(50_000, 50_700)

  const views = [
    new Float64Array([1.5, -0, Infinity]), new Int16Array([-1, 2]), new BigInt64Array([-5n]), new Uint8ClampedArray([300, 7]),
    bytes.subarray(3, 9), new Uint8Array(0),
  ]
  for (const view of views) {
    const read = await remote.echo(view)
    expect(read.constructor).to.equal(view.constructor)
    expect(read).to.deep.equal(view.slice())
  }
  expect((await remote.echo(bytes.buffer)).byteLength).to.equal(50_000)

  // browsers offer shared memory only to isolated pages
  if (typeof SharedArrayBuffer === 'undefined') return
  const shared = new Uint8Array(new SharedArrayBuffer(8), 2, 3)
  shared.set([7, 8, 9])
  expect(await remote.echo(shared)).to.deep.equal(Uint8Array.of(7, 8, 9))
}

export const sendsWhatABufferHeldAtTheCall = async () => {
  const { a, b } = makeBytePair()
  const value = { echo: async (bytes: Uint8Array) => bytes }
  expose(value, { transport: cborTransport(a) })
  const remote = await expose<typeof value>({}, { transport: cborTransport(b) })
  // one buffer filled again for each piece, as a file is read
  const scratch = new Uint8Array(3)
  const calls = [1, 2, 3].map(piece => remote.echo(scratch.fill(piece)))
  expect((await Promise.all(calls)).map(bytes => [...bytes])).to.deep.equal([[1, 1, 1], [2, 2, 2], [3, 3, 3]])
}

export const refusesWhatOnlyCloneCarries = async () => {
  const { a, b } = makeBytePair()
  const value = { take: async (_: unknown) => 'taken', give: async () => new Blob(['x']) as unknown }
  expose(value as never, { transport: cborTransport(a) })
  const remote = await expose<{ take: (value: unknown) => Promise<string>, give: () => Promise<unknown> }>({}, { transport: cborTransport(b) })
  await expect(remote.take(new Blob(['x']))).to.be.rejectedWith('only supported on structured-clone transports')
  await expect(remote.give()).to.be.rejectedWith('only supported on structured-clone transports')
  expect(await remote.take('text')).to.equal('taken')
}

export const leavesOtherBytesOnTheChannelAlone = async () => {
  const { a, b, listeners, deliver } = makeBytePair()
  const stop = new AbortController()
  const value = { add: async (x: number, y: number) => x + y }
  expose(value, { transport: cborTransport(a), unregisterSignal: stop.signal })
  const noise = () => {
    for (const bytes of ['', '00', 'ff', 'a0', '9f', '68656c6c6f', 'a16161']) deliver('a', fromHex(bytes))
  }
  noise()
  const remote = await expose<typeof value>({}, { transport: cborTransport(b) })
  noise()
  expect(await remote.add(1, 2)).to.equal(3)
  expect(listeners.a.size).to.equal(1)
  stop.abort()
  expect(listeners.a.size).to.equal(0)
}

export const leavesTextOnASocketAlone = async () => {
  const listeners = new Set<(event: { data: unknown }) => void>()
  const socket: SocketLike = {
    binaryType: 'blob', readyState: 1, send: () => {},
    addEventListener: (_: string, listener: (event: any) => void) => { listeners.add(listener) },
    removeEventListener: (_, listener) => { listeners.delete(listener) },
  }
  const heard: unknown[] = []
  cborTransport(socket).receive(message => { heard.push(message) })
  for (const data of ['1', '{}', Uint8Array.of(1).buffer]) for (const listener of listeners) listener({ data })
  expect(heard).to.deep.equal([1])
}

/** A worker whose page passes its messages on to a room: the worker is on structured clone and knows nothing of CBOR. */
const relayedWorker = (canTransfer: boolean) => {
  const { port1, port2 } = new MessageChannel()
  const room = makeBytePair()
  relay(port2, cborTransport(room.a))
  const value = {
    kinds: async (...args: unknown[]) => args.map(arg => arg instanceof Uint8Array ? `bytes ${arg}` : String(arg)),
    each: async (bytes: Uint8Array, callback: (byte: number) => Promise<number>) => Promise.all([...bytes].map(byte => callback(byte))),
    aborted: (signal: AbortSignal) => new Promise<string>(resolve => { signal.addEventListener('abort', () => resolve('aborted')) }),
  }
  expose(value, { transport: cborTransport(room.b) })
  const remote = expose<typeof value>({}, { transport: { emit: port1, receive: port1, canTransfer } })
  return { remote, done: () => { port1.close(); port2.close() } }
}

export const relaysAPeerOnStructuredClone = async () => {
  const { remote, done } = relayedWorker(false)
  const { kinds, each, aborted } = await remote
  expect(await kinds(undefined, NaN, null, -0.5, Uint8Array.of(7, 8))).to.deep.equal(['undefined', 'NaN', 'null', '-0.5', 'bytes 7,8'])
  expect(await each(Uint8Array.of(1, 2, 3), async byte => byte * 2)).to.deep.equal([2, 4, 6])
  const stop = new AbortController()
  const answer = aborted(stop.signal)
  setTimeout(() => stop.abort(), 20)
  expect(await answer).to.equal('aborted')
  done()
}

/** Without that the worker moves a MessagePort in its message, which no socket carries. The page then has to say so. */
export const namesThePeerThatMovesPorts = () => {
  expect(() => encodeCbor({ port: new MessageChannel().port1 })).to.throw('has to expose with canTransfer: false')
}
