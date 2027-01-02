import { cborTransport, expose } from '../../src/index'
import type {
  Capable, Structurable, Jsonable, Remote,
  RevivableModule, RevivableContext, BoxBase,
  DeepReplaceWithBox, ReplaceWithBox,
} from '../../src/index'
import type {
  CanTransferTransport, IsJsonOnlyTransport,
  WebExtOnConnect, WebExtOnMessage, WebExtPort, WebExtRuntime,
} from '../../src/index'
import type { BoxedBuffer } from '../../src/revivables/utils'
import type { BoxedMap } from '../../src/revivables/map'
import type { BoxedSet } from '../../src/revivables/set'
import type { DefaultRevivableModule } from '../../src/revivables'

// none of these run at runtime - TypeScript's errors are the test results

const _exposeWrappedJsonChecks = () => {
  const port = {} as WebExtPort
  const ws = {} as WebSocket
  // @ts-expect-error wrapped port without isJson is JSON at compile time, so File must be rejected
  expose({ file: new File([], '') }, { transport: { emit: port, receive: port } })
  // @ts-expect-error wrapped WebSocket without isJson is JSON at compile time, so File must be rejected
  expose({ file: new File([], '') }, { transport: { emit: ws, receive: ws } })
  expose({ file: new File([], '') }, { transport: { isJson: false, emit: port, receive: port } })
  // @ts-expect-error wrapped port with isJson: false still cannot send a transfer-only TransformStream
  expose({ pipe: new TransformStream() }, { transport: { isJson: false, emit: port, receive: port } })
}

const _exposeCborChecks = () => {
  const ws = {} as WebSocket
  const channel = cborTransport({
    emit: bytes => ws.send(bytes),
    receive: listener => { ws.onmessage = event => listener(event.data as ArrayBuffer) },
  })
  expose({ save: async (bytes: Uint8Array, at: Date) => bytes.length + at.getTime() }, { transport: cborTransport(ws) })
  expose({ save: async (bytes: Uint8Array, at: Date) => bytes.length + at.getTime() }, { transport: channel })
  // @ts-expect-error CBOR carries what JSON does, so File must be rejected
  expose({ file: new File([], '') }, { transport: cborTransport(ws) })
  // @ts-expect-error a page's window carries no bytes
  cborTransport(window)
  // callers with an emit and a receive of their own keep the types of both parameters
  expose({}, { transport: { emit: message => { message.uuid satisfies string }, receive: listener => { listener satisfies Function } } })
}

type Expect<T extends true> = T
type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
    ? true
    : false
type Assignable<From, To> = From extends To ? true : false

type _JsonablePositives = [
  Expect<Assignable<string, Jsonable>>,
  Expect<Assignable<number, Jsonable>>,
  Expect<Assignable<boolean, Jsonable>>,
  Expect<Assignable<null, Jsonable>>,
  Expect<Assignable<{ foo: string }, Jsonable>>,
  Expect<Assignable<string[], Jsonable>>,
]

type _StructurablePositives = [
  Expect<Assignable<bigint, Structurable>>,
  Expect<Assignable<Date, Structurable>>,
  Expect<Assignable<RegExp, Structurable>>,
  Expect<Assignable<File, Structurable>>,
  Expect<Assignable<ArrayBuffer, Structurable>>,
  Expect<Assignable<Uint8Array, Structurable>>,
  Expect<Assignable<Map<string, number>, Structurable>>,
  Expect<Assignable<Set<number>, Structurable>>,
  Expect<Assignable<undefined, Structurable>>,
]

type _CapablePositives = [
  Expect<Assignable<bigint, Capable>>,
  Expect<Assignable<Promise<number>, Capable>>,
  Expect<Assignable<() => number, Capable>>,
  Expect<Assignable<MessagePort, Capable>>,
  Expect<Assignable<ReadableStream, Capable>>,
  Expect<Assignable<AbortSignal, Capable>>,
  Expect<Assignable<EventTarget, Capable>>,
  Expect<Assignable<Map<string, Promise<bigint>>, Capable>>,
  Expect<Assignable<Set<Date>, Capable>>,
  Expect<Assignable<{ nested: { deeper: { fn: () => Promise<number> } } }, Capable>>,
  Expect<Assignable<Array<Map<string, Promise<number>>>, Capable>>,
]

