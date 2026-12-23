import type { TypedMessagePort, TypedMessagePortEventMap } from './typed-message-channel.js'

// NOT `extends EventTarget`: Firefox privileged sandboxes don't support subclassing platform interfaces
type EventPortListener = EventListenerOrEventListenerObject

export class EventPort<T> {
  // per (type, listener): value = once, and duplicate adds are ignored, matching EventTarget
  private _listeners = new Map<string, Map<EventPortListener, boolean>>()

  addEventListener<K extends keyof TypedMessagePortEventMap<T> & string>(
    type: K,
    listener: ((event: TypedMessagePortEventMap<T>[K]) => void) | null,
    options?: boolean | AddEventListenerOptions
  ): void
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ): void
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ): void {
    if (!listener) return
    let listeners = this._listeners.get(type)
    if (!listeners) { listeners = new Map(); this._listeners.set(type, listeners) }
    if (!listeners.has(listener)) {
      listeners.set(listener, typeof options === 'object' && !!options?.once)
    }
  }

  removeEventListener<K extends keyof TypedMessagePortEventMap<T> & string>(
    type: K,
    listener: ((event: TypedMessagePortEventMap<T>[K]) => void) | null,
    options?: boolean | EventListenerOptions
  ): void
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ): void
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ): void {
    if (!listener) return
    this._listeners.get(type)?.delete(listener)
  }

  _peer: EventPort<any> | undefined
  _queue: T[] = []
  _started = false
  _closed = false
  _onClose: (() => void) | undefined
  /** One for each connection this end was sent over: osra sends on there what is posted to it. */
  _senders: Array<(message: T) => void> = []

  private _onmessage: ((this: MessagePort, ev: MessageEvent<T>) => unknown) | null = null

  get onmessage(): ((this: MessagePort, ev: MessageEvent<T>) => unknown) | null {
    return this._onmessage
  }
  set onmessage(value: ((this: MessagePort, ev: MessageEvent<T>) => unknown) | null) {
    this._onmessage = value
    if (value !== null) this.start()
  }

  onmessageerror: ((this: MessagePort, ev: MessageEvent) => unknown) | null = null

  dispatchEvent(event: Event): boolean {
    if (event.type === 'message') {
      this._onmessage?.call(this, event as MessageEvent<T>)
    } else if (event.type === 'messageerror') {
      this.onmessageerror?.call(this, event as MessageEvent)
    }
    const listeners = this._listeners.get(event.type)
    if (listeners) {
      for (const [listener, once] of [...listeners]) {
        if (once) listeners.delete(listener)
        if (typeof listener === 'function') listener.call(this, event)
        else listener.handleEvent(event)
      }
    }
    return true
  }

  postMessage(message: T, _options?: Transferable[] | StructuredSerializeOptions): void {
    const peer = this._peer
    if (!peer || peer._closed) return
    for (const send of peer._senders) send(message)
    if (peer._senders.length) return
    peer._queue.push(message)
    peer._deliver(1)
  }

  /** Has osra send on what is posted to this end: what waits here now, and the rest as it is posted. As with a MessagePort, a
   *  message has then been read when `postMessage` returns, and one that cannot cross throws there. */
  _forward(send: (message: T) => void): void {
    for (const message of this._queue) send(message)
    this._queue.length = 0
    // Not into the list that `postMessage` may be going through: a port can be sent through its own channel
    this._senders = [...this._senders, send]
  }

  /** A microtask for each message, so that a listener that throws stops no other. */
  _deliver(count: number): void {
    for (let i = 0; i < count; i++) {
      queueMicrotask(() => {
        if (this._started && this._queue.length) this.dispatchEvent(new MessageEvent('message', { data: this._queue.shift()! }))
      })
    }
  }

  start(): void {
    if (this._started) return
    this._started = true
    this._deliver(this._queue.length)
  }

  close(): void {
    if (this._closed) return
    this._closed = true
    this._queue.length = 0
    this._onClose?.()
    // deferred so messages posted before the close still deliver first
    const peer = this._peer
    if (peer && !peer._closed) {
      queueMicrotask(() => {
        if (!peer._closed) peer.dispatchEvent(new Event('close'))
      })
    }
  }
}

export interface EventPort<T>
  extends Omit<
    TypedMessagePort<T>,
    'addEventListener' | 'removeEventListener'
  > {}

export class EventChannel<T1 = unknown, T2 = unknown> {
  readonly port1: EventPort<T1>
  readonly port2: EventPort<T2>

  constructor() {
    const port1 = new EventPort<T1>()
    const port2 = new EventPort<T2>()
    port1._peer = port2
    port2._peer = port1
    this.port1 = port1
    this.port2 = port2
  }
}
