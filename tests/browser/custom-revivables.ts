import type { Transport } from '../../src'
import type { DefaultRevivableModules, RevivableContext, RevivableModule } from '../../src/index'

import { expect } from 'chai'

import { expose, BoxBase, recursiveBox, recursiveRevive } from '../../src/index'
import { outcome } from './utils'

class Point {
  constructor(public x: number, public y: number) {}
  distance() {
    return Math.sqrt(this.x ** 2 + this.y ** 2)
  }
}

const pointModule = {
  type: 'point' as const,
  isType: (value: unknown): value is Point => value instanceof Point,
  box: (value: Point, _context: RevivableContext) => ({
    ...BoxBase,
    type: 'point' as const,
    x: value.x,
    y: value.y,
  }),
  revive: (value: { x: number; y: number }, _context: RevivableContext) =>
    new Point(value.x, value.y),
} as const satisfies RevivableModule

const withPoint = <TDefaults extends readonly RevivableModule[]>(defaults: TDefaults) =>
  [pointModule, ...defaults] as const

export const userPoint = async (transport: Transport) => {
  const value = async (p: Point) => {
    if (!(p instanceof Point)) {
      throw new Error('received value is not a Point instance')
    }
    return new Point(p.x * 2, p.y * 2)
  }
  expose(value, { transport, revivableModules: withPoint })

  const test = await expose<typeof value, ReturnType<typeof withPoint>>(
    {},
    { transport, revivableModules: withPoint },
  )

  const result = await test(new Point(3, 4))
  expect(result).to.be.instanceOf(Point)
  expect(result.x).to.equal(6)
  expect(result.y).to.equal(8)
  expect(result.distance()).to.equal(10)
}

export const userPointReturn = async (transport: Transport) => {
  const value = async () => new Point(1, 2)
  expose(value, { transport, revivableModules: withPoint })

  const test = await expose<typeof value, ReturnType<typeof withPoint>>(
    {},
    { transport, revivableModules: withPoint },
  )

  const result = await test()
  expect(result).to.be.instanceOf(Point)
  expect(result.x).to.equal(1)
  expect(result.y).to.equal(2)
}

export const userPointDefaultsStillWork = async (transport: Transport) => {
  const value = async () => new Date('2026-04-08T00:00:00.000Z')
  expose(value, { transport, revivableModules: withPoint })

  const test = await expose<typeof value, ReturnType<typeof withPoint>>(
    {},
    { transport, revivableModules: withPoint },
  )

  const result = await test()
  expect(result).to.be.instanceOf(Date)
  expect(result.toISOString()).to.equal('2026-04-08T00:00:00.000Z')
}

/** osra offers a plain object or array only to the default modules that can claim one. A module of the
 *  user's own has to be asked all the same, wherever it sits in the list. */
type Celsius = { celsius: number } | [unit: 'celsius', degrees: number]
const celsiusModule = {
  type: 'celsius' as const,
  isType: (value: unknown): value is Celsius =>
    Array.isArray(value) ? value[0] === 'celsius' : typeof value === 'object' && value !== null && 'celsius' in value,
  box: (value: Celsius, _context: RevivableContext) => ({
    ...BoxBase,
    type: 'celsius' as const,
    degrees: Array.isArray(value) ? value[1] : value.celsius,
  }),
  revive: (value: { degrees: number }, _context: RevivableContext) => ({ celsius: -value.degrees }),
} as const satisfies RevivableModule

export const userModuleClaimsPlainObjectsAndArrays = async (transport: Transport) => {
  const value = { read: async (input: Celsius) => 'celsius' in input && input.celsius }
  const lists: Record<string, (defaults: DefaultRevivableModules) => readonly RevivableModule[]> = {
    first: defaults => [celsiusModule, ...defaults],
    last: defaults => [...defaults, celsiusModule],
    'added in place': defaults => {
      const list = defaults as unknown as RevivableModule[]
      list.push(celsiusModule)
      return list
    },
  }
  for (const [key, revivableModules] of Object.entries(lists)) {
    expose(value, { transport, key, revivableModules })
    const remote = await expose<typeof value, readonly RevivableModule[]>({}, { transport, key, revivableModules })
    expect(await remote.read({ celsius: 20 }), `an object, module ${key}`).to.equal(-20)
    expect(await remote.read(['celsius', 30]), `an array, module ${key}`).to.equal(-30)
  }
}

