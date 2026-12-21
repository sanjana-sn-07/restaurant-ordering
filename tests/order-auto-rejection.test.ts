import { afterEach, beforeEach, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import { isolated, uid } from '../scripts/database'
import { createApp } from '../src/index'
import { detailView, orderView, quoteView, settingsView } from '../src/policy'
import { orders, type Patch } from '../src/schema'
import { processDueRejections } from '../src/service'

const start = Date.parse('2026-01-09T20:00:00Z')
const minute = 60_000
let fixture: Awaited<ReturnType<typeof isolated>>
let now: number
const clock = () => new Date(now)
const app = createApp({ clock })

beforeEach(async () => {
  now = start
  fixture = await isolated()
}, 30_000)

afterEach(async () => {
  await fixture?.close()
})

function request(path: string, method = 'GET', body?: object, key?: string, venue = 1) {
  return app.request(
    '/api/' + path,
    {
      method,
      headers: {
        Authorization: 'Bearer ' + fixture.tokens[venue - 1],
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    },
    { DATABASE_URL: fixture.url },
  )
}

async function configure(patch: Patch, venue = 1) {
  const settings = await request('settings', 'GET', undefined, undefined, venue)
  expect(settings.status).toBe(200)
  const { version } = settingsView.parse(await settings.json())
  const saved = await request('settings', 'PATCH', { patch, expectedVersion: version }, undefined, venue)
  expect(saved.status).toBe(200)
  expect(settingsView.parse(await saved.json())).toMatchObject(patch)
}

async function placeOrder(key: string = crypto.randomUUID(), venue = 1) {
  const quoted = await request(
    'quotes',
    'POST',
    {
      mode: 'pickup',
      customerId: uid(venue, 10),
      items: [{ itemId: uid(venue, 1), quantity: 1 }],
    },
    undefined,
    venue,
  )
  expect(quoted.status).toBe(200)
  const quote = quoteView.parse(await quoted.json())
  const received = await request('orders', 'POST', { quoteId: quote.id }, key, venue)
  expect(received.status).toBe(200)
  return orderView.parse(await received.json())
}

async function details(orderId: string, venue = 1) {
  const response = await request('orders/' + orderId, 'GET', undefined, undefined, venue)
  expect(response.status).toBe(200)
  return detailView.parse(await response.json())
}

function accept(orderId: string) {
  return request('orders/' + orderId + '/actions', 'POST', { action: 'accept', expectedVersion: 1 })
}

async function runWithNewConnection() {
  const client = new pg.Client({ connectionString: fixture.url })
  await client.connect()
  try {
    return await processDueRejections(drizzle(client), clock)
  } finally {
    await client.end()
  }
}

it('rejects a pending order at its exact deadline and records one versioned event after reconnecting', async () => {
  await configure({ autoRejectAfterMinutes: 5 })
  const placed = await placeOrder()
  const due = start + 5 * minute
  expect(placed).toMatchObject({ status: 'pending', version: 1, autoRejectAt: expect.any(String) })

  const [stored] = await fixture.db
    .select({ autoRejectAt: orders.autoRejectAt })
    .from(orders)
    .where(and(eq(orders.restaurantId, 'linden'), eq(orders.id, placed.id)))
  expect(Date.parse(stored.autoRejectAt!)).toBe(due)

  now = due - 1
  expect(await runWithNewConnection()).toBe(0)
  expect(await details(placed.id)).toMatchObject({ status: 'pending', version: 1 })

  now = due
  expect(await runWithNewConnection()).toBe(1)
  const rejected = await details(placed.id)
  expect(rejected).toMatchObject({ status: 'rejected', version: 2, allowedActions: [] })
  expect(rejected.events).toMatchObject([
    { action: 'create', status: 'pending', version: 1 },
    { action: 'reject', actor: 'auto-reject', previous: 'pending', status: 'rejected', version: 2 },
  ])
  expect(Date.parse(rejected.events[1].occurredAt)).toBe(due)

  expect(await runWithNewConnection()).toBe(0)
  expect(await details(placed.id)).toEqual(rejected)
})

it('leaves existing pending orders and orders created with rejection disabled unchanged', async () => {
  const settings = await request('settings')
  expect(settings.status).toBe(200)
  expect(settingsView.parse(await settings.json()).autoRejectAfterMinutes).toBe(0)
  const off = await placeOrder()
  const original = await details(uid(1, 100))
  expect(off).toMatchObject({ autoRejectAt: null, status: 'pending' })
  expect(original).toMatchObject({ autoRejectAt: null, status: 'pending' })

  await configure({ autoRejectAfterMinutes: 5 })
  now += 60 * minute
  expect(await processDueRejections(fixture.db, clock)).toBe(0)
  expect(await details(original.id)).toEqual(original)
  expect(await details(off.id)).toMatchObject({ status: 'pending', version: 1, autoRejectAt: null })
})

it('rejects invalid deadline settings and preserves the configured value and version', async () => {
  await configure({ autoRejectAfterMinutes: 5 })
  const initial = await request('settings')
  const before = settingsView.parse(await initial.json())

  for (const value of [-1, 1.5, 1441, '5']) {
    const edit = await request('settings', 'PATCH', {
      patch: { autoRejectAfterMinutes: value },
      expectedVersion: before.version,
    })
    expect(edit.status).toBe(400)
    expect(await edit.json()).toMatchObject({ code: 'INVALID_INPUT' })
  }
  const current = await request('settings')
  expect(settingsView.parse(await current.json())).toEqual(before)
})

it('requires manual acceptance for a deadline and leaves accepted orders unchanged', async () => {
  await configure({ autoRejectAfterMinutes: 5 })
  const manual = await placeOrder()
  const accepted = await accept(manual.id)
  expect(accepted.status).toBe(200)
  const before = await details(manual.id)

  await configure({ autoAccept: true })
  const automatic = await placeOrder()
  expect(automatic).toMatchObject({ autoRejectAt: null, status: 'accepted', version: 1 })
  const autoBefore = await details(automatic.id)

  now += 5 * minute
  expect(await processDueRejections(fixture.db, clock)).toBe(0)
  expect(await details(manual.id)).toEqual(before)
  expect(await details(automatic.id)).toEqual(autoBefore)
})

it('applies configuration changes only to new pending orders in the selected restaurant', async () => {
  await configure({ autoRejectAfterMinutes: 5 })
  const earlier = await placeOrder()
  await configure({ autoRejectAfterMinutes: 10 })
  const later = await placeOrder()
  await configure({ autoRejectAfterMinutes: 0 })
  const disabled = await placeOrder()
  await configure({ autoAccept: false }, 2)
  const otherRestaurant = await placeOrder(crypto.randomUUID(), 2)
  expect(otherRestaurant).toMatchObject({ status: 'pending', autoRejectAt: null })

  now = start + 5 * minute
  expect(await processDueRejections(fixture.db, clock)).toBe(1)
  expect((await details(earlier.id)).status).toBe('rejected')
  expect((await details(later.id)).status).toBe('pending')

  now = start + 10 * minute
  expect(await processDueRejections(fixture.db, clock)).toBe(1)
  expect((await details(later.id)).status).toBe('rejected')
  expect(await details(disabled.id)).toMatchObject({ status: 'pending', autoRejectAt: null })
  expect(await details(otherRestaurant.id, 2)).toMatchObject({ status: 'pending', autoRejectAt: null })
})

it('allows concurrent workers to reject an overdue order only once', async () => {
  await configure({ autoRejectAfterMinutes: 1 })
  const placed = await placeOrder()
  now += minute

  const counts = await Promise.all([runWithNewConnection(), runWithNewConnection()])
  expect(counts.sort()).toEqual([0, 1])
  const order = await details(placed.id)
  expect(order).toMatchObject({ status: 'rejected', version: 2 })
  expect(order.events.map(({ action }) => action)).toEqual(['create', 'reject'])
})

it('serializes a due rejection racing a manual acceptance without duplicating history', async () => {
  await configure({ autoRejectAfterMinutes: 1 })
  const placed = await placeOrder()
  now += minute

  const [count, acceptance] = await Promise.all([runWithNewConnection(), accept(placed.id)])
  const order = await details(placed.id)
  expect(order.version).toBe(2)
  if (order.status === 'accepted') {
    expect([count, acceptance.status]).toEqual([0, 200])
    expect(order.events).toMatchObject([
      { action: 'create' },
      { action: 'accept', actor: 'operator', version: 2 },
    ])
  } else {
    expect(order.status).toBe('rejected')
    expect([count, acceptance.status]).toEqual([1, 409])
    expect(await acceptance.json()).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(order.events).toMatchObject([
      { action: 'create' },
      { action: 'reject', actor: 'auto-reject', version: 2 },
    ])
  }
})

it('rolls back rejection if writing its history event fails and allows a retry', async () => {
  await configure({ autoRejectAfterMinutes: 1 })
  const placed = await placeOrder()
  const before = await details(placed.id)
  now += minute
  await fixture.pool.query(
    "alter table order_events add constraint test_auto_event check (actor <> 'auto-reject')",
  )
  try {
    await expect(processDueRejections(fixture.db, clock)).rejects.toThrow()
    expect(await details(placed.id)).toEqual(before)
  } finally {
    await fixture.pool.query('alter table order_events drop constraint test_auto_event')
  }
  expect(await processDueRejections(fixture.db, clock)).toBe(1)
  expect(await details(placed.id)).toMatchObject({ status: 'rejected', version: 2 })
})

const execute = promisify(execFile)
async function rejectDueCommand(demoNow: string) {
  const dir = mkdtempSync(join(tmpdir(), 'reject-due-'))
  try {
    writeFileSync(join(dir, '.dev.vars'), `DATABASE_URL=${fixture.url}\nDEMO_NOW=${demoNow}\n`)
    const cli = [resolve('node_modules/tsx/dist/cli.mjs'), resolve('scripts/reject-due.ts')]
    // An inherited URL or clock would override this test's temporary .dev.vars.
    const env = { ...process.env }
    delete env.DATABASE_URL
    delete env.DEMO_NOW
    return await execute(process.execPath, cli, { cwd: dir, env })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

it('runs the reject-due command on the same DEMO_NOW clock as the Worker', async () => {
  await configure({ autoRejectAfterMinutes: 30 })
  const placed = await placeOrder()

  const early = await rejectDueCommand('2026-01-09T20:00:00Z')
  expect(early.stdout.trim()).toBe('Rejected 0 overdue orders as of 2026-01-09T20:00:00.000Z.')
  expect(await details(placed.id)).toMatchObject({ status: 'pending', version: 1 })

  const due = await rejectDueCommand('2026-01-09T20:30:00Z')
  expect(due.stdout.trim()).toBe('Rejected 1 overdue order as of 2026-01-09T20:30:00.000Z.')
  const rejected = await details(placed.id)
  expect(rejected).toMatchObject({ status: 'rejected', version: 2 })
  expect(rejected.events[1].occurredAt).toBe('2026-01-09T20:30:00.000Z')

  await expect(rejectDueCommand('soon')).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining('Set DEMO_NOW to an ISO 8601 instant'),
  })
}, 30_000)
