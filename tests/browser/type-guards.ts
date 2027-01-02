import type { RevivableContext } from '../../src/revivables/index'

import { expect } from 'chai'

import {
  canTransferTransport,
  isNonTransferablePlatformTransport,
  isWebExtensionTransport,
  isJsonOnlyTransport,
  isMustTransfer,
  isTransferable,
  isEmitJsonOnlyTransport,
  isReceiveJsonOnlyTransport,
  isWebExtensionRuntime,
  isWebExtensionPort,
  isWindow,
} from '../../src/utils/type-guards'
import { OSRA_BOX } from '../../src/types'
import { normalizeTransport } from '../../src/connections/utils'
import { defaultRevivableModules, identity, isRevivableBox, recursiveBox, transfer } from '../../src/revivables/index'

// Mimics a cross-origin WindowProxy: any non-whitelisted access, including the `in` operator, throws SecurityError
const crossOriginWindowMock = (): Window => {
  const allowed = new Set(['window', 'self', 'closed', 'close', 'postMessage', 'parent', 'top'])
  const proxy: unknown = new Proxy({}, {
    has: (_t, prop) => {
      if (allowed.has(prop as string)) return true
      throw new DOMException('Blocked a frame from accessing a cross-origin frame.', 'SecurityError')
    },
    get: (_t, prop) => {
      if (prop === 'window' || prop === 'self') return proxy
      if (prop === 'closed') return false
      if (prop === 'close' || prop === 'postMessage') return () => {}
      throw new DOMException('Blocked a frame from accessing a cross-origin frame.', 'SecurityError')
    },
  })
  return proxy as Window
}

// The page's own window where there is one. Node has no window global, so it gets an object with the
// same shape: `window` pointing back at itself, which is the probe isWindow makes first
const sameOriginWindowMock = (): Window => {
  const mock: Record<string, unknown> = { closed: false, close: () => {}, postMessage: () => {} }
  mock.window = mock
  mock.self = mock
  return mock as unknown as Window
}
const sameOriginWindow: Window = typeof window !== 'undefined' ? window : sameOriginWindowMock()

export const windowIsNotJsonOnly = () => {
  expect(isJsonOnlyTransport(sameOriginWindow)).to.equal(false)
}

export const wrappedWindowTransportIsNotJsonOnly = () => {
  const transport = { isJson: false, emit: sameOriginWindow, receive: sameOriginWindow }
  expect(isJsonOnlyTransport(transport as any)).to.equal(false)
}

export const wrappedWindowTransportIsNotEmitJsonOnly = () => {
  const transport = { isJson: false, emit: sameOriginWindow, receive: sameOriginWindow }
  expect(isEmitJsonOnlyTransport(transport)).to.equal(false)
}

export const wrappedWindowTransportIsNotReceiveJsonOnly = () => {
  const transport = { isJson: false, emit: sameOriginWindow, receive: sameOriginWindow }
  expect(isReceiveJsonOnlyTransport(transport)).to.equal(false)
}

export const plainObjectIsNotWebExtensionRuntime = () => {
  expect(isWebExtensionRuntime({})).to.equal(false)
  expect(isWebExtensionRuntime({ foo: 'bar' })).to.equal(false)
  expect(isWebExtensionRuntime({ isJson: false, emit: sameOriginWindow, receive: sameOriginWindow })).to.equal(false)
}

export const plainObjectIsNotWebExtensionPort = () => {
  expect(isWebExtensionPort({})).to.equal(false)
  expect(isWebExtensionPort({ isJson: false, emit: sameOriginWindow, receive: sameOriginWindow })).to.equal(false)
}

export const windowIsWindow = () => {
  expect(isWindow(sameOriginWindow)).to.equal(true)
}

export const plainObjectIsNotWindow = () => {
  expect(isWindow({})).to.equal(false)
  expect(isWindow({ isJson: false, emit: sameOriginWindow, receive: sameOriginWindow })).to.equal(false)
}

export const explicitJsonOnlyTransport = () => {
  const transport = { isJson: true, emit: () => {}, receive: () => {} }
  expect(isJsonOnlyTransport(transport as any)).to.equal(true)
}

