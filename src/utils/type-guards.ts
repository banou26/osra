import type { Message } from '../types.js'
import type {
  CborTransport, CustomEmitTransport, CustomReceiveTransport,
  CustomTransport, EmitJsonPlatformTransport,
  EmitTransport, JsonPlatformTransport,
  NonTransferablePlatformTransport,
  ReceiveJsonPlatformTransport,
  ReceiveTransport, Transport, WebExtensionTransport
} from './transport.js'
import type {
  WebExtOnConnect, WebExtOnMessage, WebExtPort, WebExtRuntime, WebExtSender
} from './webext-types.js'

import { OSRA_KEY } from '../types.js'
import { getWebExtensionRuntime } from './transport.js'

/** Structural on purpose, never `typeof Float16Array`. That global type exists only in TypeScript's
 *  esnext lib, and naming it here lands it in the SHIPPED declarations, where a consumer on an older
 *  lib gets `Cannot find name 'Float16ArrayConstructor'` inside osra's own .d.ts, and every check
 *  built on the collapsed types degrades with it. Same shape of break as the webextension-polyfill
 *  import 0.6.6 and 0.6.7 shipped; `npm run check-consumer-types-legacy-lib` is the guard. */
type Float16ArrayConstructorLike =
  & (new (buffer: ArrayBufferLike, byteOffset?: number, length?: number) => ArrayBufferView & { readonly length: number })
  & { readonly BYTES_PER_ELEMENT: number }

// Pulled from globalThis so module evaluation does not crash on platforms that have not shipped Float16Array yet (Node <= 23, Chrome <= 134, Firefox <= 128)
const Float16ArrayCtor: Float16ArrayConstructorLike | undefined =
  (globalThis as { Float16Array?: Float16ArrayConstructorLike }).Float16Array

const typedArrayConstructorsByName = {
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float16Array: Float16ArrayCtor,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
} as const

export type TypedArrayType = keyof typeof typedArrayConstructorsByName
export type TypedArrayConstructor = NonNullable<(typeof typedArrayConstructorsByName)[TypedArrayType]>
export type TypedArray = InstanceType<TypedArrayConstructor>

const typedArrayConstructors = Object.values(typedArrayConstructorsByName)

export const typedArrayToType = (value: TypedArray): TypedArrayType => {
  const name = value.constructor.name as TypedArrayType
  if (name in typedArrayConstructorsByName) return name
  // Subclasses (e.g. Node's Buffer extends Uint8Array) resolve to the nearest TypedArray ancestor
  for (const [ancestorName, ctor] of Object.entries(typedArrayConstructorsByName)) {
    if (ctor && value instanceof ctor) return ancestorName as TypedArrayType
  }
  throw new Error('Unknown typed array type')
}

export const typedArrayTypeToTypedArrayConstructor = (value: TypedArrayType): TypedArrayConstructor => {
  const ctor = typedArrayConstructorsByName[value]
  if (!ctor) throw new Error('Unknown typed array type')
  return ctor
}

export const isTypedArray = (value: unknown): value is TypedArray =>
  instanceOfAny(value, typedArrayConstructors)
export const isWebSocket = (value: unknown): value is WebSocket => value instanceof WebSocket
export const isServiceWorkerContainer = (value: unknown): value is ServiceWorkerContainer => !!globalThis.ServiceWorkerContainer && value instanceof ServiceWorkerContainer
export const isServiceWorker = (value: unknown): value is ServiceWorker => !!globalThis.ServiceWorker && value instanceof ServiceWorker
export const isWorker = (value: unknown): value is Worker => !!globalThis.Worker && value instanceof Worker
export type DedicatedWorkerGlobalScopeLike = typeof globalThis & {
  postMessage: (message: unknown, transfer?: Transferable[]) => void
  name: string
}
export const isDedicatedWorker = (value: unknown): value is DedicatedWorkerGlobalScopeLike => {
  const scope = (globalThis as { DedicatedWorkerGlobalScope?: abstract new (...args: never[]) => unknown }).DedicatedWorkerGlobalScope
  return !!scope && value instanceof scope
}
export const isSharedWorker = (value: unknown): value is SharedWorker => !!globalThis.SharedWorker && value instanceof SharedWorker
const isMessagePort = (value: unknown): value is MessagePort => value instanceof MessagePort

