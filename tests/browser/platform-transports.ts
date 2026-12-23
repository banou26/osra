import { expect } from 'chai'

import { cborTransport, expose, context, sendOsraMessage, OSRA_DEFAULT_KEY, OSRA_KEY } from '../../src/index'
import { isWindow } from '../../src/utils/type-guards'

// Platform transports the parameterized matrix can't cover: a real SharedWorker and real WebSockets.

const osraUrl = () => new URL('/build/index.js', location.href).href

type AddApi = { add: (a: number, b: number) => Promise<number> }

const sharedWorkerSource = () => `
  const pending = []
  globalThis.onconnect = (event) => pending.push(event)
  import('${osraUrl()}').then(({ expose }) => {
    const value = { add: async (a, b) => a + b }
    const handle = (event) => {
      for (const port of event.ports) expose(value, { transport: port })
    }
    globalThis.onconnect = handle
    pending.forEach(handle)
  })
`

export const sharedWorkerRpc = async () => {
  if (typeof SharedWorker === 'undefined') return
  const url = URL.createObjectURL(
    new Blob([sharedWorkerSource()], { type: 'application/javascript' }),
  )
  try {
    const sharedWorker = new SharedWorker(url)
    const remote = await expose<AddApi>({}, { transport: sharedWorker })
    expect(await remote.add(20, 22)).to.equal(42)
  } finally {
    URL.revokeObjectURL(url)
  }
}

// All three browser projects share the one relay (tests/ws-relay.mjs, port 3001), so a per-call key keeps a foreign peer from answering the announce.
const relayKey = () => `ws-${globalThis.crypto.randomUUID()}`

export const webSocketRpc = async () => {
  const socketA = new WebSocket('ws://localhost:3001')
  const socketB = new WebSocket('ws://localhost:3001')
  const key = relayKey()
  try {
    const value = { add: async (a: number, b: number) => a + b }
    expose(value, { transport: socketA, key })
    const remote = await expose<typeof value>({}, { transport: socketB, key })
    expect(await remote.add(1, 2)).to.equal(3)
  } finally {
    socketA.close()
    socketB.close()
  }
}

export const webSocketCallback = async () => {
  const socketA = new WebSocket('ws://localhost:3001')
  const socketB = new WebSocket('ws://localhost:3001')
  const key = relayKey()
  try {
    const value = { run: async (callback: () => Promise<number>) => (await callback()) * 2 }
    expose(value, { transport: socketA, key })
    const remote = await expose<typeof value>({}, { transport: socketB, key })
    expect(await remote.run(async () => 21)).to.equal(42)
  } finally {
    socketA.close()
    socketB.close()
  }
}

export const webSocketCbor = async () => {
  const socketA = new WebSocket('ws://localhost:3001')
  const socketB = new WebSocket('ws://localhost:3001')
  const key = relayKey()
  const sent: unknown[] = []
  const states = new Set<number>()
  let heard = 0
  const stop = new AbortController()
  for (const socket of [socketA, socketB]) {
    const send = socket.send.bind(socket)
    socket.send = data => {
      sent.push(data)
      states.add(socket.readyState)
      send(data)
    }
  }
  const { addEventListener, removeEventListener } = socketA
  socketA.addEventListener = (type: string, ...rest: unknown[]) => {
    if (type === 'message') heard++
    return Reflect.apply(addEventListener, socketA, [type, ...rest])
  }
  socketA.removeEventListener = (type: string, ...rest: unknown[]) => {
    if (type === 'message') heard--
    return Reflect.apply(removeEventListener, socketA, [type, ...rest])
  }
  const origins: (string | undefined)[] = []
  try {
    const value = { reverse: async (bytes: Uint8Array) => bytes.slice().reverse() }
    // both before the sockets are open, as an app would
    expose(context(({ origin }) => { origins.push(origin); return value }), {
      transport: cborTransport(socketA), key, unregisterSignal: stop.signal,
    })
    const remote = await expose<typeof value>({}, { transport: cborTransport(socketB), key })
    expect([...await remote.reverse(Uint8Array.of(1, 2, 250))]).to.deep.equal([250, 2, 1])
    // a peer on plain text shares the socket and is not heard
    socketB.send(JSON.stringify({ hello: 'there' }))
    expect([...await remote.reverse(Uint8Array.of(9, 8))]).to.deep.equal([8, 9])
    expect(sent.filter(data => typeof data === 'string').length).to.equal(1)
    expect(sent.length).to.be.greaterThan(4)
    expect([...states]).to.deep.equal([WebSocket.OPEN])
    expect(origins).to.deep.equal(['ws://localhost:3001'])
    expect(heard).to.equal(1)
    stop.abort()
    expect(heard).to.equal(0)
  } finally {
    socketA.close()
    socketB.close()
  }
}

// the test server answers to both names, and they are two sites to a browser
export const aFrameOfAnotherSiteThatIsGoneIsStillAWindow = async () => {
  const iframe = document.createElement('iframe')
  iframe.src = `http://127.0.0.1:${location.port}/package.json`
  const loaded = new Promise((resolve) => { iframe.addEventListener('load', resolve, { once: true }) })
  document.body.appendChild(iframe)
  await loaded
  const gone = iframe.contentWindow as Window
  expect(() => 'name' in gone, 'it is of another site').to.throw()
  iframe.remove()
  expect(gone.closed).to.equal(true)
  expect(isWindow(gone)).to.equal(true)
  // like `postMessage`, which does nothing there
  sendOsraMessage(gone, { [OSRA_KEY]: OSRA_DEFAULT_KEY, type: 'announce', uuid: globalThis.crypto.randomUUID() })
}

// srcdoc inherits this page's origin, so the observed value is a real origin rather than an opaque one.
export const windowTransportObservesThePeerOrigin = async () => {
  const osraUrl = new URL('/build/index.js', location.href).href
  const key = `ctx-origin-${globalThis.crypto.randomUUID()}`
  const iframe = document.createElement('iframe')
  iframe.srcdoc =
    `<script type="module">`
    + `import { expose } from ${JSON.stringify(osraUrl)}\n`
    + `expose({ ping: async () => 'pong' }, { transport: { receive: window, emit: window.parent }, key: ${JSON.stringify(key)} })`
    + `</script>`
  document.body.appendChild(iframe)
  try {
    let seen: Record<string, unknown> | undefined
    const remote = await expose<{ ping: () => Promise<string> }>(
      context(ctx => { seen = { ...ctx }; return {} }),
      { transport: { receive: window, emit: iframe.contentWindow as Window }, key },
    )
    expect(await remote.ping(), 'the connection works').to.equal('pong')
    expect(seen?.origin, 'the window transport observes the peer origin').to.equal(location.origin)
    expect(seen?.source, 'and the peer window itself').to.equal(iframe.contentWindow)
    expect(typeof seen?.abort).to.equal('function')
  } finally {
    iframe.remove()
  }
}
