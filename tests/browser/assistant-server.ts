import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'vite'
import { isolated } from '../../scripts/database'
import { createApp } from '../../src/index'
import type { Model } from '../../src/model'

// Each shortcut needs one tool call. The server writes the diagnosis and proposal replies.
const model: Model = async (messages) => {
  const last = messages.at(-1)!
  if (last.role !== 'user') throw new Error('Unexpected follow-up model call')
  const said = last.content
  if (said === "Why can't customers place delivery orders right now?")
    return { name: 'diagnoseOrdering', args: { mode: 'delivery' } }
  if (said === 'Set the delivery minimum to €20 and the fee to €3.50. Leave pickup unchanged.')
    return {
      name: 'proposeSettingsChange',
      args: {
        changes: [
          { setting: 'deliveryMinimum', value: '20' },
          { setting: 'deliveryFee', value: '3.50' },
        ],
      },
    }
  // The model reads an order ID as a short reference such as order_1.
  if (said.startsWith('Cancel order '))
    return { name: 'proposeOrderAction', args: { order: said.slice(13), action: 'cancel' } }
  throw new Error('Unexpected browser test prompt')
}

const app = createApp({ model, clock: () => new Date('2026-01-09T20:50:00Z') })
const fixture = await isolated(new Date('2026-01-09T20:00:00Z'))
try {
  const server = await createServer({
    configFile: false,
    root: 'web',
    logLevel: 'silent',
    esbuild: { jsx: 'automatic' },
    // A standalone Vite server exits the process when stdin closes, before the database is dropped.
    server: { middlewareMode: true, hmr: false, watch: null },
    plugins: [
      {
        name: 'assistant-browser-test-api',
        configureServer(server) {
          server.middlewares.use(async (incoming, outgoing, next) => {
            const path = incoming.url ?? '/'
            if (!path.startsWith('/api/')) return next()
            try {
              const headers = new Headers()
              for (let i = 0; i < incoming.rawHeaders.length; i += 2)
                headers.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1])
              const chunks: Buffer[] = []
              for await (const chunk of incoming) chunks.push(chunk)
              const reply = await app.request(
                path,
                {
                  method: incoming.method,
                  headers,
                  body: chunks.length ? Buffer.concat(chunks) : undefined,
                },
                { DATABASE_URL: fixture.url },
              )
              outgoing.writeHead(reply.status, Object.fromEntries(reply.headers))
              outgoing.end(await reply.text())
            } catch (error) {
              next(error)
            }
          })
        },
      },
    ],
  })
  const http = createHttpServer(server.middlewares)
  try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject)
      http.listen(0, '127.0.0.1', resolve)
    })
    const address = http.address()
    if (!address || typeof address === 'string') throw new Error('Browser test server has no port')
    // The Python runner consumes this line. The token works only in this disposable database.
    console.log(
      JSON.stringify({
        url: 'http://127.0.0.1:' + address.port,
        token: fixture.tokens[0],
        tokens: fixture.tokens,
      }),
    )
    process.stdin.resume()
    await new Promise<void>((resolve) => {
      process.stdin.once('end', resolve)
    })
  } finally {
    http.closeAllConnections()
    await new Promise<void>((resolve) => http.close(() => resolve()))
    await server.close()
  }
} finally {
  await fixture.close()
}
