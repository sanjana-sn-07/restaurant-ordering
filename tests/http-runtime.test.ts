import { afterAll, beforeAll, expect, it } from 'vitest'
import { isolated, uid } from '../scripts/database'
import { createApp } from '../src/index'
import { isoInstant } from '../src/schema'

let fixture: Awaited<ReturnType<typeof isolated>>

beforeAll(async () => {
  fixture = await isolated()
}, 30000)

afterAll(async () => {
  await fixture?.close()
})

type Options = { method?: string; body?: object; key?: string; env?: Record<string, string> }
function request(app: ReturnType<typeof createApp>, path: string, options: Options = {}) {
  const { method = options.body ? 'POST' : 'GET', body, key, env = {} } = options
  return app.request(
    '/api/' + path,
    {
      method,
      headers: {
        Authorization: 'Bearer ' + fixture.tokens[0],
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    },
    { DATABASE_URL: fixture.url, ...env },
  )
}
const basket = {
  mode: 'pickup',
  customerId: uid(1, 10),
  items: [{ itemId: uid(1, 1), quantity: 1 }],
}
const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/

it('serves every timestamp as an ISO 8601 instant', async () => {
  const app = createApp({
    clock: () => new Date('2026-01-09T19:00:00Z'),
    model: async () => ({ name: 'proposeOrderAction', args: { order: 'order_1', action: 'cancel' } }),
  })
  const quote = await (await request(app, 'quotes', { body: basket })).json()
  expect(quote).toMatchObject({
    createdAt: '2026-01-09T19:00:00.000Z',
    fulfillmentAt: '2026-01-09T19:15:00.000Z',
  })
  const order = await (
    await request(app, 'orders', { body: { quoteId: quote.id }, key: 'iso-check' })
  ).json()
  expect(order).toMatchObject({ createdAt: quote.createdAt, fulfillmentAt: quote.fulfillmentAt })

  const list = (await (await request(app, 'orders')).json()) as { orders: { createdAt: string }[] }
  expect(list.orders).not.toHaveLength(0)
  for (const listed of list.orders) expect(listed.createdAt).toMatch(iso)
  const detail = await (await request(app, 'orders/' + uid(1, 100))).json()
  expect(detail.createdAt).toBe('2026-01-09T19:50:00.000Z')
  for (const event of detail.events) expect(event.occurredAt).toMatch(iso)

  const reply = await (
    await request(app, 'assistant', { body: { message: 'Cancel order ' + uid(1, 100) } })
  ).json()
  expect(reply.proposal.expiresAt).toBe('2026-01-09T19:05:00.000Z')
})

it.each([
  ['2026-01-09 20:00:00+00', '2026-01-09T20:00:00.000Z'],
  ['2026-01-09 20:00:00.123456+00', '2026-01-09T20:00:00.123Z'],
  ['2026-01-09 21:30:00+01:30', '2026-01-09T20:00:00.000Z'],
  ['1900-01-01 00:00:00+00:19:32', '1899-12-31T23:40:28.000Z'],
  ['2026-01-09T20:00:00.000Z', '2026-01-09T20:00:00.000Z'],
])('converts the PostgreSQL timestamp %s to %s', (value, expected) => {
  expect(isoInstant(value)).toBe(expected)
})

it('uses a valid DEMO_NOW as the clock and rejects an invalid one', async () => {
  const app = createApp()
  const quoted = await request(app, 'quotes', {
    body: basket,
    env: { DEMO_NOW: '2026-01-09T21:00:00+01:00' },
  })
  expect(quoted.status).toBe(200)
  expect((await quoted.json()).createdAt).toBe('2026-01-09T20:00:00.000Z')
  for (const DEMO_NOW of ['soon', '2026-01-09', '2026-02-30T12:00:00Z']) {
    const response = await request(app, 'settings', { env: { DEMO_NOW } })
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'INVALID_CLOCK' })
  }
})

it('words unexpected failures for reads, checkout retries and other writes', async () => {
  const app = createApp({ clock: () => new Date('2026-01-09T19:00:00Z') })
  const { version } = await (await request(app, 'settings')).json()
  const tables = ['menu_items', 'submissions', 'settings_history']
  for (const table of tables) await fixture.pool.query(`alter table ${table} rename to ${table}_hidden`)
  try {
    const failures = [
      await request(app, 'menu-items'),
      await request(app, 'orders', { body: { quoteId: uid(1, 20) }, key: 'retry-me' }),
      await request(app, 'settings', {
        method: 'PATCH',
        body: { patch: { prepMinutes: 16 }, expectedVersion: version },
      }),
    ]
    expect(failures.map((response) => response.status)).toEqual([503, 503, 503])
    expect(await Promise.all(failures.map((response) => response.json()))).toEqual(
      [
        'The service is unavailable. Try again shortly.',
        'Could not verify the result. Retry submissions with the same key.',
        'Could not verify the result. Check the current state before retrying.',
      ].map((message) => ({ code: 'SERVICE_UNAVAILABLE', message })),
    )
  } finally {
    for (const table of tables)
      await fixture.pool.query(`alter table ${table}_hidden rename to ${table}`)
  }
  expect((await (await request(app, 'settings')).json()).version).toBe(version)
})
