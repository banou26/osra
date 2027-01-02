import type { Capable } from '../types.js'
import type { UnderlyingType, RevivableContext, BoxBase as BoxBaseType } from './utils.js'

import { BoxBase } from './utils.js'
import { recursiveRevive } from './index.js'
import { EventChannel, type EventPort } from '../utils/event-channel.js'
import { isTornDown, onTeardownWhileOpen } from '../utils/teardown.js'
import { box as boxMessagePort, postOwn, revive as reviveMessagePort, unreadError, BoxedMessagePort } from './message-port.js'

export const type = 'function' as const

/** What the walker need not ask this module about, see `RevivableModule`. */
export const objectsOnly = true
export const neverPlain = true

type ResultMessage =
  | { type: 'return', value: Capable }
  | { type: 'throw', error: Capable }

type CallContext = [EventPort<Capable>, Capable[]]

/** Releases a result the peer can never receive. Top level and best effort ON PURPOSE: walking into the
 *  value is what boxing does, and boxing into a dead context is the thing the caller is avoiding. */
const disposeUndelivered = (value: unknown): void => {
  if (value instanceof ReadableStream) {
    if (!value.locked) value.cancel(new Error('osra: connection closed')).catch(() => {})
  } else if (typeof WritableStream !== 'undefined' && value instanceof WritableStream) {
    if (!value.locked) value.abort(new Error('osra: connection closed')).catch(() => {})
  }
}

export type BoxedFunction<T extends (...args: any[]) => any = (...args: any[]) => any> =
  & BoxBaseType<typeof type>
  & { port: BoxedMessagePort<CallContext> }
  & { [UnderlyingType]: (...args: Parameters<T>) => Promise<Awaited<ReturnType<T>>> }

type CapableFunction<T> = T extends (...args: infer P) => infer R
  ? P extends Capable[]
    ? R extends Capable ? T : never
    : never
  : never

export const isType = (value: unknown): value is (...args: any[]) => any =>
  typeof value === 'function'

export const box = <T extends (...args: any[]) => any, T2 extends RevivableContext>(
  value: T & CapableFunction<T>,
  context: T2,
): BoxedFunction<T> => {
  // EventChannel rather than MessageChannel: revived live values arriving in args aren't structured-clonable.
  const { port1: localPort, port2: remotePort } = new EventChannel<CallContext, CallContext>()

  const answer = async (returnPort: EventPort<Capable>, call: () => unknown) => {
    let message: ResultMessage
    try {
      message = { type: 'return', value: await call() as Capable }
    } catch (error) {
      message = { type: 'throw', error: error as Capable }
    }
    // The handler runs detached, so the connection can die while it is still awaiting. Boxing after that
    // builds routing state in a context whose teardown has already run and can never run again: measured,
    // a returned ReadableStream came back LOCKED by box()'s own getReader() and was never cancelled, so
    // whatever fed it was stranded. Nothing can reach the peer now, so release instead of boxing.
    if (isTornDown(context)) {
      if (message.type === 'return') disposeUndelivered(message.value)
      try { returnPort.close() } catch { /* may already be closed */ }
      return
    }
    try {
      postOwn(returnPort, message as Capable, context)
    } catch (error) {
      postOwn(returnPort, { type: 'throw', error: error as Capable } as Capable, context)
    } finally {
      // without the close portHandlers grows one entry per call
      returnPort.close()
    }
  }
  const answerUnread = async ({ message, error }: { message: Capable[], error: unknown }) =>
    answer(recursiveRevive(message[0], context) as unknown as EventPort<Capable>, () => { throw error })
  const report = (error: unknown) => globalThis.reportError?.(error)

  localPort.addEventListener('message', ({ data }) => {
    // Don't recursiveRevive - re-walking would Object.fromEntries plain args, breaking identity.
    const [returnPort, args] = data
    answer(returnPort, () => value(...(args as Parameters<T>))).catch(report)
  })
  // Arguments that cannot be read fail their call, as an error of the function does. The caller of a lost one hears it on its own
  localPort.addEventListener('messageerror', ({ data }) => { if (data) answerUnread(data).catch(report) })
  localPort.start()

  return {
    ...BoxBase,
    type,
    port: boxMessagePort(remotePort as unknown as MessagePort, context),
  } as unknown as BoxedFunction<T>
}

export const revive = <T extends BoxedFunction, T2 extends RevivableContext>(
  value: T,
  context: T2,
): T[UnderlyingType] => {
  const port = reviveMessagePort(value.port, context) as unknown as MessagePort

  return ((...args: Capable[]) =>
    new Promise((resolve, reject) => {
      const closed = () => new Error('osra: connection closed')
      // Refuse BEFORE allocating anything. A dead connection can never answer, and the boxing below would
      // strand these args in routing state no teardown will visit again, locking any stream among them.
      if (isTornDown(context)) return reject(closed())

      const { port1: returnLocal, port2: returnRemote } = new EventChannel<Capable, Capable>()

      const settle = () => {
        returnLocal.close()
        removeTeardown()
      }
      const fail = (error: unknown) => {
        reject(error)
        settle()
      }
      // Connection death must reject calls - GC-drop of the proxy intentionally does not (see funcDropDoesNotRejectPending).
      const removeTeardown = onTeardownWhileOpen(context, () => fail(closed()))

      returnLocal.addEventListener('message', ({ data }) => {
        const message = data as ResultMessage
        if (message.type === 'return') resolve(message.value)
        else reject(message.error)
        settle()
      }, { once: true })
      returnLocal.addEventListener('messageerror', event => fail(unreadError(event)))
      returnLocal.start()

      try {
        postOwn(port, [returnRemote, args] as unknown as Capable, context)
      } catch (error) {
        fail(error)
      }
    })) as T[UnderlyingType]
}

const typeCheck = () => {
  const boxed = box((a: number, b: string) => a + b.length, {} as RevivableContext)
  const revived = revive(boxed, {} as RevivableContext)
  const expected: (a: number, b: string) => Promise<number> = revived
  // @ts-expect-error - wrong return type
  const wrongReturn: (a: number, b: string) => Promise<string> = revived
  // @ts-expect-error - wrong parameter types
  const wrongParams: (a: string, b: number) => Promise<number> = revived
  // @ts-expect-error - non-Capable parameter type (WeakMap isn't structured-clonable)
  box((a: WeakMap<object, string>) => a.toString(), {} as RevivableContext)
  // @ts-expect-error - non-Capable return type
  box(() => new WeakMap<object, string>(), {} as RevivableContext)
}
