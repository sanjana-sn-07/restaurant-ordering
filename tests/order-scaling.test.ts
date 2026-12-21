import { afterAll, beforeAll, expect, it } from 'vitest'
import { isolated, uid } from '../scripts/database'
import { createApp } from '../src/index'
import { diagnose, getOrder, listOrders, quote, submit, type Context } from '../src/service'
import type { Cart } from '../src/policy'

let fixture: Awaited<ReturnType<typeof isolated>>
let venue: Context
const app = createApp()
const cart: Cart = {
  mode: 'pickup',
  customerId: uid(1, 10),
  items: [{ itemId: uid(1, 1), quantity: 2 }],
}

beforeAll(async () => {
  fixture = await isolated()
  venue = { db: fixture.db, restaurantId: 'linden', clock: () => new Date('2026-01-09T20:00:00Z') }
}, 30_000)
afterAll(async () => fixture?.close())

async function page(query: string, authorized = true) {
  const headers = new Headers()
  if (authorized) headers.set('Authorization', 'Bearer ' + fixture.tokens[0])
  return app.request('/api/orders' + query, { headers }, { DATABASE_URL: fixture.url })
}
const ids = (page: { orders: { id: string }[] }) => page.orders.map((order) => order.id)

it('validates paging and filters and confines the cursor to the restaurant', async () => {
  expect((await page('', false)).status).toBe(401)
  for (const query of [
    '?limit=0',
    '?limit=101',
    '?limit=1.5',
    '?limit=3&limit=4',
    '?status=open',
    '?mode=dine-in',
    '?cursor=bad',
    '?extra=1',
  ]) {
    expect((await page(query)).status, query).toBe(400)
  }
  expect((await page('?cursor=' + uid(2, 100))).status).toBe(404)
  expect(await (await page('?customerId=' + uid(2, 10))).json()).toEqual({
    orders: [],
    nextCursor: null,
  })
})

it('filters in PostgreSQL, returns only list columns and no cursor after the last row', async () => {
  const first = await (await page('?status=active&limit=2')).json()
  expect(Object.keys(first.orders[0]).sort()).toEqual([
    'createdAt',
    'id',
    'mode',
    'status',
    'timezone',
    'totalCents',
  ])
  expect(first.nextCursor).toBe(first.orders[1].id)
  const next = await (await page('?status=active&limit=2&cursor=' + first.nextCursor)).json()
  expect(next.nextCursor).toBeNull()
  const all = (await listOrders(venue)).orders
  const unfinished = all.filter((order) => !['cancelled', 'completed'].includes(order.status))
  expect([...ids(first), ...ids(next)]).toEqual(unfinished.map((order) => order.id))
  const history = await listOrders(venue, { status: 'history' })
  expect(history.orders.map((order) => order.status).sort()).toEqual(['cancelled', 'completed'])
  expect(ids(await listOrders(venue, { status: 'ready', mode: 'pickup' }))).toEqual([uid(1, 103)])
  expect(ids(await listOrders(venue, { status: 'ready', mode: 'delivery' }))).toEqual([])
  expect(ids(await listOrders(venue, { customerId: uid(1, 10) })).sort()).toEqual([
    uid(1, 100),
    uid(1, 103),
  ])
})

it('resolves customer names within the venue even when UUIDs coincide', async () => {
  await fixture.pool.query('INSERT INTO customers ("restaurantId", id, name) VALUES ($1, $2, $3)', [
    'cais',
    uid(1, 10),
    'Other venue',
  ])
  const detail = await getOrder(venue, uid(1, 100))
  expect(detail).toMatchObject({ customerId: uid(1, 10), customerName: 'Sam' })
  await expect(getOrder(venue, uid(2, 100))).rejects.toMatchObject({ status: 404 })
})

it('traverses timestamp ties without skipping rows or repeating a page after a newer insertion', async () => {
  async function place(key: string, context = venue) {
    const q = await quote(context, cart)
    return submit(context, key, { quoteId: q.id, note: '' })
  }
  await Promise.all(['a', 'b', 'c'].map((key) => place(key)))
  const expected = ids(await listOrders(venue))
  const first = await listOrders(venue, { limit: 2 })
  await place('d', { ...venue, clock: () => new Date('2026-01-09T20:03:00Z') })
  const second = await listOrders(venue, { cursor: first.nextCursor!, limit: 100 })
  expect([...ids(first), ...ids(second)]).toEqual(expected)
  expect(second.nextCursor).toBeNull()
})

it('locks only basket dishes for both quote and checkout', async () => {
  async function assertLocks() {
    const lock = (n: number) =>
      fixture.pool.query(
        'SELECT id FROM menu_items WHERE "restaurantId" = $1 AND id = $2 FOR UPDATE NOWAIT',
        [venue.restaurantId, uid(1, n)],
      )
    expect((await lock(2)).rowCount).toBe(1)
    await expect(lock(1)).rejects.toMatchObject({ code: '55P03' })
  }
  const q = await fixture.db.transaction(async (db) => {
    const result = await quote({ ...venue, db }, cart)
    await assertLocks()
    return result
  })
  await fixture.db.transaction(async (db) => {
    await submit({ ...venue, db }, 'lock-check', { quoteId: q.id, note: '' })
    await assertLocks()
  })
})

it('counts the sellable menu for a failed quote and for a diagnosis of one basket', async () => {
  const unavailable = [{ itemId: uid(1, 4), quantity: 1 }]
  const [facts] = (await diagnose(venue, ['pickup'], [{ item: 'Garden soup', quantity: 1 }])).checks
  expect(facts.sellableItems).toBe(3)
  expect(facts.blockers.map((b) => b.code)).toEqual(['ITEM_UNAVAILABLE'])
  await expect(quote(venue, { ...cart, items: unavailable })).rejects.toMatchObject({
    code: 'ITEM_UNAVAILABLE',
    details: { sellableItems: 3 },
  })
  await fixture.pool.query('UPDATE menu_items SET available=false WHERE "restaurantId"=$1', ['linden'])
  await expect(quote(venue, cart)).rejects.toMatchObject({
    code: 'EMPTY_MENU',
    details: { sellableItems: 0 },
  })
  expect((await diagnose(venue, ['pickup'])).checks[0].sellableItems).toBe(0)
})
