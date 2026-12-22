import { WebSocketServer } from 'ws'

const server = new WebSocketServer({ port: 3001 })

server.on('connection', (socket) => {
  socket.on('message', (data, binary) => {
    for (const client of server.clients) {
      if (client !== socket && client.readyState === 1) client.send(data, { binary })
    }
  })
})

console.log('ws relay listening on :3001')