// any function type IS Capable via the function revivable: the CapableFunction constraint is
// applied at expose() call sites, not on Capable membership in general
type _CapableNegatives = [
  Expect<Equals<WeakMap<object, string> extends Capable ? true : false, false>>,
  Expect<Equals<WeakSet<object> extends Capable ? true : false, false>>,
]

type _CapableSymbol = [
  Expect<Assignable<symbol, Capable>>,
]

type JsonCtx = RevivableContext & { transport: { isJson: true; emit: any; receive: any } }
type CloneCtx = RevivableContext & { transport: typeof window }

type _CapableCloneCtxPositives = [
  Expect<Assignable<Blob, Capable<DefaultRevivableModule[], CloneCtx>>>,
  Expect<Assignable<File, Capable<DefaultRevivableModule[], CloneCtx>>>,
  Expect<Assignable<RegExp, Capable<DefaultRevivableModule[], CloneCtx>>>,
  Expect<Assignable<ImageData, Capable<DefaultRevivableModule[], CloneCtx>>>,
]

type _CapableJsonCtxNegatives = [
  Expect<Equals<RegExp extends Capable<DefaultRevivableModule[], JsonCtx> ? true : false, false>>,
  Expect<Equals<ImageData extends Capable<DefaultRevivableModule[], JsonCtx> ? true : false, false>>,
  Expect<Equals<Blob extends Capable<DefaultRevivableModule[], JsonCtx> ? true : false, false>>,
  Expect<Equals<File extends Capable<DefaultRevivableModule[], JsonCtx> ? true : false, false>>,
]

type _CapableJsonCtxPositives = [
  Expect<Assignable<bigint, Capable<DefaultRevivableModule[], JsonCtx>>>,
  Expect<Assignable<Date, Capable<DefaultRevivableModule[], JsonCtx>>>,
  Expect<Assignable<URL, Capable<DefaultRevivableModule[], JsonCtx>>>,
  Expect<Assignable<URLSearchParams, Capable<DefaultRevivableModule[], JsonCtx>>>,
  Expect<Assignable<Map<string, number>, Capable<DefaultRevivableModule[], JsonCtx>>>,
  Expect<Assignable<Set<number>, Capable<DefaultRevivableModule[], JsonCtx>>>,
  Expect<Assignable<Promise<number>, Capable<DefaultRevivableModule[], JsonCtx>>>,
  Expect<Assignable<() => number, Capable<DefaultRevivableModule[], JsonCtx>>>,
  Expect<Assignable<symbol, Capable<DefaultRevivableModule[], JsonCtx>>>,
]

// Serialization and having a transfer list are separate. A WebExtension port has neither by type:
// a connection over a bare one may settle on structured clone at runtime, so the compile-time check
// stays on what it falls back to, JSON. Saying `isJson: false` moves it to structured clone, and the
// port still has no transfer list.
type MessageHandlers = { emit: (message: unknown) => void, receive: (listener: unknown) => void }
type WrappedPort = { emit: WebExtPort, receive: WebExtPort }
type WrappedWebSocket = { emit: WebSocket, receive: WebSocket }
type BinaryPort = { isJson: false, emit: WebExtPort, receive: WebExtPort }
type CloneOnly = { isJson: false, canTransfer: false } & MessageHandlers

type _IsJsonOnlyTransport = [
  Expect<Equals<IsJsonOnlyTransport<WebExtPort>, true>>,
  Expect<Equals<IsJsonOnlyTransport<WebExtRuntime>, true>>,
  Expect<Equals<IsJsonOnlyTransport<WebExtOnConnect>, true>>,
  Expect<Equals<IsJsonOnlyTransport<WebExtOnMessage>, true>>,
  Expect<Equals<IsJsonOnlyTransport<WebSocket>, true>>,
  Expect<Equals<IsJsonOnlyTransport<WrappedPort>, true>>,
  Expect<Equals<IsJsonOnlyTransport<WrappedWebSocket>, true>>,
  Expect<Equals<IsJsonOnlyTransport<{ emit: typeof window, receive: WebExtPort }>, true>>,
  Expect<Equals<IsJsonOnlyTransport<{ isJson: true } & MessageHandlers>, true>>,
  Expect<Equals<IsJsonOnlyTransport<{ isJson: true, emit: WebExtPort, receive: WebExtPort }>, true>>,
  Expect<Equals<IsJsonOnlyTransport<BinaryPort>, false>>,
  Expect<Equals<IsJsonOnlyTransport<{ isJson: false, emit: WebSocket, receive: WebSocket }>, false>>,
  Expect<Equals<IsJsonOnlyTransport<CloneOnly>, false>>,
  Expect<Equals<IsJsonOnlyTransport<MessageHandlers>, false>>,
  Expect<Equals<IsJsonOnlyTransport<Window>, false>>,
  Expect<Equals<IsJsonOnlyTransport<MessagePort>, false>>,
]

