import { beforeAll, afterAll, expect, it } from 'vitest'
import { and, eq, gt, sql } from 'drizzle-orm'
import { createApp } from '../src/index'
import { isolated, queueWrites, uid } from './support'
import { settings, orders, events, changes, activeOrderStates } from '../src/schema'
import { transitions } from '../src/policy'
import { propose } from '../src/service'

let fixture: Awaited<ReturnType<typeof isolated>>
const base = '2026-01-09T19:00:00Z'
let time = base
const app = createApp({ clock: () => new Date(time) })
beforeAll(async () => {
  fixture = await isolated()
  // Test exact €20 boundary with a basket of two bowls and a drink.
  await patch({ deliveryMinimumCents: 2000, deliveryFeeCents: 350 })
}, 30000)
afterAll(async () => {
  await fixture?.close()
})
async function api(path: string, body?: object, method = body ? 'POST' : 'GET', r = 1, key?: string) {
  const response = await app.request(
    '/api/' + path,
    {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + fixture.tokens[r - 1],
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    },
    { DATABASE_URL: fixture.url },
  )
  return { ...((await response.json()) as any), http: response.status }
}
const cart = (r = 1) => ({
  customerId: uid(r, 10),
  mode: 'delivery',
  items: [
    { itemId: uid(r, 1), quantity: 2 },
    { itemId: uid(r, 2), quantity: 1 },
  ],
})
const submit = (quoteId: string, key = crypto.randomUUID() as string, note = '') =>
  api('orders', { quoteId, note }, 'POST', 1, key)
const patch = async (patch: object, expectedVersion?: number) =>
  api(
    'settings',
    { patch, expectedVersion: expectedVersion ?? (await api('settings')).version },
    'PATCH',
  )
const edit = (v: object) => api('menu-items/' + uid(1, 2), v, 'PATCH')
const orderCount = async () => (await fixture.db.select().from(orders)).length
const decision = (proposal: string, r = 1, decision = 'confirm') =>
  api('proposals/' + proposal + '/decision', { decision }, 'POST', r)
const history = async (id: string, restaurantId = 'linden') =>
  fixture.db
    .select()
    .from(events)
    .where(and(eq(events.restaurantId, restaurantId), eq(events.orderId, id)))
    .orderBy(events.version)
const settingsRow = async () =>
  (await fixture.db.select().from(settings).where(eq(settings.restaurantId, 'linden')))[0]
