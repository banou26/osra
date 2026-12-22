---
title: Transport modes
description: Osra's transport layers
---

Osra supports three transport modes:

- JSON mode transporting [JSON](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/JSON) only values.

- CBOR mode, which carries the same values as JSON over a channel that takes bytes, with binary data as it is.

- Structured mode for [structured](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Structured_clone_algorithm) and [transferable](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects) values.

These different modes exist because depending on the [transport](/guides/transports) you want to use, the platform allows us to send the data more efficiently.

If you were to transfer an image from your web page to a web worker, calling [`postMessage()`](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage) with the [transfer](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects) option would allow us to transfer that data instead of copying it, like so:

```ts twoslash title="main.ts"
const worker = new Worker('/worker.ts', { type: 'module' })

const buffer = new ArrayBuffer(1024)
worker.postMessage(buffer, { transfer: [buffer] })
```

This is only possible when the two peers can share the same memory space(the browser's) and those transports are what we call "Structured" [transports](/guides/transports) like the [`Worker`](https://developer.mozilla.org/en-US/docs/Web/API/Worker), [`SharedWorker`](https://developer.mozilla.org/en-US/docs/Web/API/SharedWorker), and [more](/guides/transports).

The other type of transport are called "JSON" [transports](/guides/transports), which includes [`WebSocket`](https://developer.mozilla.org/en-US/docs/Web/API/WebSocket) and WebExtension's [`Port`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/runtime/Port) fallback.

A JSON transport sends binary data as base64 text, a third larger than the data itself. When the channel can carry bytes, wrap it in [`cborTransport`](/guides/custom-transports-and-relays/#channels-that-carry-bytes) on both ends and an `ArrayBuffer` or typed array crosses at its own size.

Wire serialization and transfer-list support are independent: WebExtension ports and custom channels with `canTransfer: false` can use structured clone without a transfer list (sending raw `ArrayBuffer`, `Blob`, `File`, and `RegExp` directly while proxying `MessagePort`s and streams instead of moving them). On WebExtension transports without an explicit `isJson` flag, osra probes at connection startup and upgrades to structured clone automatically on Firefox and on Chrome 148+ / Safari when `"message_serialization": "structured_clone"` is set in `manifest.json`, staying on JSON everywhere else.

Osra will automatically choose the appropriate transport mode for you depending on your transport, so you generally don't have to worry about it.
For cases where you are out of osra's default scope, you can always specify the transport mode manually through osra's [Custom Transport](/guides/custom-transports-and-relays/).