export const explicitNonJsonTransportIsNotJsonOnly = () => {
  const transport = { isJson: false, emit: () => {}, receive: () => {} }
  expect(isJsonOnlyTransport(transport as any)).to.equal(false)
}

export const crossOriginWindowIsNotJsonOnly = () => {
  const win = crossOriginWindowMock()
  expect(() => isJsonOnlyTransport(win)).to.not.throw()
  expect(isJsonOnlyTransport(win)).to.equal(false)
  expect(isWindow(win)).to.equal(true)
}

export const normalizeCrossOriginWindowEmitTransport = () => {
  const win = crossOriginWindowMock()
  expect(() => normalizeTransport({ receive: sameOriginWindow, emit: win } as any)).to.not.throw()
  const normalized = normalizeTransport({ receive: sameOriginWindow, emit: win } as any) as any
  expect(normalized.isJson).to.equal(false)
  expect(normalized.emit).to.equal(win)
  expect(() => isJsonOnlyTransport({ receive: sameOriginWindow, emit: win })).to.not.throw()
  expect(isJsonOnlyTransport({ receive: sameOriginWindow, emit: win })).to.equal(false)
}

export const wrappedJsonPlatformTransportsAreJsonOnly = () => {
  const port = fakePort()
  const ws = fakeWebSocket()
  expect(isJsonOnlyTransport({ emit: port, receive: port })).to.equal(true)
  expect(isJsonOnlyTransport({ emit: ws, receive: ws })).to.equal(true)
  expect(isJsonOnlyTransport({ emit: sameOriginWindow, receive: port })).to.equal(true)
  expect(isJsonOnlyTransport({ isJson: false, emit: port, receive: port })).to.equal(false)
  expect(isJsonOnlyTransport({ isJson: false, emit: ws, receive: ws })).to.equal(false)
}

// isWebExtensionPort only probes name/disconnect/postMessage, so this is a port as far as osra can tell
const fakePort = () => ({
  name: 'fake',
  disconnect: () => {},
  postMessage: () => {},
  onMessage: { addListener: () => {}, removeListener: () => {}, hasListener: () => false },
  onDisconnect: { addListener: () => {}, removeListener: () => {}, hasListener: () => false },
})

// an instance without a connection: instanceof is all isWebSocket asks
const fakeWebSocket = () => Object.create(WebSocket.prototype) as WebSocket

const handlers = () => ({ emit: () => {}, receive: () => {} })

export const webExtensionShapesAreWebExtensionTransports = () => {
  const port = fakePort()
  expect(isWebExtensionTransport(port)).to.equal(true)
  expect(isWebExtensionTransport(port.onMessage), 'an onMessage event').to.equal(true)
  expect(isNonTransferablePlatformTransport(port)).to.equal(true)
  expect(isNonTransferablePlatformTransport(fakeWebSocket())).to.equal(true)
  // a WebSocket cannot transfer, and is never probed for structured clone: it is not a WebExtension transport
  expect(isWebExtensionTransport(fakeWebSocket())).to.equal(false)
  for (const other of [sameOriginWindow, new MessageChannel().port1, handlers(), { emit: port, receive: port }, null, undefined, 'port']) {
    expect(isWebExtensionTransport(other)).to.equal(false)
    expect(isNonTransferablePlatformTransport(other)).to.equal(false)
  }
}

export const transportsWithATransferListCanTransfer = () => {
  expect(canTransferTransport(sameOriginWindow)).to.equal(true)
  expect(canTransferTransport(new MessageChannel().port1)).to.equal(true)
  expect(canTransferTransport(handlers())).to.equal(true)
  expect(canTransferTransport({ isJson: false, ...handlers() })).to.equal(true)
  expect(canTransferTransport({ isJson: false, canTransfer: true, ...handlers() })).to.equal(true)
  expect(canTransferTransport({ emit: sameOriginWindow, receive: sameOriginWindow })).to.equal(true)
}

