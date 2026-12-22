import { createServer, type Server } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { nodeTransport } from './safe-fetch'

let server: Server | undefined
afterEach(() => server?.close())

describe('nodeTransport', () => {
  it('accepts a stream server whose status line ends with a bare LF', async () => {
    server = createServer((sock) => {
      sock.once('data', () => sock.end('HTTP/1.1 200 OK\nContent-Type: audio/mpeg\r\n\r\nabc'))
    })
    await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const res = await nodeTransport(
      new URL(`http://stream.invalid:${port}/live`),
      { address: '127.0.0.1', family: 4 },
      {},
      { timeoutMs: 2000 },
    )
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('audio/mpeg')
    res.destroy()
  })
})