type _CanTransferTransport = [
  Expect<Equals<CanTransferTransport<Window>, true>>,
  Expect<Equals<CanTransferTransport<Worker>, true>>,
  Expect<Equals<CanTransferTransport<MessagePort>, true>>,
  Expect<Equals<CanTransferTransport<MessageHandlers>, true>>,
  Expect<Equals<CanTransferTransport<{ isJson: false, canTransfer: true } & MessageHandlers>, true>>,
  Expect<Equals<CanTransferTransport<{ isJson: false, emit: Window, receive: Window }>, true>>,
  Expect<Equals<CanTransferTransport<{ emit: any, receive: any }>, true>>,
  Expect<Equals<CanTransferTransport<WebSocket>, false>>,
  Expect<Equals<CanTransferTransport<WebExtPort>, false>>,
  Expect<Equals<CanTransferTransport<WebExtRuntime>, false>>,
  Expect<Equals<CanTransferTransport<WebExtOnConnect>, false>>,
  Expect<Equals<CanTransferTransport<WebExtOnMessage>, false>>,
  Expect<Equals<CanTransferTransport<{ isJson: true } & MessageHandlers>, false>>,
  Expect<Equals<CanTransferTransport<CloneOnly>, false>>,
  Expect<Equals<CanTransferTransport<{ canTransfer: false } & MessageHandlers>, false>>,
  Expect<Equals<CanTransferTransport<BinaryPort>, false>>,
  Expect<Equals<CanTransferTransport<WrappedPort>, false>>,
  Expect<Equals<CanTransferTransport<{ isJson: false, emit: WebSocket, receive: WebSocket }>, false>>,
  Expect<Equals<CanTransferTransport<{ isJson: false, emit: WebExtRuntime }>, false>>,
  Expect<Equals<CanTransferTransport<{ isJson: false, receive: WebExtOnMessage }>, false>>,
  Expect<Equals<CanTransferTransport<{ isJson: false, emit: Window, receive: WebExtPort }>, false>>,
]

type CloneOnlyCtx = RevivableContext & { transport: CloneOnly }
type BinaryPortCtx = RevivableContext & { transport: BinaryPort }
type BarePortCtx = RevivableContext & { transport: WebExtPort }
type WrappedPortCtx = RevivableContext & { transport: WrappedPort }
type WrappedWebSocketCtx = RevivableContext & { transport: WrappedWebSocket }

// structured clone without a transfer list: everything that clones, and everything osra carries over
// its own channel, but nothing that can only be moved
type _CapableWithoutTransferPositives = [
  Expect<Assignable<Blob, Capable<DefaultRevivableModule[], CloneOnlyCtx>>>,
  Expect<Assignable<File, Capable<DefaultRevivableModule[], CloneOnlyCtx>>>,
  Expect<Assignable<RegExp, Capable<DefaultRevivableModule[], CloneOnlyCtx>>>,
  Expect<Assignable<ImageBitmap, Capable<DefaultRevivableModule[], CloneOnlyCtx>>>,
  Expect<Assignable<Uint8Array, Capable<DefaultRevivableModule[], CloneOnlyCtx>>>,
  Expect<Assignable<MessagePort, Capable<DefaultRevivableModule[], CloneOnlyCtx>>>,
  Expect<Assignable<ReadableStream, Capable<DefaultRevivableModule[], CloneOnlyCtx>>>,
  Expect<Assignable<WritableStream, Capable<DefaultRevivableModule[], CloneOnlyCtx>>>,
  Expect<Assignable<() => Promise<number>, Capable<DefaultRevivableModule[], CloneOnlyCtx>>>,
  Expect<Assignable<{ file: File, stream: ReadableStream }, Capable<DefaultRevivableModule[], BinaryPortCtx>>>,
]

