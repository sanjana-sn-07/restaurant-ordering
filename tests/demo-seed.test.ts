import { afterAll, beforeAll, expect, it } from 'vitest'
import { asc, desc, eq } from 'drizzle-orm'
import { initialize, isolated, uid } from '../scripts/database'
import { demoOrders, seedCatalog } from '../scripts/demo-seed'
import { evaluate, transitions } from '../src/policy'
import { customers, events, items, orders, quotes, settings, type Action } from '../src/schema'

const anchor = new Date('2026-01-09T20:00:00Z')
let fixture: Awaited<ReturnType<typeof isolated>>

beforeAll(async () => {
  fixture = await isolated(anchor)
}, 30000)

afterAll(async () => {
  await fixture?.close()
})

it('gives the two restaurants different ordering configurations', async () => {
  const [cais, linden] = await fixture.db.select().from(settings).orderBy(asc(settings.restaurantId))
  for (const rule of [
    'deliveryEnabled',
    'timezone',
    'hours',
    'prepMinutes',
    'pickupMinimumCents',
    'deliveryMinimumCents',
    'deliveryFeeCents',
    'autoAccept',
  ] as const)
    expect(cais[rule], rule).not.toEqual(linden[rule])
})

it.each([
  { venue: 'linden', r: 1, active: ['pending', 'accepted', 'preparing', 'ready', 'dispatched'] },
  { venue: 'cais', r: 2, active: ['accepted', 'preparing', 'ready'] },
])(
  'creates realistic $venue tickets with legal prices, times and transitions',
  async ({ venue, r, active }) => {
    const db = fixture.db
    const [s] = await db.select().from(settings).where(eq(settings.restaurantId, venue))
    const menu = await db.select().from(items).where(eq(items.restaurantId, venue))
    const patrons = await db.select().from(customers).where(eq(customers.restaurantId, venue))
    const tickets = await db
      .select()
      .from(orders)
      .where(eq(orders.restaurantId, venue))
      .orderBy(desc(orders.id))
    const snapshots = await db
      .select()
      .from(quotes)
      .where(eq(quotes.restaurantId, venue))
      .orderBy(asc(quotes.id))
    const history = await db
      .select()
      .from(events)
      .where(eq(events.restaurantId, venue))
      .orderBy(asc(events.version))
    expect(menu).toHaveLength(9)
    expect(patrons).toHaveLength(10)
    expect(tickets).toHaveLength(48)
    expect(snapshots).toHaveLength(48)
    expect(tickets[0].id).toBe(uid(r, 100))
    expect(
      tickets.filter((row) => Object.keys(transitions(row)).length).map((row) => row.status),
    ).toEqual(active)
    expect(new Set(tickets.map((row) => row.customerId)).size).toBe(10)
    expect(tickets.slice(0, 10).map((row) => row.customerId)).not.toEqual(
      tickets.slice(10, 20).map((row) => row.customerId),
    )
    for (let i = 1; i < tickets.length; i++) {
      expect(Date.parse(tickets[i - 1].createdAt)).toBeGreaterThan(Date.parse(tickets[i].createdAt))
    }
    expect(new Set(tickets.map((row) => row.totalCents)).size).toBeGreaterThan(15)
    expect(new Set(tickets.map((row) => row.createdAt.slice(0, 10))).size).toBeGreaterThanOrEqual(6)
    for (const [i, ticket] of tickets.entries()) {
      const { facts, price } = evaluate(s, menu, ticket.mode, ticket.lines, new Date(ticket.createdAt))
      expect(facts.blockers).toEqual([])
      expect(ticket).toMatchObject(price)
      expect(snapshots[i]).toMatchObject({
        ...price,
        id: ticket.quoteId,
        customerId: ticket.customerId,
        mode: ticket.mode,
      })
      const steps = history.filter((row) => row.orderId === ticket.id)
      expect(steps).toHaveLength(ticket.version)
      expect(steps[0]).toMatchObject({
        action: 'create',
        status: s.autoAccept ? 'accepted' : 'pending',
        actor: 'demo:checkout',
        previous: null,
        occurredAt: ticket.createdAt,
      })
      for (const [j, step] of steps.entries()) {
        expect(step.version).toBe(j + 1)
        expect(Date.parse(step.occurredAt)).toBeLessThanOrEqual(anchor.getTime())
        if (!j) continue
        const prev = steps[j - 1]
        expect(step.actor).toBe('demo:operator')
        expect(step.previous).toBe(prev.status)
        expect(step.status).toBe(
          transitions({ mode: ticket.mode, status: prev.status })[step.action as Action],
        )
        expect(Date.parse(step.occurredAt)).toBeGreaterThan(Date.parse(prev.occurredAt))
      }
      expect(steps.at(-1)?.status).toBe(ticket.status)
    }
  },
)

it('replays the same data for a fixed clock and preserves operator edits on subsequent setup', async () => {
  const db = fixture.db
  const [s] = await db.select().from(settings).where(eq(settings.restaurantId, 'linden'))
  const catalog = seedCatalog('linden', 1, true)
  const expected = demoOrders(s, 1, catalog, anchor)
  const current = async () =>
    db.select().from(orders).where(eq(orders.restaurantId, 'linden')).orderBy(desc(orders.id))
  expect(await current()).toMatchObject(expected.tickets)
  await db
    .update(items)
    .set({ available: false })
    .where(eq(items.id, uid(1, 1)))
  await initialize(db, fixture.tokens, new Date('2026-12-18T19:55:00Z'))
  expect(await current()).toMatchObject(expected.tickets)
  const [edited] = await db
    .select()
    .from(items)
    .where(eq(items.id, uid(1, 1)))
  expect(edited.available).toBe(false)
})

it('respects Monday closures and daylight-saving time with a summer reference', async () => {
  const [s] = await fixture.db.select().from(settings).where(eq(settings.restaurantId, 'cais'))
  const catalog = seedCatalog('cais', 2, true)
  const monday = new Date('2026-07-06T19:55:00Z')
  const sample = demoOrders(s, 2, catalog, monday)
  expect(sample.tickets).toHaveLength(48)
  for (const ticket of sample.tickets) {
    expect(['completed', 'cancelled']).toContain(ticket.status)
    expect(
      evaluate(s, catalog.menu, ticket.mode, ticket.lines, new Date(ticket.createdAt)).facts.blockers,
    ).toEqual([])
  }
})
