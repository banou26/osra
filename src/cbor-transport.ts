import type { Message } from './types.js'
import type { EmitHandler, MessageContext, ReceiveHandler } from './utils/transport.js'

import { decodeCbor, encodeCbor } from './utils/cbor.js'

/** A channel that carries bytes, one whole message at a time. */
export type ByteChannel = {
  emit: (bytes: Uint8Array<ArrayBuffer>) => void
  /** Hands every message that arrives to `listener`. May return a function that stops doing so. */
  receive: (listener: (bytes: ArrayBuffer | ArrayBufferView, context?: MessageContext) => void) => void | (() => void)
}

/** A WebSocket: the browser's, or one of the `ws` package's on a server. */
export type SocketLike = {
  binaryType: string
  readonly readyState: number
  send: (bytes: Uint8Array<ArrayBuffer>) => void
  addEventListener: {
    (type: 'message', listener: (event: any) => void): void
    (type: 'open', listener: () => void, options: { once: true }): void
  }
  removeEventListener: (type: 'message', listener: (event: any) => void) => void
}

const socketChannel = (socket: SocketLike): ByteChannel => {
  socket.binaryType = 'arraybuffer'
  return {
    emit: bytes => {
      // 0 is CONNECTING
      if (socket.readyState === 0) socket.addEventListener('open', () => socket.send(bytes), { once: true })
      else socket.send(bytes)
    },
    receive: listener => {
      const onMessage = ({ data, source, origin }: MessageEvent) => {
        // the text '1e9' would otherwise become an array of that many bytes
        if (typeof data !== 'string') listener(data, { receiveTransport: socket as WebSocket, source, origin })
      }
      socket.addEventListener('message', onMessage)
      return () => socket.removeEventListener('message', onMessage)
    },
  }
}

/**
 * Sends osra's messages as CBOR instead of JSON text, for a channel that can carry bytes. An ArrayBuffer or typed array
 * then costs its own size instead of a third more. It takes the values a JSON transport takes, and both ends have to use it.
 *
 * ```ts
 * expose(api, { transport: cborTransport(socket) })
 * ```
 *
 * A WebSocket gets `binaryType = 'arraybuffer'`. Text that arrives on it, and bytes that are no osra message, are left alone.
 */
export const cborTransport = (channel: SocketLike | ByteChannel): {
  isJson: true
  rawBuffers: true
  emit: EmitHandler
  receive: ReceiveHandler
} => {
  const byteChannel = 'receive' in channel ? channel : socketChannel(channel)
  return {
    isJson: true,
    rawBuffers: true,
    emit: message => byteChannel.emit(encodeCbor(message)),
    receive: listener => byteChannel.receive((bytes, context = {}) => {
      let message: Message
      try { message = decodeCbor(bytes) as Message } catch { return }
      listener(message, context)
    }),
  }
}
