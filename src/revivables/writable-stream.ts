import type { RevivableContext, BoxBase as BoxBaseType } from './utils.js'
import type { UnderlyingType } from './index.js'
import type { Capable } from '../types.js'

import { BoxBase } from './utils.js'
import { isInTransfer, forceTransfer } from './transfer.js'
import {
  createRevivableChannel,
  holdPort,
  postLast,
  unreadError,
  revive as reviveMessagePort,
  BoxedMessagePort,
} from './message-port.js'

export const type = 'writableStream' as const

/** What the walker need not ask this module about, see `RevivableModule`. */
export const objectsOnly = true
export const neverPlain = true

// outgoing wire shape revive -> box, one per call
export type WriteContext =
  | { type: 'write', chunk: Capable }
  | { type: 'close' }
  | { type: 'abort', reason: Capable }

// reply box -> revive after a write completes, which is what lets writer.write() await
export type WriteAck =
  | { type: 'ack' }
  | { type: 'err', error: string }

export type Msg = WriteContext | WriteAck

export type BoxedWritableStream<T extends WritableStream = WritableStream> =
  & BoxBaseType<typeof type>
  // transferChunks rides the wire because chunks originate on the revive side; old peers ignore it
  & { port: BoxedMessagePort<Msg>, transferChunks?: true }
  & { [UnderlyingType]: T }

export const isType = (value: unknown): value is WritableStream =>
  value instanceof WritableStream

export const box = <T extends WritableStream, T2 extends RevivableContext>(
  value: T,
  context: T2
): BoxedWritableStream<T> => {
  const { localPort, boxedRemote } = createRevivableChannel<Msg>(context)
  const writer = value.getWriter()

  let terminated = false
  const settle = (op: Promise<void>, terminal: boolean) =>
    op
      .then(() => localPort.postMessage({ type: 'ack' }))
      .catch((err) => localPort.postMessage({ type: 'err', error: (err as Error)?.message ?? String(err) }))
      // The transport is gone, and nobody waits for the answer
      .catch(() => {})
      .then(() => {
        if (!terminal) return
        terminated = true
        localPort.close()
      })

  localPort.addEventListener('message', ({ data }) => {
    if (!data || typeof data !== 'object' || !('type' in data)) return
    if (data.type === 'write') settle(writer.write((data as { chunk: Capable }).chunk as any), false)
    else if (data.type === 'close') settle(writer.close(), true)
    else if (data.type === 'abort') settle(writer.abort((data as { reason: Capable }).reason as any), true)
  })
  // A chunk that could not be read ends the stream for its writer, so the sink has to end as well
  localPort.addEventListener('messageerror', event => {
    const error = unreadError(event)
    settle(writer.abort(error).then(() => { throw error }), true)
  })
  // Abnormal channel death: abort the sink and release the writer lock instead of holding both forever.
  localPort.addEventListener('close', () => {
    if (terminated) return
    terminated = true
    writer.abort(new Error('osra: connection closed')).catch(() => {})
  }, { once: true })
  localPort.start()

  return {
    ...BoxBase,
    type,
    port: boxedRemote,
    ...(isInTransfer() ? { transferChunks: true as const } : {}),
  } as BoxedWritableStream<T>
}

export const revive = <T extends BoxedWritableStream, T2 extends RevivableContext>(
  value: T,
  context: T2
): T[UnderlyingType] => {
  const port = reviveMessagePort(value.port, context)
  port.start()

  let over: { error: unknown } | undefined
  let reject = (_error: unknown) => {}
  const end = (error: unknown) => {
    over ??= { error }
    reject(error)
    port.close()
  }
  port.addEventListener('close', () => end(new Error('osra: connection closed')), { once: true })
  // An answer was lost: the chunk may be written or not
  port.addEventListener('messageerror', event => {
    postLast(port, { type: 'abort', reason: undefined })
    end(unreadError(event))
  })

  // The port is shared, so we serialize via a chain - concurrent writes would mis-pair their ack messages.
  let chain: Promise<void> = Promise.resolve()
  const request = (msg: WriteContext): Promise<void> => {
    const next = chain.then(() => new Promise<void>((resolve, _reject) => {
      if (over) {
        _reject(over.error)
        return
      }
      reject = _reject
      port.addEventListener('message', ({ data }) => {
        if (!data || typeof data !== 'object' || !('type' in data)) return
        if ((data as { type: string }).type === 'ack') resolve()
        else if ((data as { type: string }).type === 'err') reject(new Error((data as { error: string }).error))
      }, { once: true })
      try {
        port.postMessage(msg as Msg)
      } catch (error) {
        // A chunk that cannot cross ends the stream here, and the sink over there would never hear of it
        postLast(port, { type: 'abort', reason: error as Capable })
        if (msg.type === 'abort') resolve()
        else reject(error)
      }
    }).finally(holdPort(port, context)))
    // Nothing is asked after a failure or the end
    chain = next.then(() => { if (msg.type !== 'write') port.close() }, end)
    return next
  }

  const transferChunks = value.transferChunks === true
  return new WritableStream({
    write: (chunk) => request({ type: 'write', chunk: (transferChunks ? forceTransfer(chunk) : chunk) as Capable }),
    close: () => request({ type: 'close' }),
    abort: (reason) => request({ type: 'abort', reason: reason as Capable }),
  }) as T[UnderlyingType]
}

const typeCheck = () => {
  const stream = new WritableStream<number>()
  const boxed = box(stream, {} as RevivableContext)
  const revived = revive(boxed, {} as RevivableContext)
  const expected: WritableStream<number> = revived
  // @ts-expect-error - wrong stream type
  const wrongType: WritableStream<string> = revived
  // @ts-expect-error - not a WritableStream
  box('not a stream', {} as RevivableContext)
}