// What can only be moved. An EventTarget subclass (OffscreenCanvas, RTCDataChannel) is not in this
// list on any transport, JSON included: the eventTarget module makes every EventTarget Capable.
type _CapableWithoutTransferNegatives = [
  Expect<Equals<TransformStream extends Capable<DefaultRevivableModule[], CloneOnlyCtx> ? true : false, false>>,
  Expect<Equals<TransformStream extends Capable<DefaultRevivableModule[], BinaryPortCtx> ? true : false, false>>,
  Expect<Equals<{ pipe: TransformStream } extends Capable<DefaultRevivableModule[], CloneOnlyCtx> ? true : false, false>>,
  // and with a transfer list it crosses
  Expect<Assignable<TransformStream, Capable<DefaultRevivableModule[], CloneCtx>>>,
  // a VideoFrame can be cloned as well as moved, like the ImageBitmap above
  Expect<Assignable<VideoFrame, Capable<DefaultRevivableModule[], CloneOnlyCtx>>>,
  Expect<Assignable<AudioData, Capable<DefaultRevivableModule[], CloneOnlyCtx>>>,
]

// a port handed over without `isJson` is checked as JSON, bare or wrapped
type _CapableBarePort = [
  Expect<Equals<File extends Capable<DefaultRevivableModule[], BarePortCtx> ? true : false, false>>,
  Expect<Equals<Blob extends Capable<DefaultRevivableModule[], BarePortCtx> ? true : false, false>>,
  Expect<Equals<File extends Capable<DefaultRevivableModule[], WrappedPortCtx> ? true : false, false>>,
  Expect<Equals<Blob extends Capable<DefaultRevivableModule[], WrappedPortCtx> ? true : false, false>>,
  Expect<Equals<File extends Capable<DefaultRevivableModule[], WrappedWebSocketCtx> ? true : false, false>>,
  Expect<Equals<Blob extends Capable<DefaultRevivableModule[], WrappedWebSocketCtx> ? true : false, false>>,
  Expect<Assignable<Uint8Array, Capable<DefaultRevivableModule[], BarePortCtx>>>,
  Expect<Assignable<ReadableStream, Capable<DefaultRevivableModule[], BarePortCtx>>>,
  Expect<Assignable<Uint8Array, Capable<DefaultRevivableModule[], WrappedPortCtx>>>,
]

type _BoxedBuffer = [
  Expect<Equals<BoxedBuffer<BarePortCtx>, { base64Buffer: string }>>,
  Expect<Equals<BoxedBuffer<WrappedPortCtx>, { base64Buffer: string }>>,
  Expect<Equals<BoxedBuffer<WrappedWebSocketCtx>, { base64Buffer: string }>>,
  Expect<Equals<BoxedBuffer<JsonCtx>, { base64Buffer: string }>>,
  Expect<Assignable<{ arrayBuffer: ArrayBuffer }, BoxedBuffer<BinaryPortCtx>>>,
  Expect<Assignable<{ arrayBuffer: ArrayBuffer }, BoxedBuffer<CloneOnlyCtx>>>,
]

// Function & Promise box-replacement aren't asserted here: TS's inference of `infer B` over a
// generic `box<T>(...)` signature loses the parameter on the way through `FindMatchingBox`

type _ReplaceMap =
  ReplaceWithBox<Map<string, number>, DefaultRevivableModule>
type _CheckMapReplaced = Expect<
  _ReplaceMap extends BoxBase<'map'> ? true : false
>

type _ReplaceSet =
  ReplaceWithBox<Set<number>, DefaultRevivableModule>
type _CheckSetReplaced = Expect<
  _ReplaceSet extends BoxBase<'set'> ? true : false
>

type _ReplaceBigInt =
  ReplaceWithBox<bigint, DefaultRevivableModule>
type _CheckBigIntReplaced = Expect<
  _ReplaceBigInt extends BoxBase<'bigint'> ? true : false
>

type _PlainPassthrough = ReplaceWithBox<{ foo: string }, DefaultRevivableModule>
type _CheckPlainPassthrough = Expect<
  Equals<_PlainPassthrough, { foo: string }>
>

type _DeepReplaceObjMap =
  DeepReplaceWithBox<{ m: Map<string, number>, plain: string }, DefaultRevivableModule>
type _CheckDeepObjMap = Expect<
  _DeepReplaceObjMap extends { m: BoxBase<'map'>, plain: string } ? true : false
>

