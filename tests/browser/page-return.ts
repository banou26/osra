import type { Message } from '../../src/types'
import type { MessageContext, Transport } from '../../src/utils/transport'

import { expect } from 'chai'

import { context, expose } from '../../src/index'
import { OSRA_KEY } from '../../src/types'
import { outcome } from './utils'

const LOST = 'osra: a message was lost or failed to deserialize'
// Both sides may have to look twice, half a second apart
const PATIENCE = 4_000

type Check = { type: 'message-port-check', ports: [string, number][], ask: boolean }
type Named = { type: string }

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
/** Until what is on its way has arrived, also when the machine stands still for a moment: by turns, not by the clock. */
const settle = async () => { for (let i = 0; i < 10; i++) await sleep(5) }
/** Collects garbage, which only node lets a test of this file do. */
const collect = async () => {
  const { __osraForceGc } = globalThis as { __osraForceGc?: () => Promise<void> }
  await __osraForceGc?.()
  return !!__osraForceGc
}

/** A page and its worker, both in this realm, as Safari treats them (measured 2026-12-23, Safari 27.2): it keeps the page when the
 *  user leaves, loses what the worker sends just then, and tells no port that its other end has closed. */
const pageAndWorker = async (
  transfers: boolean,
  run: (at: {
    page: Transport
    worker: Transport
    /** What the worker sends while `act` runs is lost, or the part of it that `loses` names. */
    away: (act: () => unknown, loses?: (message: Named) => boolean) => Promise<void>
    /** What it sends while `act` runs, or the part of it that `waits` names, arrives only with the returned function. */
    late: (act: () => unknown, waits?: (message: Named) => boolean) => Promise<() => void>
    back: () => void
    /** How many ports each side compares when the page is back. */
    compared: () => Promise<{ page: number, worker: number }>
    /** Has the port that began to listen last hear what the platform says of a message it could not read. */
    unreadable: () => void
  }) => Promise<void>,
) => {
  const { postMessage, addEventListener, close } = MessagePort.prototype
  const fromWorker = ['resolve', 'reject', 'chunk', 'end', 'ack', 'credit', 'abort']
  /** Takes over from the channel for what the worker sends. */
  let handle: ((message: Named, send: () => void) => void) | undefined
  MessagePort.prototype.postMessage = function (message: Named, ...rest: [never]) {
    if (!handle || OSRA_KEY in message || !fromWorker.includes(message.type)) return postMessage.call(this, message, ...rest)
    // osra numbers a message as it is read
    const read = { ...message }
    handle(read, () => postMessage.call(this, read, ...rest))
  }
  let held: Array<() => void> | undefined
  MessagePort.prototype.close = function () {
    if (held) held.push(() => close.call(this))
    else close.call(this)
  }
  let latest: WeakRef<MessagePort> | undefined
  MessagePort.prototype.addEventListener = function (type: string, ...rest: [never]) {
    if (type === 'messageerror') latest = new WeakRef(this)
    if (type !== 'close') addEventListener.call(this, type, ...rest)
  }
  // Node has no page
  const hasPage = 'onpageshow' in globalThis
  const events = new EventTarget()
  if (!hasPage) {
    Object.assign(globalThis, {
      onpageshow: null,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
    })
  }

  const { port1, port2 } = new MessageChannel()
  const compared = { page: 0, worker: 0 }
  const back = () => { globalThis.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })) }
  const { reportError } = globalThis
  const reported: unknown[] = []
  globalThis.reportError = error => { reported.push(error) }
  const end = (port: MessagePort, emit: (message: Named, send: () => void) => void) => ({
    ...transfers ? {} : { isJson: false, canTransfer: false },
    emit: (message: Message, transfer: Transferable[] = []) => emit(message, () => port.postMessage(message, transfer)),
    receive: (listener: (message: Message, context: MessageContext) => void) => {
      port.addEventListener('message', ({ data }) => {
        try { listener(data as Message, {}) } catch (error) { reported.push(error) }
      })
      port.start()
    },
  }) as Transport
  const isCheck = (message: Named): message is Check => message.type === 'message-port-check'
  const during = async (act: () => unknown, handler: typeof handle) => {
    handle = handler
    await act()
    await settle()
    handle = undefined
  }
  try {
    await run({
      page: end(port1, (message, send) => {
        if (isCheck(message) && message.ask) compared.page = message.ports.length
        send()
      }),
      worker: end(port2, (message, send) => {
        // It has no `pageshow`, and never asks
        if (isCheck(message) && message.ask) return
        if (isCheck(message)) compared.worker = message.ports.length
        if (handle) handle(message, send)
        else send()
      }),
      away: (act, loses = () => true) => during(act, (message, send) => { if (!loses(message)) send() }),
      late: async (act, waits = () => true) => {
        const waiting: Array<() => void> = held = []
        await during(act, (message, send) => {
          if (waits(message)) waiting.push(send)
          else send()
        })
        held = undefined
        return () => { for (const go of waiting) go() }
      },
      back,
      compared: async () => {
        await settle()
        back()
        await settle()
        return { ...compared }
      },
      unreadable: () => { latest?.deref()?.dispatchEvent(new MessageEvent('messageerror')) },
    })
    expect(reported).to.deep.equal([])
  } finally {
    Object.assign(MessagePort.prototype, { postMessage, addEventListener, close })
    globalThis.reportError = reportError
    port1.close()
    port2.close()
    if (!hasPage) for (const name of ['onpageshow', 'addEventListener', 'removeEventListener', 'dispatchEvent']) Reflect.deleteProperty(globalThis, name)
  }
}

