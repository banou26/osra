import type { Capable } from '../types.js'
import type { UnderlyingType, RevivableContext, BoxBase as BoxBaseType } from './utils.js'

import { BoxBase } from './utils.js'
import { boxMessage } from './walk.js'
import { EventChannel, type EventPort } from '../utils/event-channel.js'
import { isTornDown, onTeardownWhileOpen } from '../utils/teardown.js'
import { box as boxMessagePort, postPreBoxed, revive as reviveMessagePort, BoxedMessagePort } from './message-port.js'

export const type = 'function' as const

/** Never claims a primitive, so the walker can skip this module for primitive leaves. */
export const objectsOnly = true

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

  localPort.addEventListener('message', ({ data }) => {
    // Don't recursiveRevive - re-walking would Object.fromEntries plain args, breaking identity.
    const [returnPort, args] = data as CallContext
    ;(async () => {
      let message: ResultMessage
      try {
        const resolved = await value(...(args as Parameters<T>))
        message = { type: 'return', value: resolved as Capable }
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
      const boxedResult = (() => {
        try {
          return boxMessage(message as Capable, context)
        } catch (error) {
          return boxMessage({ type: 'throw', error: error as Capable } as Capable, context)
        }
      })()
      // No transfer list: the port on this side is always an EventPort (function boxes its channel with
      // EventChannel, so the peer revives a synthetic port), which ignores one. The list that matters is
      // computed on the envelope at the transport boundary, in connections/index.ts.
      postPreBoxed(returnPort, boxedResult as Capable)
      // Defer close so the result reaches the peer before tear-down; without the close portHandlers grows one entry per call.
      queueMicrotask(() => {
        try { returnPort.close() } catch { /* may already be closed */ }
      })
    })()
  })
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
      const refuse = () => reject(new Error('osra: connection closed'))
      // Refuse BEFORE allocating anything. A dead connection can never answer, and the boxing below would
      // strand these args in routing state no teardown will visit again, locking any stream among them.
      if (isTornDown(context)) return refuse()

      // Before the channel for the answer opens: arguments that cannot cross throw here, and nothing would ever close it
      const boxedArgs = boxMessage(args, context)
      // Boxing runs the getters of the app, and one of them can end the connection. `onTeardown` would then run its callback at
      // once, before `removeTeardown` is assigned.
      if (isTornDown(context)) return refuse()

      const { port1: returnLocal, port2: returnRemote } = new EventChannel<Capable, Capable>()

      const settle = () => {
        returnLocal.close()
        removeTeardown()
      }
      // Connection death must reject calls - GC-drop of the proxy intentionally does not (see funcDropDoesNotRejectPending).
      const removeTeardown = onTeardownWhileOpen(context, () => {
        refuse()
        settle()
      })

      returnLocal.addEventListener('message', ({ data }) => {
        const message = data as ResultMessage
        if (message.type === 'return') resolve(message.value)
        else reject(message.error)
        settle()
      }, { once: true })
      returnLocal.start()

      postPreBoxed(port, [boxMessage(returnRemote as unknown as Capable, context), boxedArgs] as unknown as Capable)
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
