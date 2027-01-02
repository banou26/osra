import type { Capable } from '../types.js'
import type { RevivableContext, BoxBase as BoxBaseType } from './utils.js'
import type { UnderlyingType } from './index.js'

import { BoxBase } from './utils.js'
import { isInTransfer, forceTransfer } from './transfer.js'
import {
  createRevivableChannel,
  holdPort,
  postLast,
  unreadError,
  revive as reviveMessagePort,
  BoxedMessagePort,
  AnyPort
} from './message-port.js'

export const type = 'readableStream' as const

/** What the walker need not ask this module about, see `RevivableModule`. */
export const objectsOnly = true
export const neverPlain = true

export type PullContext =
  | { type: 'pull' }
  | { type: 'cancel', reason?: Capable }
  | { type: 'credit', n: number }

type ChunkMessage<T = unknown> = Promise<ReadableStreamReadResult<T>>

type PushMessage =
  | { type: 'chunk', value: Capable }
  | { type: 'end' }
  | { type: 'error', error: Capable }

type Msg = PullContext | PushMessage | ChunkMessage

export type BoxedReadableStream<T extends ReadableStream = ReadableStream> =
  & BoxBaseType<typeof type>
  & { port: BoxedMessagePort<Msg>, credit?: true }
  & { [UnderlyingType]: T }

export const isType = (value: unknown): value is ReadableStream =>
  value instanceof ReadableStream

export const MAX_CREDIT_WINDOW = 64
const MIN_CREDIT_WINDOW = 2
const INITIAL_CREDIT_WINDOW = 8
const CREDIT_BYTE_BUDGET = 4 * 1024 * 1024

export const box = <T extends ReadableStream, T2 extends RevivableContext>(
  value: T,
  context: T2
): BoxedReadableStream<T> => {
  const { localPort, boxedRemote } = createRevivableChannel<Msg>(context)
  const reader = value.getReader()
  // Captured at box time: transfer(stream) marks each chunk so transferables inside it
  // move instead of copy. Chunks that themselves carry streams re-enter the extent when
  // they are boxed, which is what makes the marker propagate through nested streams.
  const transferChunks = isInTransfer()

  let credit = 0
  let pumping = false
  let finished = false

  const failure = (error: unknown): PushMessage => ({ type: 'error', error: error as Capable })
  const finish = (message: PushMessage) => {
    finished = true
    postLast(localPort, message, failure)
    localPort.close()
  }
  const fail = (error: unknown) => {
    finish(failure(error))
    reader.cancel(error).catch(() => {})
  }

  const pump = async () => {
    if (pumping || finished) return
    pumping = true
    while (credit > 0) {
      let result: ReadableStreamReadResult<unknown>
      try { result = await reader.read() }
      catch (error) {
        if (!finished) finish(failure(error))
        return
      }
      if (finished) return
      if (result.done) {
        finish({ type: 'end' })
        return
      }
      credit--
      const chunk = transferChunks ? forceTransfer(result.value as Capable) : result.value as Capable
      try { localPort.postMessage({ type: 'chunk', value: chunk }) }
      catch (error) {
        fail(error)
        return
      }
    }
    pumping = false
  }

  localPort.addEventListener('message', ({ data }) => {
    if (data instanceof Promise || !('type' in data)) return
    if (data.type === 'pull') {
      // Legacy peer (osra <= 0.5.5): one boxed-Promise round trip per chunk.
      localPort.postMessage(reader.read())
    } else if (data.type === 'credit') {
      credit += data.n
      pump()
    } else if (data.type === 'cancel') {
      finished = true
      reader.cancel(data.reason).catch(() => {})
      localPort.close()
    }
  })
  // A cancel whose reason could not be read, or a message that was lost
  localPort.addEventListener('messageerror', event => { if (!finished) fail(unreadError(event)) })
  localPort.addEventListener('close', () => {
    if (finished) return
    finished = true
    reader.cancel(new Error('osra: connection closed')).catch(() => {})
  }, { once: true })
  localPort.start()

  return { ...BoxBase, type, credit: true, port: boxedRemote } as BoxedReadableStream<T>
}

const byteLength = (value: unknown): number | undefined =>
  ArrayBuffer.isView(value) ? value.byteLength
  : value instanceof ArrayBuffer ? value.byteLength
  : typeof value === 'string' ? value.length * 2
  : typeof Blob !== 'undefined' && value instanceof Blob ? value.size
  : undefined

