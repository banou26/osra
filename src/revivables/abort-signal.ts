import type { Capable } from '../types.js'
import type { RevivableContext, BoxBase as BoxBaseType } from './utils.js'
import type { BoxedMessagePort } from './message-port.js'

import { BoxBase } from './utils.js'
import { recursiveBox, recursiveRevive } from './index.js'
import { trackGc } from '../utils/gc-tracker.js'
import { onTeardown } from '../utils/teardown.js'
import {
  createRevivableChannel,
  holdPort,
  postLast,
  revive as reviveMessagePort,
} from './message-port.js'

export const type = 'abortSignal' as const

/** What the walker need not ask this module about, see `RevivableModule`. */
export const objectsOnly = true
export const neverPlain = true

type AbortMessage =
  | { type: 'abort', reason?: Capable }
  /** Nobody can abort the signal any more. A peer up to 0.6.18 neither sends nor knows it. */
  | { type: 'end' }

export type BoxedAbortSignal =
  & BoxBaseType<typeof type>
  & {
    aborted: boolean
    reason?: Capable
    /** Absent when the signal was already aborted at box time - the reason
     *  rides the wrapper and no live channel is needed. */
    port?: BoxedMessagePort<AbortMessage>
    /** This side will say when nobody can abort the signal any more, so the other may keep it until then. */
    ends?: true
  }

export const isType = (value: unknown): value is AbortSignal =>
  value instanceof AbortSignal

export const box = <T extends AbortSignal, T2 extends RevivableContext>(
  value: T,
  context: T2,
): BoxedAbortSignal => {
  // The reason rides inside this box, which the walker passes through without descending into, so it is boxed here.
  if (value.aborted) {
    return {
      ...BoxBase,
      type,
      aborted: true,
      reason: recursiveBox(value.reason as Capable, context) as Capable,
    }
  }

  const { localPort, boxedRemote } = createRevivableChannel<AbortMessage>(context)

  // No function here may mention `value`: the connection would hold it, and it would never be collected
  const source = new WeakRef(value)
  const finish = (message: AbortMessage) => {
    postLast(localPort, message)
    localPort.close()
    removeTeardown()
    untrack()
  }
  // Node gives only the first listener of a signal a `currentTarget`
  const onSourceAbort = ({ target }: Event) =>
    finish({ type: 'abort', reason: (target as AbortSignal).reason as Capable })
  const removeTeardown = onTeardown(context, () => {
    source.deref()?.removeEventListener('abort', onSourceAbort)
    localPort.close()
  })
  const untrack = trackGc(value, () => finish({ type: 'end' }), context)
  value.addEventListener('abort', onSourceAbort, { once: true })

  return {
    ...BoxBase,
    type,
    aborted: false,
    reason: undefined,
    port: boxedRemote,
    ends: true,
  }
}

export const revive = <T extends BoxedAbortSignal, T2 extends RevivableContext>(
  value: T,
  context: T2,
): AbortSignal => {
  const controller = new AbortController()

  if (value.aborted || value.port === undefined) {
    controller.abort(recursiveRevive(value.reason as Capable, context))
    return controller.signal
  }

  const port = reviveMessagePort(value.port, context)
  // A listener hangs on the signal alone, so it is kept for as long as it can abort. A peer up to 0.6.18 never says when that is over
  const release = value.ends ? holdPort(port, context) : () => {}
  const finish = () => {
    release()
    port.close()
  }
  port.addEventListener('message', ({ data: message }) => {
    if (message.type === 'abort') controller.abort(message.reason)
    finish()
  })
  // An abort counts without its reason as well. A lost message may just as well have said that nobody can abort any more
  port.addEventListener('messageerror', ({ data }) => {
    if (data) controller.abort()
    finish()
  })
  port.start()

  return controller.signal
}

const typeCheck = () => {
  const boxed = box(new AbortController().signal, {} as RevivableContext)
  const revived = revive(boxed, {} as RevivableContext)
  const expected: AbortSignal = revived
  // @ts-expect-error - not an AbortSignal
  const notAbortSignal: string = revived
  // @ts-expect-error - cannot box non-AbortSignal
  box('not an abort signal', {} as RevivableContext)
}