/** The port that a call's answer comes back on goes through a module put in place of osra's own, as any port does. */
export const userModuleReplacesMessagePort = async (transport: Transport) => {
  const value = { add: async (a: number, b: number) => a + b }
  const revivableModules = (defaults: DefaultRevivableModules): readonly RevivableModule[] =>
    defaults.map((module): RevivableModule => module.type !== 'messagePort' ? module : {
      ...module,
      box: (port: MessagePort, context: RevivableContext) => ({ ...BoxBase, type: module.type, wrapped: module.box(port, context) }),
      revive: ({ wrapped }: { wrapped: Parameters<typeof module.revive>[0] }, context: RevivableContext) => module.revive(wrapped, context),
    })
  expose(value, { transport, revivableModules })
  const remote = await expose<typeof value, readonly RevivableModule[]>({}, { transport, revivableModules })
  expect(await remote.add(1, 2)).to.equal(3)
}

/** Or it may put something of its own around osra's port. */
export const userModuleWrapsThePort = async (transport: Transport) => {
  const value = { add: async (a: number, b: number) => ({ sum: a + b, at: new Date(0) }) }
  const revivableModules = (defaults: DefaultRevivableModules): readonly RevivableModule[] =>
    defaults.map((module): RevivableModule => module.type !== 'messagePort' ? module : {
      ...module,
      revive: (box, context) => {
        const port = module.revive(box as never, context) as unknown as MessagePort
        return { postMessage: (message: unknown) => port.postMessage(message), close: () => port.close() }
      },
    })
  expose(value, { transport, revivableModules })
  const remote = await expose<typeof value, readonly RevivableModule[]>({}, { transport, revivableModules })
  expect(await remote.add(1, 2)).to.deep.equal({ sum: 3, at: new Date(0) })
}

/** That module may answer with a port that osra knows nothing of. */
export const userModuleBringsItsOwnPort = async (transport: Transport) => {
  const value = { add: async (a: number, b: number) => ({ sum: a + b }) }
  const answers = new Map<string, { postMessage: (message: unknown) => void }>()
  const revivableModules = (defaults: DefaultRevivableModules): readonly RevivableModule[] =>
    defaults.map((module): RevivableModule => module.type !== 'messagePort' ? module : {
      ...module,
      box: (port: MessagePort) => {
        const id = globalThis.crypto.randomUUID()
        answers.set(id, port)
        return { ...BoxBase, type: module.type, id }
      },
      revive: ({ id }: { id: string }) => ({ postMessage: (message: unknown) => answers.get(id)!.postMessage(message), close: () => {} }),
    })
  expose(value, { transport, revivableModules })
  const remote = await expose<typeof value, readonly RevivableModule[]>({}, { transport, revivableModules })
  expect(await remote.add(1, 2)).to.deep.equal({ sum: 3 })
}

class Visit {
  constructor(public at: Date) {}
}

/** Its parts one by one, and then all of them together. */
const visitModule = {
  type: 'visit' as const,
  isType: (value: unknown): value is Visit => value instanceof Visit,
  box: (value: Visit, context: RevivableContext) => ({
    ...BoxBase,
    type: 'visit' as const,
    parts: recursiveBox({ at: recursiveBox(value.at, context) } as never, context) as { at: Date },
  }),
  revive: ({ parts }: { parts: { at: Date } }, context: RevivableContext) =>
    new Visit((recursiveRevive(parts as never, context) as unknown as { at: Date }).at),
} as const satisfies RevivableModule

const withVisit = <TDefaults extends readonly RevivableModule[]>(defaults: TDefaults) =>
  [visitModule, ...defaults] as const

