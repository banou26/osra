import { BoxBase, type RevivableContext } from './utils.js'
import { identity } from './identity.js'
import { box as boxFunction, revive as reviveFunction } from './function.js'
import { trackGc } from '../utils/gc-tracker.js'
import { onTeardown } from '../utils/teardown.js'

export const type = 'eventTarget' as const

/** What the walker need not ask this module about, see `RevivableModule`. */
export const objectsOnly = true
export const neverPlain = true

type ListenerOpts = boolean | { capture?: boolean, once?: boolean, passive?: boolean, signal?: AbortSignal }

export const isType = (value: unknown): value is EventTarget => value instanceof EventTarget

// The platform calls a listener and leaves the promise that one from the other side gives. Its error, for example of a listener that
// throws over there, would end a node process. One for each listener, so that adding it twice stays one.
const reportingListeners = new WeakMap<EventListener, EventListener>()
const reporting = (listener: EventListener): EventListener => {
  let own = reportingListeners.get(listener)
  if (!own) {
    own = async event => {
      try { await listener(event) }
      catch (error) { globalThis.reportError?.(error) }
    }
    reportingListeners.set(listener, own)
  }
  return own
}

export const box = <T extends EventTarget, T2 extends RevivableContext>(value: T, context: T2) => {
  const added: { eventType: string, listener: EventListener, capture: boolean }[] = []
  const captureOf = (options?: ListenerOpts) =>
    typeof options === 'boolean' ? options : !!options?.capture
  let removeTeardown: (() => void) | undefined
  const removeAll = () => {
    removeTeardown?.()
    removeTeardown = undefined
    for (const { eventType, listener, capture } of added.splice(0)) {
      value.removeEventListener(eventType, listener, { capture })
    }
  }
  return {
    ...BoxBase,
    type,
    addListener: boxFunction(
      (eventType: string, listener: EventListener, options?: ListenerOpts) => {
        const own = reporting(listener)
        added.push({ eventType, listener: own, capture: captureOf(options) })
        value.addEventListener(eventType, own, options)
        removeTeardown ??= onTeardown(context, removeAll)
      },
      context,
    ),
    removeListener: boxFunction(
      (eventType: string, listener: EventListener, options?: ListenerOpts) => {
        const own = reporting(listener)
        const capture = captureOf(options)
        const index = added.findIndex(r =>
          r.eventType === eventType && r.listener === own && r.capture === capture)
        if (index !== -1) added.splice(index, 1)
        value.removeEventListener(eventType, own, options)
      },
      context,
    ),
    removeAllListeners: boxFunction(removeAll, context),
  }
}

export type BoxedEventTarget = ReturnType<typeof box>

// Stable EventListener per EventListenerObject so identity() yields the same id on add and remove.
const objectWrappers = new WeakMap<EventListenerObject, EventListener>()
const toListener = (listerObject: EventListenerOrEventListenerObject): EventListener => {
  if (typeof listerObject === 'function') return listerObject
  let listener = objectWrappers.get(listerObject)
  if (!listener) objectWrappers.set(listerObject, listener = (e) => listerObject.handleEvent(e))
  return listener
}

type Reg = { eventType: string, listener: EventListener, capture: boolean, wire: EventListener }

const findReg = (regs: Reg[], eventType: string, listener: EventListener, capture: boolean): Reg | undefined =>
  regs.find(r => r.eventType === eventType && r.listener === listener && r.capture === capture)

// made outside `revive`, whose functions share one scope: that holds `regs`, and a listener of the user nearly always leads to
// the target it listens to, which would never be collected
const cleanupOf = (removeAll: () => Promise<unknown>) => () => { removeAll().catch(() => {}) }

export const revive = <T extends BoxedEventTarget, T2 extends RevivableContext>(value: T, context: T2) => {
  const addRpc = reviveFunction(value.addListener, context)
  const removeRpc = reviveFunction(value.removeListener, context)
  const removeAllRpc = reviveFunction(value.removeAllListeners, context)
  // Façade only - events never dispatch through it; the source-side EventTarget owns all semantics.
  const target = new EventTarget()
  const regs: Reg[] = []

  const prune = (reg: Reg) => {
    const index = regs.indexOf(reg)
    if (index !== -1) regs.splice(index, 1)
  }

  Object.defineProperty(target, 'addEventListener', {
    value: (eventType: string, listener: EventListenerOrEventListenerObject | null, options?: ListenerOpts) => {
      if (listener === null) return
      const fn = toListener(listener)
      const capture = typeof options === 'boolean' ? options : !!options?.capture
      if (findReg(regs, eventType, fn, capture)) return
      const once = typeof options === 'object' && !!options?.once
      const wire: EventListener = once
        ? (event) => {
            prune(reg)
            return fn(event)
          }
        : fn
      const reg: Reg = { eventType, listener: fn, capture, wire }
      regs.push(reg)
      const signal = typeof options === 'object' ? options?.signal : undefined
      signal?.addEventListener('abort', () => prune(reg), { once: true })
      addRpc(eventType, identity(wire), options).catch(() => {})
    },
  })

  Object.defineProperty(target, 'removeEventListener', {
    value: (eventType: string, listener: EventListenerOrEventListenerObject | null, options?: ListenerOpts) => {
      if (listener === null) return
      const fn = toListener(listener)
      const capture = typeof options === 'boolean' ? options : !!options?.capture
      const reg = findReg(regs, eventType, fn, capture)
      if (!reg) return
      prune(reg)
      removeRpc(eventType, identity(reg.wire), { capture }).catch(() => {})
    },
  })

  trackGc(target, cleanupOf(removeAllRpc), context)

  return target
}

const typeCheck = () => {
  const r = revive(box(new EventTarget(), {} as RevivableContext), {} as RevivableContext)
  const expected: EventTarget = r
  // @ts-expect-error - not a string
  const notString: string = r
  // @ts-expect-error - cannot box non-EventTarget
  box('not an event target', {} as RevivableContext)
}