/** One of each thing that can wait for the worker, which acts on it when `does` says so. */
const makeWorker = () => {
  const does: Record<string, (value?: unknown) => unknown> = {}
  const heard: string[] = []
  const controller = new AbortController()
  does.abort = () => controller.abort()
  const api = {
    give: async (take: (signal: AbortSignal) => Promise<void>) => take(controller.signal),
    call: (name: string) => new Promise<unknown>(resolve => { does[name] = resolve }),
    promise: async (name: string) => ({ later: new Promise<unknown>(resolve => { does[name] = resolve }) }),
    stream: async (name: string) => new ReadableStream<string>({
      start: controller => {
        does[name] = value => controller.enqueue(value as string)
        does[`${name} ends`] = () => controller.close()
      },
      cancel: () => { heard.push(`${name} cancelled`) },
    }),
    sink: async (name: string) => new WritableStream<string>({
      write: chunk => { heard.push(`${name} ${chunk}`) },
      abort: () => { heard.push(`${name} aborted`) },
    }),
    upload: async (stream: ReadableStream<string>) => (await stream.getReader().read()).value,
    listen: async (listener: (value: string) => Promise<void>) => { does.event = value => listener(value as string) },
  }
  return { api, does, heard }
}

/** What no channel takes, and what each engine says then: Safari no more than "Type error". */
const makeRefused = () => {
  const moved = new ArrayBuffer(1)
  structuredClone(moved, { transfer: [moved] })
  return moved
}
const REFUSED = /detached|clone|type error/i

const onEachChannel = (run: (transfers: boolean) => Promise<void>) => async () => {
  await run(true)
  await run(false)
}