export const isOsraMessage = (value: unknown): value is Message =>
  !!value
  && typeof value === 'object'
  && OSRA_KEY in value
  && !!value[OSRA_KEY]

type AnyConstructor = abstract new (...args: any[]) => unknown

/** True if `value` is an instance of any of the given constructors.
 *  Tolerates undefined entries (constructors missing on this platform). */
export const instanceOfAny = (value: unknown, ctors: readonly (AnyConstructor | undefined)[]): boolean => {
  // `instanceof` is false for every primitive by definition, and this runs on every leaf of every
  // boxed value, several times over, so the walk should not pay for a dozen prototype lookups to
  // learn that a string is not an ImageBitmap.
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false
  for (const ctor of ctors) if (ctor && value instanceof ctor) return true
  return false
}

export const isSharedArrayBuffer = (value: unknown): boolean =>
  instanceOfAny(value, [globalThis.SharedArrayBuffer])

// Some entries are also clonable (ArrayBuffer, ImageBitmap, …) - outside a `transfer` box they fall back to clone
export const isTransferable = (value: unknown): value is Transferable =>
  instanceOfAny(value, [
    globalThis.ArrayBuffer,
    globalThis.MessagePort,
    globalThis.ReadableStream,
    globalThis.WritableStream,
    globalThis.TransformStream,
    globalThis.ImageBitmap,
    globalThis.OffscreenCanvas,
    (globalThis as { AudioData?: abstract new (...args: any[]) => unknown }).AudioData,
    (globalThis as { VideoFrame?: abstract new (...args: any[]) => unknown }).VideoFrame,
    (globalThis as { MediaSourceHandle?: abstract new (...args: any[]) => unknown }).MediaSourceHandle,
    (globalThis as { MediaStreamTrack?: abstract new (...args: any[]) => unknown }).MediaStreamTrack,
    (globalThis as { MIDIAccess?: abstract new (...args: any[]) => unknown }).MIDIAccess,
    (globalThis as { RTCDataChannel?: abstract new (...args: any[]) => unknown }).RTCDataChannel,
    (globalThis as { WebTransportReceiveStream?: abstract new (...args: any[]) => unknown }).WebTransportReceiveStream,
    (globalThis as { WebTransportSendStream?: abstract new (...args: any[]) => unknown }).WebTransportSendStream,
  ])

// Structured clone can't copy these, so they must go on the transfer list - opt-in or not.
export const isMustTransfer = (value: unknown): value is Transferable =>
  instanceOfAny(value, [
    globalThis.MessagePort,
    globalThis.ReadableStream,
    globalThis.WritableStream,
    globalThis.TransformStream,
    globalThis.OffscreenCanvas,
    (globalThis as { MediaSourceHandle?: abstract new (...args: any[]) => unknown }).MediaSourceHandle,
    (globalThis as { MediaStreamTrack?: abstract new (...args: any[]) => unknown }).MediaStreamTrack,
    (globalThis as { MIDIAccess?: abstract new (...args: any[]) => unknown }).MIDIAccess,
    (globalThis as { RTCDataChannel?: abstract new (...args: any[]) => unknown }).RTCDataChannel,
    (globalThis as { WebTransportReceiveStream?: abstract new (...args: any[]) => unknown }).WebTransportReceiveStream,
    (globalThis as { WebTransportSendStream?: abstract new (...args: any[]) => unknown }).WebTransportSendStream,
  ])

export type { WebExtRuntime, WebExtPort, WebExtSender, WebExtOnConnect, WebExtOnMessage, WebExtEvent, WebExtGlobal } from './webext-types.js'

export const isWebExtensionRuntime = (value: unknown): value is WebExtRuntime => {
  const runtime = getWebExtensionRuntime()
  if (!runtime) return false
  return value === runtime
}

export const isWebExtensionPort = (value: unknown, connectPort: boolean = false): value is WebExtPort => {
  if (!value || typeof value !== 'object') return false
  // prevents a SecurityError when `value` is a cross-origin window - the property probes below would throw; no test covers this guard (the cross-origin tests only cover isJsonOnlyTransport and normalizeTransport), so it reads as dead code
  if (isWindow(value)) return false
  if (!('name' in value) || !('disconnect' in value) || !('postMessage' in value)) return false
  if (!connectPort) return true
  return 'sender' in value && 'onMessage' in value && 'onDisconnect' in value
}

