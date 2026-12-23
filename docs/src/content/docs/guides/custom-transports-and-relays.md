---
title: Custom transports
description: Wrap any channel in an { emit, receive } pair and run osra over it.
---

If osra's default does not fit your needs, osra support custom transports.
The custom transport interface is simplified as such in the
`expose(value, options)`'s `options.transport` parameter.

```ts
type CustomTransport = {
  emit?: (message: Message, transferables?: Transferable[]) => void
  receive?: (listener: (event: Message, messageContext: MessageContext) => void) => void
  isJson?: boolean
  canTransfer?: boolean
}
```

In truth though, the emit and receive functions allows a wider range of type
such as any of the [platform transports](/guides/transports/) allowed values.
This expanded type allows us to properly handle connections through Iframes.

For example, emit needs to `window.parent.postMessage` to the parent window,
while receive listens for messages on `window.addEventListener('message', ...)`.
```ts twoslash
import { expose } from 'osra'
// ---cut---
expose({}, { transport: { emit: window.parent, receive: window } })
```

## `isJson`

`isJson` tells osra whether your channel can carry structured-clone values. Leave `isJson` unset when wrapping a bare WebExtension port so osra can probe for structured-clone support at connection startup, or pass `isJson: false` when structured clone is guaranteed (for example with `"message_serialization": "structured_clone"` on Chrome 148+ or Firefox) to also unlock structured-clone types such as `Blob` and `File` at compile time.

## Channels that carry bytes

Over a JSON transport, an `ArrayBuffer` or typed array crosses as base64 text, a third larger than it is. `cborTransport` sends osra's messages as [CBOR](https://www.rfc-editor.org/rfc/rfc8949) instead, a binary form of JSON that holds buffers as they are. Give it a `WebSocket`, the browser's or one of the `ws` package's on a server, or an `emit` and a `receive` that deal in bytes:

```ts
import { cborTransport, expose } from 'osra'

// over a WebSocket
const remote = await expose<Api>({}, { transport: cborTransport(socket) })

// over anything else that carries bytes, here an FKN room
const remote = await expose<Api>({}, {
  transport: cborTransport({
    emit: bytes => {
      // more than it takes by default, and `send` says so too late for osra
      if (bytes.byteLength > 196_000) throw new RangeError('too large for a room')
      room.send(bytes)
    },
    receive: listener => {
      room.on(event => { if (event.type === 'bytes') listener(event.message.bytes) })
    }
  })
})
```

- Both ends have to use it, since a peer on JSON does not understand the messages.
- It carries [the same types as JSON](/guides/supported-types/), and the type checker holds you to them.
- `emit` gets one whole message as a `Uint8Array`, and `receive` has to hand over whole messages too, as an `ArrayBuffer` or any view of one. Over a raw TCP stream you need to mark where each message ends.
- A `WebSocket` gets `binaryType = 'arraybuffer'`. Text and bytes that are not osra's are ignored, so the channel can carry other traffic.
- A channel may limit the size of a message. An FKN room takes about 196 KB by default and refuses more, so send anything larger as a `ReadableStream`, one chunk per message.
- It shines with binary data: a 3 MB picture crosses as 3 MB instead of 4, and takes a fraction of the time to pack. Large lists of plain records are faster over JSON, which the browser reads and writes natively.

## `canTransfer`

Structured-clone channels that have no transfer list (such as `BroadcastChannel`, WebExtension ports, or custom wrappers around structured `emit` handlers that cannot move `MessagePort`s) must set `canTransfer: false`. Otherwise osra will pass raw `MessagePort`s to `emit`, which fails with `DataCloneError`.

```ts
expose(
  handlers,
  {
    transport: {
      isJson: false,
      canTransfer: false,
      emit: (message) => channel.postMessage(message),
      receive: (listener) => {
        const onMessage = (event: MessageEvent) => listener(event.data, {})
        channel.addEventListener('message', onMessage)
        return () => channel.removeEventListener('message', onMessage)
      },
    },
  },
)
```

When `emit` or `receive` is itself a WebExtension transport or `WebSocket`, osra sets `canTransfer` to `false` automatically.

## Transferables

The second argument to `emit` is the list of values that should be moved instead of copied. Forward it if your channel supports transfer; if your channel has no transfer list at all, set `canTransfer: false` so `MessagePort`s and streams are proxied instead of passed to `postMessage`.

```ts twoslash
import { expose } from 'osra'
// ---cut---
expose(
  {},
  {
    transport: {
      receive: window,
      emit: (message, transferables) =>
        window
          .parent
          .postMessage(message, { transfer: transferables })
    }
  }
)
```

## When a message cannot be sent

`emit` may throw, for example when its socket is closed. The call, stream or promise that the message belongs to then fails with that error.\
Only throw when the message has not left. osra takes it as never sent, and gives its number to the next one.

Messages may overtake each other on the way, osra puts them back in order.\
Only when [a page is shown again](/guides/lifecycle/#coming-back-to-a-page), one that comes more than a second after the others counts as lost.

osra does not look at a promise that `emit` returns. When a channel can refuse a message later, check first what it takes, as with the room above, or end the connection through [`unregisterSignal`](/guides/lifecycle/): the other side waits for the message that is missing.

## Relays

If you ever need to connect two contexts that cannot see each other directly,
use `relay()` to forward osra traffic.
For example, you could forward osra traffic from a worker to an iframe.

```ts twoslash
import { relay } from 'osra'
// ---cut---
const worker = new Worker('')
const iframe = document.querySelector('iframe')!
relay(worker, { emit: iframe.contentWindow!, receive: window })
```

The two sides can be different kinds of channel, like a worker and a `WebSocket`. Wrap the `WebSocket` in [`cborTransport`](#channels-that-carry-bytes) then: a worker sends buffers, `undefined` and `NaN` as they are, and JSON text has no way to write them. For the same reason `cborTransport` on one side does not go with JSON on the other.

```ts title="page.ts"
relay(worker, cborTransport(socket))
```

The worker has to expose with `canTransfer: false`, since a `WebSocket` cannot carry the `MessagePort`s it would otherwise move:

```ts title="worker.ts"
const remote = await expose<Api>({}, {
  transport: { emit: globalThis, receive: globalThis, canTransfer: false }
})
```