const whatIsLostFails = (transfers: boolean) => pageAndWorker(transfers, async ({ page, worker, away, back }) => {
  const { api, does, heard } = makeWorker()
  expose(api, { transport: worker })
  const remote = await expose<typeof api>({}, { transport: page })
  const events: string[] = []
  await remote.listen(async event => { events.push(event) })

  const answer = remote.call('answer'), later = remote.call('later')
  const { later: promise } = await remote.promise('promise')
  const quiet = (await remote.stream('quiet')).getReader(), ended = (await remote.stream('ended')).getReader()
  does.ended!('one')
  expect((await ended.read()).value).to.equal('one')
  const writer = (await remote.sink('sink')).getWriter()
  writer.closed.catch(() => {})
  await writer.write('one')

  let write!: Promise<void>, upload!: Promise<string | undefined>, event!: unknown
  await away(() => {
    does.answer!('lost')
    does.promise!('lost')
    does.quiet!('lost')
    does['ended ends']!()
    event = does.event!('lost')
    write = writer.write('two')
    upload = remote.upload(new ReadableStream({ pull: controller => { controller.enqueue('chunk') } }))
  })
  const waiting = {
    answer, promise, write, upload,
    'a stream that goes on': quiet.read(),
    'a stream that has ended': ended.read(),
    'an event, for the worker': event as Promise<void>,
  }
  // The platform lets go of a port whose other end has closed, so whoever waits has to hold it
  await collect()
  back()
  const names = Object.keys(waiting)
  const results = await Promise.all(Object.values(waiting).map(one => outcome(one, PATIENCE)))
  expect(Object.fromEntries(names.map((name, i) => [name, results[i]])))
    .to.deep.equal(Object.fromEntries(names.map(name => [name, LOST])))

  // Nothing else has failed
  does.later!('in time')
  does.event!('heard')
  expect(await outcome(later)).to.equal('in time')
  await settle()
  expect(events).to.deep.equal(['heard'])
  expect(heard).to.have.members(['sink one', 'sink two', 'sink aborted', 'quiet cancelled'])
})
export const whatIsLostFailsForWhoeverWaits = () => whatIsLostFails(true)
export const whatIsLostOnTheOneChannelFailsForWhoeverWaits = () => whatIsLostFails(false)

/** A message may still be on its way when the sides compare, and a page that was blocked runs its timers before it hears it. */
const whatIsLateDoesNotFail = (transfers: boolean) => pageAndWorker(transfers, async ({ page, worker, late, back }) => {
  const { api, does, heard } = makeWorker()
  expose(api, { transport: worker })
  const remote = await expose<typeof api>({}, { transport: page })
  const events: string[] = []
  await remote.listen(async event => { events.push(event) })
  const answer = remote.call('answer'), { later: promise } = await remote.promise('promise')
  const reader = (await remote.stream('stream')).getReader(), writer = (await remote.sink('sink')).getWriter()

  let write!: Promise<void>
  const arrive = await late(() => {
    does.stream!('one')
    does.promise!('kept')
    does.answer!('answered')
    does.event!('heard')
    write = writer.write('one')
  })
  back()
  await sleep(50)
  const until = performance.now() + 1_200
  while (performance.now() < until);
  setTimeout(arrive, 100)
  await sleep(1_500)

  does.stream!('two')
  does['stream ends']!()
  expect(await Promise.all([reader.read(), reader.read(), reader.read()].map(async read => (await read).value))).to.deep.equal(['one', 'two', undefined])
  expect(await Promise.all([answer, promise, write, writer.close()].map(waiting => outcome(waiting)))).to.deep.equal(['answered', 'kept', undefined, undefined])
  expect(events).to.deep.equal(['heard'])
  expect(heard).to.deep.equal(['sink one'])
})
export const whatIsOnlyLateDoesNotFail = () => whatIsLateDoesNotFail(true)
export const whatIsOnlyLateOnTheOneChannelDoesNotFail = () => whatIsLateDoesNotFail(false)

/** The next message takes the number of one that was refused, or the other side would miss it. */
export const aRefusedMessageIsNotLost = onEachChannel(transfers => pageAndWorker(transfers, async ({ page, worker, back }) => {
  const { api, does } = makeWorker()
  expose(api, { transport: worker })
  const remote = await expose<typeof api>({}, { transport: page })
  const reader = (await remote.stream('stream')).getReader()
  does.stream!(makeRefused())
  expect(await outcome(reader.read())).to.match(REFUSED)

  expect(await outcome(remote.call(makeRefused() as never))).to.match(REFUSED)
  back()
  await sleep(1_500)
  const call = remote.call('answer')
  await settle()
  does.answer?.('answered')
  expect(await outcome(call)).to.equal('answered')
}))