const reviveCredit = (port: AnyPort<Msg>, context: RevivableContext): ReadableStream => {
  let done = false
  let outstanding = 0
  let averageChunkBytes: number | undefined
  // Pipelined chunks wait here, not in the controller queue - controller.error discards queued chunks, and an early error must not eat delivered data
  const buffered: unknown[] = []
  /** Closes or errors the stream once the chunks before it are read. The first one counts: a chunk that failed to
   *  deserialize and then a clean 'end' is an error, never a silently truncated stream. */
  let end: (() => void) | undefined
  /** Settles the open read. */
  let waiter: (() => void) | undefined
  let controller!: ReadableStreamDefaultController

  // Unmeasurable chunk types (plain objects, Maps, ...) stay at the initial window - jumping to MAX with zero byte accounting is how memory blows up
  const targetWindow = () =>
    averageChunkBytes !== undefined
      ? Math.max(MIN_CREDIT_WINDOW, Math.min(MAX_CREDIT_WINDOW, Math.floor(CREDIT_BYTE_BUDGET / averageChunkBytes)))
      : INITIAL_CREDIT_WINDOW

  const settle = () => {
    waiter?.()
    waiter = undefined
  }

  const endOnceRead = () => {
    // Below 0 a chunk waits in the controller's own queue, its read was released meanwhile: an error would discard it
    if (!end || done || buffered.length || controller.desiredSize! < 0) return
    done = true
    end()
    settle()
    port.close()
  }
  const endWith = (how: () => void) => {
    end ??= how
    endOnceRead()
  }
  const fail = (error: unknown) => endWith(() => controller.error(error))

  // Half-window hysteresis: ~one credit message per target/2 chunks.
  const topUp = () => {
    const target = targetWindow()
    const ahead = outstanding + buffered.length
    if (end || ahead > target / 2) return
    const n = target - ahead
    outstanding += n
    try { port.postMessage({ type: 'credit', n }) }
    catch (error) { fail(error) }
  }

  return new ReadableStream({
    start: (own) => {
      controller = own
      port.addEventListener('message', ({ data }) => {
        if (done || end || data instanceof Promise || !('type' in data)) return
        if (data.type === 'chunk') {
          if (outstanding <= 0) {
            buffered.length = 0
            fail(new Error('osra: stream exceeded its credit window'))
            return
          }
          outstanding--
          const size = byteLength(data.value)
          if (size !== undefined) {
            averageChunkBytes = averageChunkBytes === undefined ? size : averageChunkBytes * 0.875 + size * 0.125
          }
          if (waiter) {
            controller.enqueue(data.value)
            settle()
          } else buffered.push(data.value)
        } else if (data.type === 'end') endWith(() => controller.close())
        else if (data.type === 'error') fail(data.error)
      })
      port.addEventListener('messageerror', event => {
        // The source knows nothing of it, and a MessagePort does not tell it that this end has closed
        if (!done && !end) postLast(port, { type: 'cancel' })
        fail(unreadError(event))
      })
      port.addEventListener('close', () => fail(new Error('osra: connection closed')), { once: true })
      topUp()
    },
    pull: () => {
      const hasChunk = buffered.length > 0
      if (hasChunk) controller.enqueue(buffered.shift())
      endOnceRead()
      topUp()
      if (hasChunk || done) return
      const release = holdPort(port, context)
      return new Promise<void>(resolve => {
        waiter = () => {
          release()
          resolve()
        }
      })
    },
    cancel: (reason) => {
      done = true
      buffered.length = 0
      settle()
      postLast(port, { type: 'cancel', reason: reason as Capable })
      port.close()
    },
    // No queue of its own, so that `pull` means that somebody reads: a stream dropped unread is not held, and cancels its source
  }, { highWaterMark: 0 })
}

const revivePull = (port: AnyPort<Msg>): ReadableStream => {
  let done = false
  return new ReadableStream({
    start: (controller) => {
      port.addEventListener('messageerror', event => {
        if (done) return
        done = true
        try { controller.error(unreadError(event)) } catch {}
        port.close()
      })
      port.addEventListener('close', () => {
        if (done) return
        done = true
        try { controller.error(new Error('osra: connection closed')) } catch {}
      }, { once: true })
    },
    pull: (controller) => new Promise<void>((resolve, reject) => {
      port.addEventListener('message', ({ data }) => {
        if (!(data instanceof Promise)) return
        data
          .then(result => {
            if (result.done) {
              done = true
              controller.close()
              port.postMessage({ type: 'cancel' })
              port.close()
            }
            else controller.enqueue(result.value)
            resolve()
          })
          .catch(error => {
            done = true
            reject(error)
          })
      }, { once: true })
      port.postMessage({ type: 'pull' })
    }),
    cancel: (reason) => {
      done = true
      postLast(port, { type: 'cancel', reason: reason as Capable })
      port.close()
    },
  })
}

export const revive = <T extends BoxedReadableStream, T2 extends RevivableContext>(
  value: T,
  context: T2
): T[UnderlyingType] => {
  const port = reviveMessagePort(value.port, context)
  port.start()
  // A box that doesn't advertise credit (osra <= 0.5.5) cancels on any unknown message, so it must only ever be spoken to in pull
  return (value.credit ? reviveCredit(port, context) : revivePull(port)) as T[UnderlyingType]
}

const typeCheck = () => {
  const stream = new ReadableStream<number>()
  const boxed = box(stream, {} as RevivableContext)
  const revived = revive(boxed, {} as RevivableContext)
  const expected: ReadableStream<number> = revived
  // @ts-expect-error - wrong stream type
  const wrongType: ReadableStream<string> = revived
  // @ts-expect-error - not a ReadableStream
  box('not a stream', {} as RevivableContext)
}
