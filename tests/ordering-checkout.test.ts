import { afterAll, beforeAll, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { isolated, uid } from '../scripts/database'
import { createApp } from '../src/index'
import { orders, quotes } from '../src/schema'
import type { Quote, Settings, Order } from '../web/src/api'

const app = createApp({ clock: () => new Date('2026-01-09T19:00:00Z') })
let fixture: Awaited<ReturnType<typeof isolated>>

beforeAll(async () => {
  fixture = await isolated()
}, 30000)

afterAll(async () => {
  await fixture?.close()
})

async function request<T = unknown>(
  path: string,
  options: { method?: string; body?: object; key?: string } = {},
): Promise<{ http: number; data: T }> {
  const response = await app.request(
    '/api/' + path,
    {
      method: options.method ?? (options.body ? 'POST' : 'GET'),
      headers: {
        Authorization: 'Bearer ' + fixture.tokens[0],
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.key ? { 'Idempotency-Key': options.key } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    },
    { DATABASE_URL: fixture.url },
  )
  return { http: response.status, data: await response.json() }
}

const cart = {
  mode: 'delivery',
  customerId: uid(1, 10),
  items: [
    { itemId: uid(1, 1), quantity: 2 },
    { itemId: uid(1, 2), quantity: 1 },
  ],
}

async function quote() {
  const response = await request<Quote>('quotes', { body: cart })
  expect(response.http).toBe(200)
  return response.data
}

async function updateDeliveryFee(cents: number) {
  const { data: settings } = await request<Settings>('settings')
  const response = await request('settings', {
    method: 'PATCH',
    body: { expectedVersion: settings.version, patch: { deliveryFeeCents: cents } },
  })
  expect(response.http).toBe(200)
}

it('calculates integer-cent line prices, subtotal, fee, and total server-side and persists the quote', async () => {
  const response = await quote()
  const expected = {
    lines: [
      { itemId: uid(1, 1), name: 'Roast squash bowl', quantity: 2, unitCents: 900, lineCents: 1800 },
      { itemId: uid(1, 2), name: 'Mint lemonade', quantity: 1, unitCents: 200, lineCents: 200 },
    ],
    subtotalCents: 2000,
    feeCents: 200,
    totalCents: 2200,
  }
  expect(response).toMatchObject(expected)
  const [stored] = await fixture.db
    .select()
    .from(quotes)
    .where(and(eq(quotes.restaurantId, 'linden'), eq(quotes.id, response.id)))
  expect(stored).toMatchObject(expected)
})

it('requires a fresh quote when line prices change even if the basket total stays the same', async () => {
  const before = await quote()
  async function setPrice(item: number, priceCents: number) {
    const response = await request('menu-items/' + uid(1, item), {
      method: 'PATCH',
      body: { priceCents },
    })
    expect(response.http).toBe(200)
  }
  try {
    await setPrice(1, 850)
    await setPrice(2, 300)
    const result = await request('orders', {
      body: { quoteId: before.id },
      key: 'offsetting-price-changes',
    })
    expect(result.http).toBe(409)
    expect(result.data).toMatchObject({
      code: 'QUOTE_CHANGED',
      details: {
        quoted: { totalCents: 2200 },
        current: {
          totalCents: 2200,
          lines: [{ unitCents: 850 }, { unitCents: 300 }],
        },
      },
    })
    const stored = await fixture.db.select().from(orders).where(eq(orders.quoteId, before.id))
    expect(stored).toHaveLength(0)
  } finally {
    await setPrice(1, 900)
    await setPrice(2, 200)
  }
})

it('preserves the order snapshot after item names, unit prices, and delivery fees change', async () => {
  const before = await quote()
  const result = await request<Order>('orders', {
    body: { quoteId: before.id },
    key: 'historical-snapshot',
  })
  expect(result.http).toBe(200)
  const orderId = result.data.id

  const edit = await request('menu-items/' + uid(1, 2), {
    method: 'PATCH',
    body: { name: 'Iced lemonade', priceCents: 400 },
  })
  expect(edit.http).toBe(200)
  await updateDeliveryFee(350)
  const updatedQuote = await quote()
  expect(updatedQuote).toMatchObject({
    lines: [{ unitCents: 900 }, { name: 'Iced lemonade', unitCents: 400 }],
    subtotalCents: 2200,
    feeCents: 350,
    totalCents: 2550,
  })

  const snapshot = {
    lines: before.lines,
    subtotalCents: 2000,
    feeCents: 200,
    totalCents: 2200,
  }
  const detail = await request('orders/' + orderId)
  expect(detail.http).toBe(200)
  expect(detail.data).toMatchObject(snapshot)
  const [stored] = await fixture.db
    .select()
    .from(orders)
    .where(and(eq(orders.restaurantId, 'linden'), eq(orders.id, orderId)))
  expect(stored).toMatchObject(snapshot)
})
