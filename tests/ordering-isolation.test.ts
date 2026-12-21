import { afterAll, beforeAll, expect, it } from 'vitest'
import { createApp } from '../src/index'
import type { Settings } from '../src/schema'
import { isolated, uid } from '../scripts/database'

let fixture: Awaited<ReturnType<typeof isolated>>
const clock = () => new Date('2026-01-09T19:00:00Z')
const app = createApp({ clock })
const linden = 1
const cais = 2

beforeAll(async () => {
  fixture = await isolated()
}, 30000)
afterAll(async () => {
  await fixture?.close()
})

async function request(
  venue: number | 'invalid' | null,
  path: string,
  method = 'GET',
  body?: object,
  key?: string,
  worker = app,
) {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (venue === 'invalid') headers.set('Authorization', 'Bearer invalid-fixture-token')
  else if (venue !== null) headers.set('Authorization', 'Bearer ' + fixture.tokens[venue - 1])
  if (key) headers.set('Idempotency-Key', key)
  return worker.request(
    '/api/' + path,
    { method, headers, body: body ? JSON.stringify(body) : undefined },
    { DATABASE_URL: fixture.url },
  )
}

async function ok<T>(response: Promise<Response>) {
  const result = await response
  expect(result.status).toBe(200)
  return (await result.json()) as T
}

async function problem(response: Promise<Response>, status: number, code: string) {
  const result = await response
  expect(result.status).toBe(status)
  expect(await result.json()).toMatchObject({ code })
}

type SettingsView = Omit<Settings, 'restaurantId'>
type Identified = { id: string }
type OrderSummary = Identified & { version: number; status: string }
type OrderPage = { orders: Identified[]; nextCursor: string | null }

const basket = (venue: number) => ({
  mode: 'pickup',
  customerId: uid(venue, 10),
  items: [{ itemId: uid(venue, 1), quantity: 2 }],
})

const protectedRoutes = [
  ['GET', 'restaurant'],
  ['GET', 'settings'],
  ['PATCH', 'settings'],
  ['GET', 'menu-items'],
  ['POST', 'menu-items'],
  ['PATCH', 'menu-items/' + uid(linden, 1)],
  ['GET', 'customers'],
  ['POST', 'customers'],
  ['GET', 'customers/' + uid(linden, 10)],
  ['POST', 'quotes'],
  ['GET', 'orders'],
  ['POST', 'orders'],
  ['GET', 'orders/' + uid(linden, 100)],
  ['POST', 'orders/' + uid(linden, 100) + '/actions'],
  ['POST', 'assistant'],
  ['GET', 'proposals/' + uid(linden, 100)],
  ['POST', 'proposals/' + uid(linden, 100) + '/decision'],
] as const

it.each(protectedRoutes)('%s %s requires a valid venue bearer token', async (method, path) => {
  await problem(request(null, path, method), 401, 'UNAUTHORIZED')
  await problem(request('invalid', path, method), 401, 'UNAUTHORIZED')
})

it.each([
  { venue: linden, id: 'linden', name: 'Linden Kitchen', foreignVenue: cais },
  { venue: cais, id: 'cais', name: 'Cais Noodle Bar', foreignVenue: linden },
])(
  '$name token resolves that venue and returns its own catalog and order lists',
  async ({ venue, id, name, foreignVenue }) => {
    expect(await ok(request(venue, 'restaurant'))).toEqual({ id, name })
    const items = await ok<Identified[]>(request(venue, 'menu-items'))
    expect(items.map((item) => item.id)).toEqual([1, 2, 3, 4].map((n) => uid(venue, n)))
    const customers = await ok<Identified[]>(request(venue, 'customers'))
    expect(customers.map((customer) => customer.id)).toEqual([10, 11, 12].map((n) => uid(venue, n)))

    const { orders } = await ok<OrderPage>(request(venue, 'orders'))
    expect(orders.map((order) => order.id).sort()).toEqual(
      [100, 101, 102, 103, 104, 105].map((n) => uid(venue, n)),
    )
    const own = await ok<OrderPage>(request(venue, 'orders?customerId=' + uid(venue, 10)))
    expect(own.orders.map((order) => order.id).sort()).toEqual([100, 103].map((n) => uid(venue, n)))
    const foreign = await ok<OrderPage>(request(venue, 'orders?customerId=' + uid(foreignVenue, 10)))
    expect(foreign.orders).toEqual([])
  },
)

it('reads and edits settings for the token venue only', async () => {
  const beforeLinden = await ok<SettingsView>(request(linden, 'settings'))
  const beforeCais = await ok<SettingsView>(request(cais, 'settings'))
  expect(beforeLinden.timezone).toBe('Europe/Berlin')
  expect(beforeCais.timezone).toBe('Europe/Lisbon')
  const patch = { deliveryFeeCents: 375 }
  await problem(
    request(linden, 'settings', 'PATCH', {
      expectedVersion: beforeLinden.version,
      patch: { ...patch, restaurantId: 'cais' },
    }),
    400,
    'INVALID_INPUT',
  )
  expect(
    await ok(request(linden, 'settings', 'PATCH', { expectedVersion: beforeLinden.version, patch })),
  ).toEqual({ ...beforeLinden, ...patch, version: beforeLinden.version + 1 })
  expect(await ok(request(cais, 'settings'))).toEqual(beforeCais)
})

