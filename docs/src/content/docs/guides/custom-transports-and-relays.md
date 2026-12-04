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