it.each([
  ['pending', 'delivery', ['accept', 'cancel', 'reject']],
  ['accepted', 'delivery', ['cancel', 'start']],
  ['preparing', 'delivery', ['cancel', 'ready']],
  ['ready', 'pickup', ['cancel', 'complete']],
  ['ready', 'delivery', ['cancel', 'dispatch']],
  ['dispatched', 'delivery', ['complete', 'fail']],
  ['completed', 'pickup', []],
  ['rejected', 'delivery', []],
  ['cancelled', 'delivery', []],
  ['failed', 'delivery', []],
] as const)('a %s %s order allows exactly %j', (status, mode, allowed) => {
  expect(Object.keys(transitions({ mode, status })).sort()).toEqual(allowed)
  // The "active" filter and its index list the states that still allow an action.
  expect(activeOrderStates.includes(status)).toBe(allowed.length > 0)
})
it('refuses a patch with one invalid field as a whole and keeps the previous settings', async () => {
  const overnight = { open: '18:00', close: '02:00' }
  const old = await settingsRow()
  for (const [invalid, code] of [
    [{ timezone: 'Mars/Base' }, 'INVALID_TIMEZONE'],
    [{ hours: [null] }, 'INVALID_INPUT'],
    // A window without duration, then a Sunday night that runs into Monday's opening.
    [{ hours: [...Array(6).fill(overnight), { open: '15:00', close: '15:00' }] }, 'INVALID_HOURS'],
    [
      { hours: [{ open: '01:00', close: '16:00' }, null, null, null, null, null, overnight] },
      'INVALID_HOURS',
    ],
    [{ prepMinutes: -1 }, 'INVALID_INPUT'],
    [{ prepMinutes: 1441 }, 'INVALID_INPUT'],
    [{ badField: true }, 'INVALID_INPUT'],
    [{ deliveryMinimumCents: 1.5 }, 'INVALID_INPUT'],
    // One cent more than the largest basket, and than the highest fee.
    [{ pickupMinimumCents: 495_000_001 }, 'INVALID_INPUT'],
    [{ deliveryFeeCents: 100_001 }, 'INVALID_INPUT'],
  ] as const) {
    expect((await patch({ deliveryFeeCents: 0, ...invalid })).code).toBe(code)
    expect(await settingsRow()).toEqual(old)
  }
})
it('rejects invalid quantities, duplicate items, forged prices and unavailable dishes', async () => {
  for (const quantity of [0, -1, 1.2, 100, '3']) {
    expect((await api('quotes', { ...cart(), items: [{ itemId: uid(1, 1), quantity }] })).http).toBe(400)
  }
  for (const value of [
    { items: [] },
    { items: Array.from({ length: 51 }, (_, i) => ({ itemId: uid(1, 1000 + i), quantity: 1 })) },
    { totalCents: 0 },
    { items: [cart().items[0], cart().items[0]] },
  ]) {
    expect((await api('quotes', { ...cart(), ...value })).http).toBe(400)
  }
  expect((await api('quotes', { ...cart(), items: [{ itemId: uid(1, 4), quantity: 1 }] })).code).toBe(
    'ITEM_UNAVAILABLE',
  )
})
it('revalidates current eligibility and requires fresh review when terms change', async () => {
  const count = await orderCount(),
    q = await api('quotes', cart())
  await edit({ priceCents: 250 })
  expect((await submit(q.id)).code).toBe('QUOTE_CHANGED')
  await edit({ priceCents: 200, name: 'Lemonade' })
  expect((await submit(q.id)).code).toBe('QUOTE_CHANGED')
  await edit({ name: 'Mint lemonade', available: false })
  expect((await submit(q.id)).code).toBe('ITEM_UNAVAILABLE')
  await edit({ available: true })
  await patch({ deliveryMinimumCents: 2100 })
  expect((await submit(q.id)).code).toBe('MINIMUM_NOT_MET')
  await patch({ deliveryMinimumCents: 2000, deliveryFeeCents: 200 })
  expect((await submit(q.id)).code).toBe('QUOTE_CHANGED')
  await patch({ deliveryFeeCents: 350 })
  time = '2026-01-09T20:45:00Z'
  expect((await submit(q.id)).code).toBe('OUTSIDE_HOURS')
  time = base
  expect(await orderCount()).toBe(count)
})
it('concurrent retries create one immutable order and replay through pauses', async () => {
  const count = await orderCount()
  const q = await api('quotes', cart())
  // The first request waits for the quote, the second for the first request's retry key.
  const retry = () => submit(q.id, 'repeat')
  const [o, other] = await queueWrites(fixture, { restaurantId: 'linden', quoteId: q.id }, [
    retry,
    retry,
  ])
  expect(o.status).toBe('pending')
  expect(other).toEqual(o)
  expect((await submit(q.id, 'repeat', 'different')).code).toBe('IDEMPOTENCY_CONFLICT')
  expect((await submit(q.id)).code).toBe('QUOTE_ALREADY_USED')
  expect(await orderCount()).toBe(count + 1)
  expect(await history(o.id)).toHaveLength(1)
  await edit({ name: 'Changed', priceCents: 999 })
  await patch({ acceptingOrders: false, deliveryFeeCents: 777 })
  expect((await api('quotes', cart())).code).toBe('ORDERING_PAUSED')
  expect(await submit(q.id, 'repeat')).toEqual(o)
  expect(
    (await api('orders/' + o.id + '/actions', { expectedVersion: 1, action: 'accept' })).status,
  ).toBe('accepted')
  const detail = await api('orders/' + o.id)
  expect(detail.lines[1].name).toBe('Mint lemonade')
  expect(detail.totalCents).toBe(2350)
  expect(detail.events).toHaveLength(2)
  await edit({ name: 'Mint lemonade', priceCents: 200 })
  await patch({ acceptingOrders: true, deliveryFeeCents: 350 })
})
it('competing order and settings writes commit only the winner and its history', async () => {
  function winner(replies: { http: number }[], version: number) {
    expect(replies.map((reply) => reply.http).sort()).toEqual([200, 409])
    const index = replies.findIndex((reply) => reply.http === 200)
    expect(replies[index]).toMatchObject({ version })
    expect(replies.find((reply) => reply.http === 409)).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { currentVersion: version },
    })
    return index
  }

  const restaurantId = 'linden'
  const orderId = uid(1, 100)
  const path = 'orders/' + orderId + '/actions'
  const actions = [
    { action: 'cancel', status: 'cancelled' },
    { action: 'accept', status: 'accepted' },
  ]
  const results = await queueWrites(
    fixture,
    { restaurantId, orderId },
    actions.map(
      ({ action }) =>
        () =>
          api(path, { action, expectedVersion: 1 }),
    ),
  )
  const orderWinner = winner(results, 2)
  const { action, status } = actions[orderWinner]
  expect(results[orderWinner]).toMatchObject({ id: orderId, status })
  expect(await api('orders/' + orderId)).toMatchObject({ status, version: 2 })
  expect(await history(orderId)).toMatchObject([
    { version: 1, status: 'pending' },
    { version: 2, previous: 'pending', action, status, actor: 'operator' },
  ])

  // Even disjoint edits compete for the same settings version.
  const old = await settingsRow()
  const patches = [{ prepMinutes: 20 }, { autoAccept: true }]
  const writes = await queueWrites(
    fixture,
    { restaurantId },
    patches.map((edit) => () => patch(edit, old.version)),
  )
  const version = old.version + 1
  const settingsWinner = winner(writes, version)
  const edit = patches[settingsWinner]
  expect(writes[settingsWinner]).toMatchObject(edit)
  expect(await settingsRow()).toEqual({ ...old, ...edit, version })
  const recorded = await fixture.db
    .select({ version: changes.version, actor: changes.actor, patch: changes.patch })
    .from(changes)
    .where(and(eq(changes.restaurantId, restaurantId), gt(changes.version, old.version)))
  expect(recorded).toEqual([{ version, actor: 'operator', patch: edit }])
  await patch({ autoAccept: old.autoAccept, prepMinutes: old.prepMinutes })
})
it('refuses a proposal prepared from settings that changed in the meantime', async () => {
  const context = { db: fixture.db, restaurantId: 'linden', clock: () => new Date(time) }
  const { version } = await settingsRow()
  await patch({ prepMinutes: 25 }, version)
  const outdated = propose(context, { kind: 'settings', patch: { prepMinutes: 30 } }, version)
  await expect(outdated).rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
  await patch({ prepMinutes: 15 })
})
it('an event failure rolls the action back', async () => {
  const orderId = uid(1, 101),
    before = await api('orders/' + orderId)
  await fixture.db.execute(
    sql`alter table order_events add constraint injected check (action <> 'cancel') not valid`,
  )
  try {
    expect(
      (
        await api('orders/' + orderId + '/actions', {
          action: 'cancel',
          expectedVersion: before.version,
        })
      ).http,
    ).toBe(503)
    expect(await api('orders/' + orderId)).toEqual(before)
  } finally {
    await fixture.db.execute(sql`alter table order_events drop constraint injected`)
  }
})