it('updates only the owning venue menu item', async () => {
  const originalItems = await ok<Identified[]>(request(cais, 'menu-items'))
  const itemId = uid(cais, 1)
  await problem(request(linden, 'menu-items/' + itemId, 'PATCH', { priceCents: 100 }), 404, 'NOT_FOUND')
  expect(await ok(request(cais, 'menu-items'))).toEqual(originalItems)
  expect(await ok(request(cais, 'menu-items/' + itemId, 'PATCH', { priceCents: 100 }))).toMatchObject({
    id: itemId,
    priceCents: 100,
  })
})

it('creates a menu item in the token venue only, ready to be ordered there', async () => {
  const dish = { name: 'Plum cake', priceCents: 450 }
  await problem(
    request(linden, 'menu-items', 'POST', { ...dish, restaurantId: 'cais' }),
    400,
    'INVALID_INPUT',
  )
  for (const invalid of [{ name: 'Plum cake' }, { ...dish, priceCents: 100001 }, { ...dish, name: ' ' }])
    await problem(request(linden, 'menu-items', 'POST', invalid), 400, 'INVALID_INPUT')
  const item = await ok<Identified>(request(linden, 'menu-items', 'POST', dish))
  expect(item).toEqual({ ...dish, id: item.id, description: '', available: true })
  expect(await ok(request(linden, 'menu-items'))).toContainEqual(item)
  expect(await ok(request(cais, 'menu-items'))).not.toContainEqual(item)

  const order = { ...basket(linden), items: [{ itemId: item.id, quantity: 2 }] }
  expect(await ok(request(linden, 'quotes', 'POST', order))).toMatchObject({ subtotalCents: 900 })
  await problem(
    request(cais, 'quotes', 'POST', { ...order, customerId: uid(cais, 10) }),
    422,
    'ITEM_UNAVAILABLE',
  )
  const hidden = { ...dish, description: 'Off the menu', available: false }
  expect(await ok(request(linden, 'menu-items', 'POST', hidden))).toMatchObject(hidden)
})

it('creates customers in the token venue only and denies foreign customer reads', async () => {
  const name = 'Test walk-in'
  await problem(
    request(linden, 'customers', 'POST', { name, restaurantId: 'cais' }),
    400,
    'INVALID_INPUT',
  )
  const customer = await ok<Identified>(request(linden, 'customers', 'POST', { name }))
  expect(await ok(request(linden, 'customers/' + customer.id))).toEqual({ id: customer.id, name })
  expect(await ok(request(linden, 'customers'))).toContainEqual({ id: customer.id, name })
  expect(await ok(request(cais, 'customers'))).not.toContainEqual({ id: customer.id, name })
  await problem(request(cais, 'customers/' + customer.id), 404, 'NOT_FOUND')
})

it('rejects foreign customers and menu items in quotes and denies foreign quote submission', async () => {
  await problem(
    request(linden, 'quotes', 'POST', { ...basket(linden), customerId: uid(cais, 10) }),
    404,
    'NOT_FOUND',
  )
  await problem(
    request(linden, 'quotes', 'POST', { ...basket(linden), items: basket(cais).items }),
    422,
    'ITEM_UNAVAILABLE',
  )
  const quote = await ok<Identified>(request(cais, 'quotes', 'POST', basket(cais)))
  const key = 'scoped-checkout'
  await problem(request(linden, 'orders', 'POST', { quoteId: quote.id }, key), 404, 'NOT_FOUND')
  const order = await ok<Identified>(request(cais, 'orders', 'POST', { quoteId: quote.id }, key))
  expect(await ok(request(cais, 'orders/' + order.id))).toMatchObject({
    id: order.id,
    quoteId: quote.id,
  })
  await problem(request(linden, 'orders/' + order.id), 404, 'NOT_FOUND')
})

it('denies access to another venue order and leaves its history intact', async () => {
  const path = 'orders/' + uid(cais, 100)
  const before = await ok<OrderSummary>(request(cais, path))
  await problem(request(linden, path), 404, 'NOT_FOUND')
  await problem(
    request(linden, path + '/actions', 'POST', { action: 'cancel', expectedVersion: before.version }),
    404,
    'NOT_FOUND',
  )
  expect(await ok(request(cais, path))).toEqual(before)
})

it('rejects a restaurant named in an assistant request', async () => {
  await problem(
    request(linden, 'assistant', 'POST', { message: 'Show settings', restaurantId: 'cais' }),
    400,
    'INVALID_INPUT',
  )
})