/** The next message takes the number of the refused one, and would wait for the lost one before it. */
export const aRefusedMessageHidesNoLostOne = () => pageAndWorker(true, async ({ page, worker, away, back }) => {
  const { api, does } = makeWorker()
  expose(api, { transport: worker })
  const remote = await expose<typeof api>({}, { transport: page })
  const events: string[] = []
  await remote.listen(async event => { events.push(event) })
  let lost!: Promise<void>
  await away(() => { lost = does.event!('lost') as Promise<void> })
  expect(await outcome(does.event!(makeRefused()) as Promise<void>)).to.match(REFUSED)
  back()
  expect(await outcome(lost, PATIENCE)).to.equal(LOST)
  does.event!('heard')
  await settle()
  expect(events).to.deep.equal(['heard'])
})

/** It may have said that nobody can abort the signal any more, and then whatever the page does under it goes on. */
export const aLostMessageAbortsNoSignal = () => pageAndWorker(true, async ({ page, worker, away, back }) => {
  const { api, does } = makeWorker()
  expose(api, { transport: worker })
  const remote = await expose<typeof api>({}, { transport: page })
  let signal!: AbortSignal
  await remote.give(async given => { signal = given })
  const { later } = await remote.promise('promise')
  await away(() => {
    does.abort!()
    does.promise!('lost')
  })
  back()
  expect(await outcome(later, PATIENCE)).to.equal(LOST)
  await settle()
  expect(signal.aborted).to.equal(false)
})

/** One that came can only have been an abort: what else is said about a signal has nothing in it to read. */
export const anAbortThePlatformCannotReadCounts = () => pageAndWorker(true, async ({ page, worker, unreadable }) => {
  const { api } = makeWorker()
  expose(api, { transport: worker })
  const remote = await expose<typeof api>({}, { transport: page })
  let signal!: AbortSignal
  await remote.give(async given => { signal = given })
  unreadable()
  expect(signal.aborted).to.equal(true)
})

/** Found by the next chunk already, without a return. */
export const aStreamWithAHoleFails = () => pageAndWorker(true, async ({ page, worker, away }) => {
  const { api, does, heard } = makeWorker()
  expose(api, { transport: worker })
  const remote = await expose<typeof api>({}, { transport: page })
  const reader = (await remote.stream('stream')).getReader()
  does.stream!('one')
  await settle()
  await away(() => { does.stream!('lost') })
  does.stream!('three')
  await settle()
  expect((await reader.read()).value).to.equal('one')
  expect(await outcome(reader.read())).to.equal(LOST)
  expect(heard).to.deep.equal(['stream cancelled'])
})

export const aLostFirstMessageRejectsTheConnection = onEachChannel(transfers => pageAndWorker(transfers, async ({ page, worker, away, back }) => {
  let connected!: Promise<unknown>
  await away(async () => {
    expose({}, { transport: worker })
    connected = expose({}, { transport: page })
    await settle()
  }, ({ type }) => type === 'init')
  back()
  expect(await outcome(connected, PATIENCE)).to.equal('osra: a message was lost')
}))

/** On a channel that keeps no order, the answer to the page can come before it. */
export const aFirstMessageThatIsOnlyLateConnects = () => pageAndWorker(false, async ({ page, worker, late, back }) => {
  let connected!: Promise<unknown>
  const arrive = await late(async () => {
    expose('value', { transport: worker })
    connected = expose({}, { transport: page })
    await settle()
  }, ({ type }) => type === 'init')
  back()
  await settle()
  arrive()
  expect(await outcome(connected)).to.equal('value')
})