type _DeepReplaceArrMap =
  DeepReplaceWithBox<Array<Map<string, number>>, DefaultRevivableModule>
type _CheckDeepArrMap = Expect<
  _DeepReplaceArrMap extends Array<BoxBase<'map'>> ? true : false
>

type Point = { x: number; y: number }
type BoxedPoint = BoxBase<'point'> & { x: number; y: number }

const pointModule = {
  type: 'point' as const,
  isType: (value: unknown): value is Point =>
    !!value && typeof value === 'object' && 'x' in value && 'y' in value,
  box: (value: Point, _ctx: RevivableContext): BoxedPoint =>
    ({ __OSRA_BOX__: 'revivable' as const, type: 'point' as const, x: value.x, y: value.y }),
  revive: (value: BoxedPoint, _ctx: RevivableContext): Point =>
    ({ x: value.x, y: value.y }),
} as const satisfies RevivableModule

type _PointTypeLiteral = Expect<Equals<typeof pointModule.type, 'point'>>

export const __types = () => null as unknown as
  | [_JsonablePositives, _StructurablePositives, _CapablePositives, _CapableNegatives, _CapableSymbol]
  | [_CheckMapReplaced, _CheckSetReplaced, _CheckBigIntReplaced]
  | [_CheckPlainPassthrough, _CheckDeepObjMap, _CheckDeepArrMap]
  | [_PointTypeLiteral]
  | [_IsJsonOnlyTransport, _CanTransferTransport, _BoxedBuffer]
  | [_CapableWithoutTransferPositives, _CapableWithoutTransferNegatives, _CapableBarePort]

// A Map, a Set and a ReadableStream carry values through the same box/revive path as anything else,
// so their contents come out in remote shape: functions inside them are promise-returning here.
type _RemoteContainers = [
  Expect<Equals<Remote<Map<string, () => number>>, Map<string, () => Promise<number>>>>,
  Expect<Equals<Remote<Set<() => number>>, Set<() => Promise<number>>>>,
  Expect<Equals<Remote<ReadableStream<() => number>>, ReadableStream<() => Promise<number>>>>,
  Expect<Equals<Remote<Map<string, number>>, Map<string, number>>>,
  // written into, not read out of: the chunks you write are local values
  Expect<Equals<Remote<WritableStream<() => number>>, WritableStream<() => number>>>,
]

// An EventTarget subclass arrives as a listener-only façade, so Remote must not keep promising its
// own members. MessagePort and AbortSignal are the exceptions: osra revives those as themselves.
declare class Emitter extends EventTarget {
  emit(): void
}
type _RemoteEventTargets = [
  Expect<Equals<Remote<Emitter>, EventTarget>>,
  Expect<Equals<Remote<EventTarget>, EventTarget>>,
  Expect<Equals<Remote<MessagePort>, MessagePort>>,
  Expect<Equals<Remote<AbortSignal>, AbortSignal>>,
  Expect<Equals<Remote<URL>, URL>>,
  Expect<Equals<Remote<URLSearchParams>, URLSearchParams>>,
]

// `expose` itself, on the transports the two properties separate
declare const port: WebExtPort
const exposeTypeChecks = () => {
  const handlers = { emit: (_message: unknown) => {}, receive: (_listener: unknown) => {} }

  expose({ file: new File([], ''), stream: new ReadableStream(), fn: async () => 1 }, { transport: { isJson: false, emit: port, receive: port } })
  expose({ file: new File([], ''), port: new MessageChannel().port1 }, { transport: { isJson: false, canTransfer: false, ...handlers } })
  expose({ bytes: new Uint8Array(1), fn: async () => 1 }, { transport: port })
  expose({ bytes: new Uint8Array(1), fn: async () => 1 }, { transport: { emit: port, receive: port } })

  // @ts-expect-error a File on a bare port is checked as JSON, which is what the port may fall back to
  expose({ file: new File([], '') }, { transport: port })
  // @ts-expect-error a TransformStream can only be transferred, and a port has no transfer list
  expose({ pipe: new TransformStream() }, { transport: { isJson: false, emit: port, receive: port } })
  // @ts-expect-error nor has a custom transport that says so
  expose({ pipe: new TransformStream() }, { transport: { isJson: false, canTransfer: false, ...handlers } })
  expose({ pipe: new TransformStream() }, { transport: { isJson: false, ...handlers } })
}
void exposeTypeChecks