export const transportsWithoutATransferListCannotTransfer = () => {
  const port = fakePort()
  expect(canTransferTransport(port), 'a bare port').to.equal(false)
  expect(canTransferTransport(port.onMessage), 'an onMessage event').to.equal(false)
  expect(canTransferTransport(fakeWebSocket()), 'a WebSocket').to.equal(false)
  expect(canTransferTransport({ isJson: true, ...handlers() }), 'JSON').to.equal(false)
  expect(canTransferTransport({ isJson: true, canTransfer: true, ...handlers() }), 'JSON, whatever canTransfer says').to.equal(false)
  expect(canTransferTransport({ canTransfer: false, ...handlers() }), 'canTransfer: false').to.equal(false)
  expect(canTransferTransport({ isJson: false, canTransfer: false, ...handlers() })).to.equal(false)
  expect(canTransferTransport({ isJson: false, emit: port, receive: port }), 'a port told to use structured clone').to.equal(false)
  expect(canTransferTransport({ isJson: false, canTransfer: true, emit: port, receive: port }), 'a port cannot be told to transfer').to.equal(false)
  expect(canTransferTransport({ isJson: false, emit: () => {}, receive: port }), 'a port on the receive side only').to.equal(false)
  expect(canTransferTransport({ isJson: false, emit: fakeWebSocket(), receive: () => {} }), 'a WebSocket on the emit side only').to.equal(false)
}

export const crossOriginWindowCanTransfer = () => {
  const win = crossOriginWindowMock()
  expect(() => canTransferTransport(win)).to.not.throw()
  expect(canTransferTransport(win)).to.equal(true)
  expect(() => canTransferTransport({ receive: sameOriginWindow, emit: win })).to.not.throw()
  expect(canTransferTransport({ receive: sameOriginWindow, emit: win })).to.equal(true)
  expect(() => isWebExtensionTransport(win)).to.not.throw()
  expect(isNonTransferablePlatformTransport(win)).to.equal(false)
}

export const normalizeKeepsWhetherTheTransportCanTransfer = () => {
  const port = fakePort()
  const normalized = (transport: unknown) => {
    const { isJson, canTransfer } = normalizeTransport(transport as never) as { isJson: boolean, canTransfer: boolean }
    return { isJson, canTransfer }
  }
  expect(normalized(sameOriginWindow)).to.deep.equal({ isJson: false, canTransfer: true })
  expect(normalized(handlers())).to.deep.equal({ isJson: false, canTransfer: true })
  expect(normalized({ canTransfer: false, ...handlers() })).to.deep.equal({ isJson: false, canTransfer: false })
  expect(normalized({ isJson: false, canTransfer: false, ...handlers() })).to.deep.equal({ isJson: false, canTransfer: false })
  expect(normalized({ isJson: true, canTransfer: true, ...handlers() }), 'JSON never transfers').to.deep.equal({ isJson: true, canTransfer: false })
  // a port starts on JSON, and says so until a connection over it finds out otherwise
  expect(normalized(port)).to.deep.equal({ isJson: true, canTransfer: false })
  expect(normalized({ emit: port, receive: port })).to.deep.equal({ isJson: true, canTransfer: false })
  expect(normalized({ isJson: false, emit: port, receive: port })).to.deep.equal({ isJson: false, canTransfer: false })
  expect(normalized({ isJson: false, canTransfer: true, emit: port, receive: port })).to.deep.equal({ isJson: false, canTransfer: false })
  expect(normalized({ isJson: false, emit: fakeWebSocket(), receive: fakeWebSocket() })).to.deep.equal({ isJson: false, canTransfer: false })
  expect(normalized({ receive: sameOriginWindow, emit: crossOriginWindowMock() })).to.deep.equal({ isJson: false, canTransfer: true })
  // normalizing twice changes nothing: relay and expose both normalize what they are given
  const once = normalizeTransport({ isJson: false, emit: port, receive: port } as never)
  expect(normalized(once)).to.deep.equal({ isJson: false, canTransfer: false })
}

/** `objectsOnly` is a promise a module makes to the walker, which then skips it for every primitive
 *  leaf. A module that breaks the promise would silently stop being offered its own values, so the
 *  flag is checked against the real predicates rather than trusted. */