export const userModuleBoxesAFieldTwice = async (transport: Transport) => {
  const value = {
    at: async (visit: Visit) => visit.at instanceof Date,
    visit: async () => new Visit(new Date(0)),
    later: async () => ({ visit: Promise.resolve(new Visit(new Date(0))) }),
    visits: async () => new ReadableStream<Visit>({ start: controller => { controller.enqueue(new Visit(new Date(0))) } }),
  }
  expose(value, { transport, revivableModules: withVisit })
  const remote = await expose<typeof value, ReturnType<typeof withVisit>>({}, { transport, revivableModules: withVisit })
  expect(await remote.at(new Visit(new Date(0))), 'an argument').to.equal(true)
  expect((await remote.visit()).at, 'an answer').to.deep.equal(new Date(0))
  expect((await (await remote.later()).visit).at, 'a promise').to.deep.equal(new Date(0))
  expect((await (await remote.visits()).getReader().read()).value?.at, 'a chunk').to.deep.equal(new Date(0))
}

/** A rebuilt copy of the arguments is indistinguishable from the original once it arrives, so the
 *  only way to see a second walk is from inside the walk itself: a module whose `isType` counts how
 *  many times it is offered a value carrying the probe marker. */
let probeVisits = 0
/** Claims nothing, ever: it is here to be OFFERED values, not to box them. */
type NeverClaimed = { probeNeverClaimed: true }
const walkProbe = {
  type: 'walk-probe' as const,
  isType: (value: unknown): value is NeverClaimed => {
    if (value !== null && typeof value === 'object' && (value as { probe?: string }).probe === 'walk') {
      probeVisits++
    }
    return false
  },
  box: (_value: NeverClaimed, _context: RevivableContext) => ({ ...BoxBase, type: 'walk-probe' as const }),
  revive: (_value: { type: 'walk-probe' }, _context: RevivableContext): NeverClaimed => ({ probeNeverClaimed: true }),
} as const satisfies RevivableModule

const withWalkProbe = <TDefaults extends readonly RevivableModule[]>(defaults: TDefaults) =>
  [walkProbe, ...defaults] as const

export const callArgsAreWalkedOnce = async (transport: Transport) => {
  probeVisits = 0
  const value = { take: async (received: { probe: string }) => received.probe }
  expose(value, { transport, revivableModules: withWalkProbe })

  const remote = await expose<typeof value, ReturnType<typeof withWalkProbe>>(
    {},
    { transport, revivableModules: withWalkProbe },
  )

  expect(await remote.take({ probe: 'walk' })).to.equal('walk')
  expect(probeVisits).to.equal(1)
}

/** A revive that throws must not escape the port listener.
 *
 *  `identity` throws on purpose once it has asked the sender to drop a record it cannot resolve, so
 *  the walk has to be able to fail without taking the connection with it. A browser reports a throw
 *  from a listener to the page and carries on, node re-raises it as an uncaughtException, so the
 *  same protocol event was a console line on one host and fatal on the other. The port now drops the
 *  message and dispatches `messageerror`, which is the channel a stream already turns into an error,
 *  so this reads the same on every runtime. */
export class Boom {}

const boomModule = {
  type: 'boom' as const,
  objectsOnly: true,
  isType: (value: unknown): value is Boom => value instanceof Boom,
  box: (_value: Boom, _context: RevivableContext) => ({ ...BoxBase, type: 'boom' as const }),
  revive: (_value: { type: 'boom' }, _context: RevivableContext): Boom => {
    throw new Error('boom: revive refused this value')
  },
} as const satisfies RevivableModule

export const withBoom = <TDefaults extends readonly RevivableModule[]>(defaults: TDefaults) =>
  [boomModule, ...defaults] as const

