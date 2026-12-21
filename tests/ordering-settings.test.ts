import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { isolated, uid } from '../scripts/database'
import { createApp } from '../src/index'
import { orderView, quoteView, settingsView } from '../src/policy'
import { events, orders, type Patch } from '../src/schema'

let fixture: Awaited<ReturnType<typeof isolated>> | undefined
let now: string
const app = createApp({ clock: () => new Date(now) })

beforeEach(async () => {
  now = '2026-01-09T19:00:00Z'
  fixture = await isolated()
}, 30000)

afterEach(async () => {
  await fixture?.close()
  fixture = undefined
})

function request(path: string, method: string, body?: object, key?: string) {
  if (!fixture) throw new Error('Ordering database is unavailable')
  return app.request(
    '/api' + path,
    {
      method,
      headers: {
        Authorization: 'Bearer ' + fixture.tokens[0],
        'Content-Type': 'application/json',
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    },
    { DATABASE_URL: fixture.url },
  )
}

async function updateSettings(patch: Patch) {
  const current = await request('/settings', 'GET')
  expect(current.status).toBe(200)
  const { version } = settingsView.parse(await current.json())
  const response = await request('/settings', 'PATCH', { patch, expectedVersion: version })
  expect(response.status).toBe(200)
}

const bowl = { itemId: uid(1, 1), quantity: 1 }
const lemonade = { itemId: uid(1, 2), quantity: 1 }
const basket = [{ ...bowl, quantity: 2 }, lemonade]

function quote(mode: 'pickup' | 'delivery', items = basket) {
  return request('/quotes', 'POST', { mode, customerId: uid(1, 10), items })
}

async function submitSuccessfulQuote(mode: 'pickup' | 'delivery', key: string) {
  const quoted = await quote(mode)
  expect(quoted.status).toBe(200)
  const { id } = quoteView.parse(await quoted.json())
  const submitted = await request('/orders', 'POST', { quoteId: id }, key)
  expect(submitted.status).toBe(200)
  return orderView.parse(await submitted.json())
}

async function expectBlocked(response: Response, code: string) {
  expect(response.status).toBe(422)
  expect(await response.json()).toHaveProperty('code', code)
}

it('Accepting orders blocks both new quotes and unused quotes while leaving existing orders manageable', async () => {
  const order = await submitSuccessfulQuote('delivery', 'before-pause')
  const unused = await quote('delivery')
  expect(unused.status).toBe(200)
  const { id: quoteId } = quoteView.parse(await unused.json())

  await updateSettings({ acceptingOrders: false })

  await expectBlocked(await quote('delivery'), 'ORDERING_PAUSED')
  await expectBlocked(await quote('pickup'), 'ORDERING_PAUSED')
  await expectBlocked(
    await request('/orders', 'POST', { quoteId }, 'first-submit-after-pause'),
    'ORDERING_PAUSED',
  )
  const accepted = await request('/orders/' + order.id + '/actions', 'POST', {
    action: 'accept',
    expectedVersion: order.version,
  })
  expect(accepted.status).toBe(200)
  expect(await accepted.json()).toHaveProperty('status', 'accepted')
  expect(await fixture!.db.select().from(orders).where(eq(orders.quoteId, quoteId))).toEqual([])
})

it('A retry key replays its stored rejection, and a new key is judged by the current settings', async () => {
  const quoted = await quote('pickup')
  const { id: quoteId } = quoteView.parse(await quoted.json())
  await updateSettings({ acceptingOrders: false })
  const rejected = await request('/orders', 'POST', { quoteId }, 'while-paused')
  const rejection = await rejected.json()
  expect(rejected.status).toBe(422)

  await updateSettings({ acceptingOrders: true })
  const replayed = await request('/orders', 'POST', { quoteId }, 'while-paused')
  expect([replayed.status, await replayed.json()]).toEqual([422, rejection])
  expect((await request('/orders', 'POST', { quoteId }, 'after-resuming')).status).toBe(200)
})

it('An order takes its times from its submission, not from the quote', async () => {
  await updateSettings({ autoRejectAfterMinutes: 5 })
  const quoted = await quote('pickup')
  const { id: quoteId } = quoteView.parse(await quoted.json())
  now = '2026-01-09T19:10:00Z'
  const submitted = await request('/orders', 'POST', { quoteId }, 'ten-minutes-later')
  expect(submitted.status).toBe(200)
  const order = orderView.parse(await submitted.json())
  expect(order).toMatchObject({
    createdAt: '2026-01-09T19:10:00.000Z',
    fulfillmentAt: '2026-01-09T19:25:00.000Z',
    autoRejectAt: '2026-01-09T19:15:00.000Z',
  })
  const [created] = await fixture!.db.select().from(events).where(eq(events.orderId, order.id))
  expect(created.occurredAt).toBe(order.createdAt)
})

it('Pickup enabled controls only pickup', async () => {
  await updateSettings({ pickupEnabled: false })
  await expectBlocked(await quote('pickup'), 'MODE_DISABLED')
  expect((await quote('delivery')).status).toBe(200)

  await updateSettings({ pickupEnabled: true })
  expect((await quote('pickup')).status).toBe(200)
})

it('Delivery enabled controls only delivery', async () => {
  await updateSettings({ deliveryEnabled: false })
  await expectBlocked(await quote('delivery'), 'MODE_DISABLED')
  expect((await quote('pickup')).status).toBe(200)

  await updateSettings({ deliveryEnabled: true })
  expect((await quote('delivery')).status).toBe(200)
})

it('Restaurant timezone determines whether an identical fulfillment instant is within opening hours', async () => {
  now = '2026-01-09T09:45:00Z'
  const berlin = await quote('pickup')
  expect(berlin.status).toBe(200)
  const quoted = quoteView.parse(await berlin.json())
  expect(quoted.timezone).toBe('Europe/Berlin')
  expect(Date.parse(quoted.fulfillmentAt)).toBe(Date.parse('2026-01-09T10:00:00Z'))

  await updateSettings({ timezone: 'Europe/Lisbon' })
  await expectBlocked(await quote('pickup'), 'OUTSIDE_HOURS')
})

it('Weekly opening hours allow overnight fulfillment on a closed day until the previous window ends', async () => {
  await updateSettings({
    hours: [null, null, null, null, null, null, { open: '18:00', close: '02:00' }],
  })

  now = '2026-01-04T16:44:00Z'
  await expectBlocked(await quote('pickup'), 'OUTSIDE_HOURS')
  now = '2026-01-04T16:45:00Z'
  expect((await quote('pickup')).status).toBe(200)
  now = '2026-01-04T23:50:00Z'
  expect((await quote('pickup')).status).toBe(200)
  now = '2026-01-05T00:45:00Z'
  await expectBlocked(await quote('pickup'), 'OUTSIDE_HOURS')
})

it('Weekly opening hours follow the local clock across a daylight-saving change', async () => {
  // Berlin skips 02:00 to 03:00 on 29 March 2026: 01:59 local time is followed by 03:00.
  await updateSettings({
    hours: [null, null, null, null, null, null, { open: '03:00', close: '04:00' }],
    prepMinutes: 20,
  })
  now = '2026-03-29T00:39:00Z'
  await expectBlocked(await quote('pickup'), 'OUTSIDE_HOURS')
  now = '2026-03-29T00:40:00Z'
  const opening = await quote('pickup')
  expect(opening.status).toBe(200)
  const { fulfillmentAt } = quoteView.parse(await opening.json())
  expect(Date.parse(fulfillmentAt)).toBe(Date.parse('2026-03-29T01:00:00Z'))
})

it('Preparation time sets ASAP fulfillment and can push fulfillment past closing', async () => {
  now = '2026-01-09T20:30:00Z'
  await updateSettings({ prepMinutes: 25 })
  const withinHours = await quote('pickup')
  expect(withinHours.status).toBe(200)
  const quoted = quoteView.parse(await withinHours.json())
  expect(Date.parse(quoted.fulfillmentAt)).toBe(Date.parse('2026-01-09T20:55:00Z'))

  await updateSettings({ prepMinutes: 31 })
  await expectBlocked(await quote('pickup'), 'OUTSIDE_HOURS')
})

it('Pickup minimum subtotal rejects smaller pickup baskets and accepts the exact minimum', async () => {
  await updateSettings({ pickupMinimumCents: 900 })
  await expectBlocked(await quote('pickup', [lemonade]), 'MINIMUM_NOT_MET')
  const atMinimum = await quote('pickup', [bowl])
  expect(atMinimum.status).toBe(200)
  expect(await atMinimum.json()).toHaveProperty('subtotalCents', 900)
})

it('Delivery minimum subtotal excludes the fee and accepts the exact minimum', async () => {
  await updateSettings({ deliveryMinimumCents: 2000 })
  await expectBlocked(await quote('delivery', [{ ...bowl, quantity: 2 }]), 'MINIMUM_NOT_MET')
  const atMinimum = await quote('delivery')
  expect(atMinimum.status).toBe(200)
  expect(await atMinimum.json()).toMatchObject({ subtotalCents: 2000, feeCents: 200, totalCents: 2200 })
})

it('Delivery fee is charged on delivery orders only', async () => {
  await updateSettings({ deliveryFeeCents: 350 })
  const pickup = await submitSuccessfulQuote('pickup', 'pickup-fee')
  const delivery = await submitSuccessfulQuote('delivery', 'delivery-fee')

  expect(pickup).toMatchObject({ subtotalCents: 2000, feeCents: 0, totalCents: 2000 })
  expect(delivery).toMatchObject({ subtotalCents: 2000, feeCents: 350, totalCents: 2350 })
})

it('Auto-accept changes the initial status of new orders from pending to accepted', async () => {
  await updateSettings({ autoAccept: false })
  const manual = await submitSuccessfulQuote('pickup', 'before-auto-accept')
  expect(manual.status).toBe('pending')

  await updateSettings({ autoAccept: true })
  const automatic = await submitSuccessfulQuote('pickup', 'after-auto-accept')
  expect(automatic.status).toBe('accepted')

  const existing = await request('/orders/' + manual.id, 'GET')
  expect(existing.status).toBe(200)
  expect(await existing.json()).toHaveProperty('status', 'pending')
})
