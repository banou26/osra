import type { AddressInfo } from 'node:net'

import type { Message } from '../../src/types'

import { expect } from 'chai'
import { WebSocketServer } from 'ws'

import { cborTransport, expose } from '../../src/index'

/** The servers of the websocket guide, on the `ws` package. */
const serve = async (run: (address: string) => Promise<void>, connected: (server: WebSocketServer) => void) => {
  const server = new WebSocketServer({ port: 0 })
  connected(server)
  await new Promise(resolve => server.once('listening', resolve))
  try {
    await run(`ws://localhost:${(server.address() as AddressInfo).port}`)
  } finally {
    for (const client of server.clients) client.terminate()
    await new Promise(resolve => server.close(resolve))
  }
}

type Api = { sum: (bytes: Uint8Array) => Promise<number> }
const api: Api = { sum: async bytes => bytes.reduce((total, byte) => total + byte, 0) }

export const servesClientsOnCborAndOnJsonFromOneSocket = () => serve(
  async address => {
    const cbor = new WebSocket(address)
    const remote = await expose<Api>({}, { transport: cborTransport(cbor) })
    expect(await remote.sum(Uint8Array.of(1, 2, 3))).to.equal(6)
    const json = new WebSocket(address)
    const older = await expose<Api>({}, { transport: json })
    expect(await older.sum(Uint8Array.of(4, 5))).to.equal(9)
    // the server lived through both
    expect(await remote.sum(Uint8Array.of(7))).to.equal(7)
    cbor.close()
    json.close()
  },
  server => server.on('connection', socket => {
    expose(api, { transport: cborTransport(socket) }).catch(() => {})
    expose(api, {
      transport: {
        isJson: true,
        emit: message => socket.send(JSON.stringify(message)),
        receive: listener => {
          // `cborTransport` made the socket hand binary frames over as an ArrayBuffer
          socket.on('message', (data, binary) => { if (!binary) listener(JSON.parse(data.toString()) as Message, {}) })
        },
      },
    }).catch(() => {})
  }),
)