/** Read as a clean end, it would pass for the whole stream. */
export const aLostChunkBeforeTheEndErrorsTheStream = async (transport: Transport) => {
  const value = {
    stream: () => new ReadableStream<string | Boom>({
      start(controller) {
        controller.enqueue('first')
        controller.enqueue(new Boom())
        controller.close()
      },
    }),
  }
  expose(value, { transport, revivableModules: withBoom })

  const remote = await expose<typeof value, ReturnType<typeof withBoom>>(
    {},
    { transport, revivableModules: withBoom },
  )

  const reader = (await remote.stream()).getReader()
  // the end has to arrive while the first chunk still waits
  await new Promise(resolve => setTimeout(resolve, 50))
  expect((await reader.read()).value).to.equal('first')
  await expect(reader.read()).to.be.rejectedWith(/failed to deserialize/)
}

/** Whoever waits for a message hears that it could not be read, and what feeds or takes a stream hears that it is over. */
export const whatCannotBeReadFailsForWhoeverWaits = async (transport: Transport) => {
  const unread = 'osra: a message was lost or failed to deserialize'
  const refused = 'boom: revive refused this value'
  const heard: string[] = []
  const value = {
    answer: async () => new Boom(),
    promise: async () => ({ later: new Promise<Boom>(resolve => setTimeout(resolve, 10, new Boom())) }),
    take: async (_first: Boom | string, _second?: string) => 'taken',
    source: async () => new ReadableStream<Boom>({
      start: controller => { controller.enqueue(new Boom()) },
      cancel: () => { heard.push('source') },
    }),
    sink: async () => new WritableStream<Boom>({ abort: () => { heard.push('sink') } }),
    cancelled: async () => new ReadableStream<string>({ cancel: () => { heard.push('cancel') } }),
    wait: (signal: AbortSignal) => new Promise<string>(resolve => { signal.addEventListener('abort', () => resolve('aborted')) }),
  }
  expose(value, { transport, revivableModules: withBoom })
  const remote = await expose<typeof value, ReturnType<typeof withBoom>>({}, { transport, revivableModules: withBoom })

  const answer = remote.answer()
  expect(await outcome(answer), 'an answer').to.equal(unread)
  expect((await answer.catch(error => error.cause)).message, 'with the reason').to.equal(refused)
  expect(await outcome((await remote.promise()).later), 'a promise').to.equal(unread)

  const [first, second] = [remote.take('one', 'two'), remote.take(new Boom(), 'two')]
  expect(await outcome(second), 'an argument').to.equal(refused)
  expect(await outcome(first), 'the call before it').to.equal('taken')
  expect(await outcome(remote.take('three')), 'the call after it').to.equal('taken')

  expect(await outcome((await remote.source()).getReader().read()), 'a chunk that is read').to.equal(unread)
  const writer = (await remote.sink()).getWriter()
  writer.closed.catch(() => {})
  expect(await outcome(writer.write(new Boom())), 'a chunk that is written').to.equal(unread)
  expect(await outcome((await remote.cancelled()).cancel(new Boom())), 'the reason of a cancel').to.equal(undefined)

  const controller = new AbortController()
  const aborted = remote.wait(controller.signal)
  await remote.take('the signal is there')
  controller.abort(new Boom())
  expect(await outcome(aborted), 'the reason of a signal').to.equal('aborted')
  await remote.take('the cancels are there')
  expect(heard.sort()).to.deep.equal(['cancel', 'sink', 'source'])
}

export const aRevivingChunkThatThrowsErrorsTheStream = async (transport: Transport) => {
  const value = {
    boomStream: () => new ReadableStream<Boom>({
      start(controller) {
        controller.enqueue(new Boom())
      },
    }),
    ping: async () => 'pong',
  }
  expose(value, { transport, revivableModules: withBoom })

  const remote = await expose<typeof value, ReturnType<typeof withBoom>>(
    {},
    { transport, revivableModules: withBoom },
  )

  const reader = (await remote.boomStream()).getReader()
  const outcome = await Promise.race([
    reader.read().then(() => 'resolved', (error: unknown) => `rejected:${(error as Error).message}`),
    new Promise<string>(resolve => setTimeout(() => resolve('hung'), 2_000)),
  ])
  expect(outcome, 'the chunk that could not be revived errors the stream').to.contain('failed to deserialize')

  // and the connection is still usable, which is the whole point of containing the throw
  expect(await remote.ping()).to.equal('pong')
}