const hasListenerApi = (value: unknown): boolean =>
  !!value
  && typeof value === 'object'
  && !isWindow(value)
  && 'addListener' in value
  && 'hasListener' in value
  && 'removeListener' in value

// Identity-compare against runtime.onConnect - structural checks can't distinguish onConnect from onMessage, which share the exact same shape
export const isWebExtensionOnConnect = (value: unknown): value is WebExtOnConnect => {
  const runtime = getWebExtensionRuntime()
  if (!runtime) return false
  return value === runtime.onConnect || value === runtime.onConnectExternal
}

export const isWebExtensionOnMessage = (value: unknown): value is WebExtOnMessage =>
  hasListenerApi(value)

export const isWindow = (value: unknown): value is Window => {
  if (!value || typeof value !== 'object') return false
  try {
    return 'window' in value && value.window === value
  } catch {
    // Cross-origin Window access can throw SecurityError - fall back to a shape probe over properties that don't trigger the security check
    try {
      return 'closed' in value
        && typeof value.closed === 'boolean'
        && 'close' in value
        && typeof value.close === 'function'
    } catch {
      return false
    }
  }
}

// Custom transports must be plain objects: Node's worker_threads MessagePort (an EventEmitter) has an inherited `emit` and would otherwise be misclassified
const isPlainObjectShape = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object') return false
  // a cross-origin window's [[GetPrototypeOf]] returns null, which would pass the proto check
  if (isWindow(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export const isEmitJsonOnlyTransport = (value: unknown): value is EmitJsonPlatformTransport =>
     isWebSocket(value)
  || isWebExtensionPort(value)
  || isWebExtensionRuntime(value)

export const isReceiveJsonOnlyTransport = (value: unknown): value is ReceiveJsonPlatformTransport =>
     isWebSocket(value)
  || isWebExtensionPort(value)
  || isWebExtensionOnConnect(value)
  || isWebExtensionOnMessage(value)
  || isWebExtensionRuntime(value)

export const isWebExtensionTransport = (value: unknown): value is WebExtensionTransport =>
     isWebExtensionPort(value)
  || isWebExtensionRuntime(value)
  || isWebExtensionOnConnect(value)
  || isWebExtensionOnMessage(value)

export const isNonTransferablePlatformTransport = (value: unknown): value is NonTransferablePlatformTransport =>
     isWebSocket(value)
  || isWebExtensionTransport(value)

type IsJsonPlatform<T> =
  0 extends 1 & T ? false
  : [T] extends [EmitJsonPlatformTransport | ReceiveJsonPlatformTransport] ? true
  : false

type IsJsonOnlyReceive<T> =
  T extends { receive: infer TReceive }
    ? IsJsonPlatform<TReceive> extends true ? true : false
    : false

const isCborEndpoint = (value: unknown): value is WebSocket | ((...args: any[]) => unknown) =>
  typeof value === 'function' || isWebSocket(value)

export type IsCborTransport<T extends Transport> =
  0 extends 1 & T ? false
  : T extends { encoding: 'cbor' } ? true
  : false

export const isCborTransport = (value: unknown): value is CborTransport => {
  if (!isPlainObjectShape(value) || value.encoding !== 'cbor') return false
  if (value.isJson !== undefined || value.canTransfer !== undefined) return false
  const hasEmit = 'emit' in value && value.emit !== undefined
  const hasReceive = 'receive' in value && value.receive !== undefined
  if (!hasEmit && !hasReceive) return false
  if (hasEmit && !isCborEndpoint(value.emit)) return false
  if (hasReceive && !isCborEndpoint(value.receive)) return false
  return true
}

/** Whether a transport serializes with JSON. This is about the WIRE FORMAT only (base64 buffers,
 *  boxed `undefined`/`NaN`, no Blob); whether it has a transfer list is `canTransferTransport`.
 *  CBOR transports use `encoding: 'cbor'` and return `false` here even when wrapping a WebSocket.
 *  A bare WebExtension transport (or a custom wrapper around one with no `isJson` flag) answers
 *  `true` here even though a connection over it may negotiate structured clone at runtime, because
 *  JSON is what it falls back to. */
export type IsJsonOnlyTransport<T extends Transport> =
  IsCborTransport<T> extends true ? false
  : T extends JsonPlatformTransport ? true
  : T extends { isJson: false } ? false
  : T extends { emit: infer TEmit }
    ? IsJsonPlatform<TEmit> extends true ? true : IsJsonOnlyReceive<T>
  : IsJsonOnlyReceive<T>

export const isJsonOnlyTransport = (value: unknown): value is Extract<Transport, JsonPlatformTransport> => {
  if (isEmitJsonOnlyTransport(value) || isReceiveJsonOnlyTransport(value)) return true
  if (!isPlainObjectShape(value)) return false
  if (value.encoding === 'cbor') return false
  if (value.isJson === true) return true
  if (value.isJson === false) return false
  return isEmitJsonOnlyTransport(value.emit)
    || isReceiveJsonOnlyTransport(value.emit)
    || isEmitJsonOnlyTransport(value.receive)
    || isReceiveJsonOnlyTransport(value.receive)
}

// an `any` member would otherwise read as a non-transferable platform transport
type IsNonTransferablePlatform<T> =
  0 extends 1 & T ? false
  : [T] extends [NonTransferablePlatformTransport] ? true
  : false

/** Whether a transport has a transfer list. `false` for CBOR transports, for JSON transports,
 *  for WebSocket and the WebExtension transports, and for a custom transport that says
 *  `canTransfer: false` or embeds one of those as its `emit` or `receive`. */
export type CanTransferTransport<T extends Transport> =
  IsCborTransport<T> extends true ? false
  : T extends JsonPlatformTransport ? false
  : T extends { canTransfer: false } ? false
  : T extends { emit: infer TEmit } ? IsNonTransferablePlatform<TEmit> extends true ? false : CanTransferReceive<T>
  : CanTransferReceive<T>

type CanTransferReceive<T> =
  T extends { receive: infer TReceive }
    ? IsNonTransferablePlatform<TReceive> extends true ? false : true
    : true

export const canTransferTransport = (value: unknown): boolean => {
  if (isJsonOnlyTransport(value)) return false
  if (!isPlainObjectShape(value)) return true
  if (value.encoding === 'cbor') return false
  if (value.canTransfer === false) return false
  return !isNonTransferablePlatformTransport(value.emit)
    && !isNonTransferablePlatformTransport(value.receive)
}

export const isEmitTransport = (value: unknown): value is EmitTransport =>
     isWindow(value)
  || isEmitJsonOnlyTransport(value)
  || isServiceWorker(value)
  || isWorker(value)
  || isDedicatedWorker(value)
  || isSharedWorker(value)
  || isMessagePort(value)
  || isCustomEmitTransport(value)

export function assertEmitTransport(transport: Transport): asserts transport is EmitTransport {
  if (!isEmitTransport(transport)) throw new Error('Transport is not emitable')
}

export const isReceiveTransport = (value: unknown): value is ReceiveTransport =>
     isWindow(value)
  || isReceiveJsonOnlyTransport(value)
  || isServiceWorkerContainer(value)
  || isWorker(value)
  || isDedicatedWorker(value)
  || isSharedWorker(value)
  || isMessagePort(value)
  || isCustomReceiveTransport(value)

export function assertReceiveTransport(transport: Transport): asserts transport is ReceiveTransport {
  if (!isReceiveTransport(transport)) throw new Error('Transport is not receiveable')
}

export const isCustomEmitTransport = (value: unknown): value is CustomEmitTransport => {
  if (!isPlainObjectShape(value)) return false
  if (!('emit' in value)) return false
  if (value.encoding === 'cbor') {
    return value.isJson === undefined
      && value.canTransfer === undefined
      && isCborEndpoint(value.emit)
  }
  return isEmitTransport(value.emit) || typeof value.emit === 'function'
}

export const isCustomReceiveTransport = (value: unknown): value is CustomReceiveTransport => {
  if (!isPlainObjectShape(value)) return false
  if (!('receive' in value)) return false
  if (value.encoding === 'cbor') {
    return value.isJson === undefined
      && value.canTransfer === undefined
      && isCborEndpoint(value.receive)
  }
  return isReceiveTransport(value.receive) || typeof value.receive === 'function'
}

export const isCustomTransport = (value: unknown): value is CustomTransport =>
     isCustomEmitTransport(value)
  || isCustomReceiveTransport(value)

export const isTransport = (value: unknown): value is Transport =>
     isEmitTransport(value)
  || isReceiveTransport(value)
  || isCustomTransport(value)
  || isJsonOnlyTransport(value)