export const objectsOnlyFlagsAreHonest = async () => {
  const primitives: unknown[] = [
    'hello', '', 0, -0, 42, NaN, Infinity, -Infinity, true, false,
    undefined, null, 10n, Symbol('probe'), Symbol.for('probe'),
  ]
  const flagged = defaultRevivableModules.filter(module => 'objectsOnly' in module && module.objectsOnly)
  expect(flagged.length, 'the default list should have object-only modules to check').to.be.greaterThan(20)

  for (const module of flagged) {
    for (const primitive of primitives) {
      expect(
        module.isType(primitive),
        `${module.type} is flagged objectsOnly but claims ${String(primitive)}`,
      ).to.equal(false)
    }
  }
}

/** `neverPlain` is such a promise about plain objects and arrays: a module that breaks it would silently
 *  stop being offered its own values, and one without it is asked about every one of them for nothing. */
export const plainContainersReachEveryModuleThatClaimsThem = async () => {
  const context = {
    transport: { emit: () => {}, receive: () => {} },
    remoteUuid: crypto.randomUUID(),
    sendMessage: () => {},
    revivableModules: defaultRevivableModules,
    eventTarget: new EventTarget(),
  } as unknown as RevivableContext
  for (const module of defaultRevivableModules) if ('init' in module) module.init(context)

  const asyncIterable = { async *[Symbol.asyncIterator]() { yield 1 } }
  const values: unknown[] = [
    {}, [], [[]], { type: 'date' }, { then: () => {} }, { [OSRA_BOX]: 'neither' },
    transfer(new ArrayBuffer(1)), identity({ marked: true }), identity(['marked']),
    asyncIterable, Object.assign([1], asyncIterable),
  ]
  const claims = values.map(value => {
    const proto = Object.getPrototypeOf(value)
    expect(proto === Object.prototype || proto === Array.prototype, 'control: every value is plain').to.equal(true)
    const claimedBy = defaultRevivableModules.find(module => module.isType(value))?.type
    const boxed: unknown = recursiveBox(value as never, context)
    expect(isRevivableBox(boxed) ? boxed.type : undefined).to.equal(claimedBy)
    return claimedBy
  })
  const asked = defaultRevivableModules.filter(module => !('neverPlain' in module)).map(module => module.type)
  expect(asked).to.deep.equal(['transfer', 'identity', 'asyncIterator'])
  expect(claims, 'control: each of them claims some').to.include.members([...asked, undefined])
}

/** An instance of every class this platform has, by name: `instanceof` is all the guards ask. */
const instancesOf = (names: readonly string[]) =>
  names
    .map(name => [name, (globalThis as unknown as Record<string, { prototype: object } | undefined>)[name]] as const)
    .filter((entry): entry is [string, { prototype: object }] => entry[1] !== undefined)
    .map(([name, ctor]) => [name, Object.create(ctor.prototype) as object] as const)

export const onlyTransferablesThatCannotBeClonedMustTransfer = () => {
  const mustTransfer = instancesOf([
    'MessagePort', 'ReadableStream', 'WritableStream', 'TransformStream', 'OffscreenCanvas', 'MediaSourceHandle',
    'MediaStreamTrack', 'MIDIAccess', 'RTCDataChannel', 'WebTransportReceiveStream', 'WebTransportSendStream',
  ])
  const alsoClonable = instancesOf(['ArrayBuffer', 'ImageBitmap', 'AudioData', 'VideoFrame'])
  expect(mustTransfer.length, 'control: ports and streams exist everywhere').to.be.greaterThan(3)
  expect(alsoClonable.length, 'control: so does ArrayBuffer').to.be.greaterThan(0)
  for (const [name, value] of mustTransfer) {
    expect([isTransferable(value), isMustTransfer(value)], name).to.deep.equal([true, true])
  }
  for (const [name, value] of alsoClonable) {
    expect([isTransferable(value), isMustTransfer(value)], name).to.deep.equal([true, false])
  }
  for (const other of [{}, [], Object.create(null), new Date(), new Uint8Array(1), () => {}, 'text', null, undefined]) {
    expect([isTransferable(other), isMustTransfer(other)]).to.deep.equal([false, false])
  }
}