/** It would ask about no port at all, on a channel that may serve another by then. */
export const anEndedConnectionAsksNothing = () => pageAndWorker(false, async ({ page, worker, compared }) => {
  const { api } = makeWorker()
  let end!: () => void
  expose(context(({ abort }) => {
    end = () => abort?.()
    return api
  }), { transport: worker })
  const remote = await expose<typeof api>({}, { transport: page })
  const call = remote.call('answer')
  const { page: before } = await compared()
  end()
  expect(await outcome(call)).to.equal('osra: connection closed')
  expect((await compared()).page).to.equal(before)
})

/** The socket of a server may have closed by then. */
export const anAnswerThatCannotLeaveThrowsNothing = () => pageAndWorker(false, async ({ page, worker, back }) => {
  const { emit } = worker as { emit: (...args: unknown[]) => void }
  let gone = false
  expose({}, { transport: { ...worker as object, emit: (...args: unknown[]) => {
    if (gone) throw new Error('the socket is closed')
    emit(...args)
  } } as Transport })
  await expose({}, { transport: page })
  await settle()
  gone = true
  back()
  await settle()
})

/** Else the list, and what it leads to, would grow with every stream. */
export const whatIsOverIsNotCompared = onEachChannel(transfers => pageAndWorker(transfers, async ({ page, worker, compared }) => {
  const { api, does } = makeWorker()
  expose(api, { transport: worker })
  const remote = await expose<typeof api>({}, { transport: page })
  const before = await compared()
  for (let i = 0; i < 5; i++) {
    const { later } = await remote.promise('promise')
    does.promise!(i)
    await later
    const reader = (await remote.stream('stream')).getReader()
    does.stream!('one')
    does['stream ends']!()
    while (!(await reader.read()).done);
    await (await remote.stream('stream')).cancel()
    const writer = (await remote.sink('sink')).getWriter()
    await writer.write('one')
    await writer.close()
    await (await remote.sink('sink')).abort()
    await remote.upload(new ReadableStream({ start: controller => {
      controller.enqueue('chunk')
      controller.close()
    } }))
  }
  expect(await compared()).to.deep.equal(before)
}))

export const aStreamDroppedUnreadIsNotCompared = () => pageAndWorker(true, async ({ page, worker, compared }) => {
  const { api, does } = makeWorker()
  expose(api, { transport: worker })
  const remote = await expose<typeof api>({}, { transport: page })
  const before = await compared()
  for (let i = 0; i < 5; i++) {
    await remote.stream('stream')
    does.stream!('one')
    does['stream ends']!()
  }
  if (await collect()) expect(await compared()).to.deep.equal(before)
})

/** It would stay for as long as the connection. */
export const whatALostMessageHeldIsReleased = () => pageAndWorker(false, async ({ page, worker, away, back, compared }) => {
  const { api, does } = makeWorker()
  expose(api, { transport: worker })
  const remote = await expose<typeof api>({}, { transport: page })
  await remote.listen(async () => {})
  const before = await compared()
  let event!: Promise<void>
  await away(() => { event = does.event!(() => {}) as Promise<void> })
  back()
  expect(await outcome(event, PATIENCE)).to.equal(LOST)
  expect(await compared()).to.deep.equal(before)
})

/** What crosses on a port of its own goes on without the connection. */
export const aStreamOutlivesItsConnection = () => pageAndWorker(true, async ({ page, worker }) => {
  const { api, does } = makeWorker()
  const ending = new AbortController()
  expose(api, { transport: worker })
  const remote = await expose<typeof api>({}, { transport: page, unregisterSignal: ending.signal })
  const reader = (await remote.stream('stream')).getReader()
  does.stream!('one')
  await settle()
  ending.abort()
  await settle()
  does.stream!('two')
  does['stream ends']!()
  expect(await Promise.all([reader.read(), reader.read(), reader.read()].map(async read => (await read).value))).to.deep.equal(['one', 'two', undefined])
})