it('rejects a stale order approval and direct status assignment without appending events', async () => {
  const id = uid(1, 102),
    path = 'orders/' + id + '/actions'
  const before = await api('orders/' + id)
  const proposal = await propose(
    { db: fixture.db, restaurantId: 'linden', clock: () => new Date(time) },
    { kind: 'order', orderId: id, action: 'cancel' },
  )
  expect((await api(path, { status: 'completed', expectedVersion: before.version })).http).toBe(400)
  expect((await api(path, { action: 'complete', expectedVersion: before.version })).code).toBe(
    'INVALID_ACTION',
  )
  expect((await api(path, { action: 'ready', expectedVersion: before.version })).status).toBe('ready')
  expect((await decision(proposal.id)).code).toBe('VERSION_CONFLICT')
  const after = await api('orders/' + id)
  expect(after.status).toBe('ready')
  expect(after.events).toHaveLength(before.version + 1)
})

it('serializes two keys on one quote and scopes retry identities per restaurant', async () => {
  const n = await orderCount()
  const q = await api('quotes', cart())
  const result = await queueWrites(fixture, { restaurantId: 'linden', quoteId: q.id }, [
    () => submit(q.id, 'same'),
    () => submit(q.id, 'other'),
  ])
  expect(result.map((r) => r.http).sort()).toEqual([200, 409])
  expect(result.find((r) => r.http === 409).code).toBe('QUOTE_ALREADY_USED')
  const second = await api('quotes', { ...cart(2), mode: 'pickup' }, 'POST', 2)
  const o = await api('orders', { quoteId: second.id }, 'POST', 2, 'same')
  expect(o.status).toBe('accepted')
  expect(o.feeCents).toBe(0)
  expect(await history(o.id, 'cais')).toHaveLength(1)
  // The key "same" now exists in both restaurants, and each replays its own outcome.
  expect(await submit(q.id, 'same')).toEqual(result[0])
  expect(await api('orders', { quoteId: second.id }, 'POST', 2, 'same')).toEqual(o)
  expect(await orderCount()).toBe(n + 2)
})
