import { afterAll, beforeAll, expect, it } from 'vitest'
import { isolated, uid } from '../scripts/database'
import { createApp } from '../src/index'
import { propose } from '../src/service'
import type { OrderDetail } from '../web/src/api'

let fixture: Awaited<ReturnType<typeof isolated>>

beforeAll(async () => {
  fixture = await isolated()
}, 30_000)

afterAll(async () => {
  await fixture?.close()
})

function request(app: ReturnType<typeof createApp>, path: string, body?: object, demoNow?: string) {
  return app.request(
    '/api/' + path,
    {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + fixture.tokens[0],
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    },
    { DATABASE_URL: fixture.url, DEMO_NOW: demoNow },
  )
}

async function history(app: ReturnType<typeof createApp>, orderId: string) {
  const response = await request(app, 'orders/' + orderId)
  expect(response.status).toBe(200)
  const order: OrderDetail = await response.json()
  return order.events.map(({ action, version, occurredAt }) => ({
    action,
    version,
    occurredAt: new Date(occurredAt).toISOString(),
  }))
}

it('records an action at or after the seeded creation time when the demo clock is earlier', async () => {
  const app = createApp()
  const orderId = uid(1, 100)
  const [created] = await history(app, orderId)
  const demoNow = '2026-01-09T19:00:00.000Z'
  expect(demoNow < created.occurredAt).toBe(true)

  const acceptance = await request(
    app,
    'orders/' + orderId + '/actions',
    { action: 'accept', expectedVersion: 1 },
    demoNow,
  )
  expect(acceptance.status).toBe(200)
  expect(await history(app, orderId)).toEqual([
    created,
    { action: 'accept', version: 2, occurredAt: created.occurredAt },
  ])
})

it('keeps an approved action at or after the most recent event even when the clock moves back', async () => {
  const orderId = uid(1, 101)
  let now = '2026-01-09T20:10:00.000Z'
  const clock = () => new Date(now)
  const app = createApp({ clock })
  const initial = await history(app, orderId)

  const start = await request(app, 'orders/' + orderId + '/actions', {
    action: 'start',
    expectedVersion: 2,
  })
  expect(start.status).toBe(200)
  const startedAt = now
  now = '2026-01-09T20:00:00.000Z'

  const proposal = await propose(
    { db: fixture.db, restaurantId: 'linden', clock },
    { kind: 'order', orderId, action: 'ready' },
  )
  const confirmation = await request(app, 'proposals/' + proposal.id + '/decision', {
    decision: 'confirm',
  })
  expect(confirmation.status).toBe(200)
  expect(await confirmation.json()).toMatchObject({ state: 'confirmed', resultVersion: 4 })

  now = '2026-01-09T20:20:00.000Z'
  const completion = await request(app, 'orders/' + orderId + '/actions', {
    action: 'complete',
    expectedVersion: 4,
  })
  expect(completion.status).toBe(200)
  expect(await history(app, orderId)).toEqual([
    ...initial,
    { action: 'start', version: 3, occurredAt: startedAt },
    { action: 'ready', version: 4, occurredAt: startedAt },
    { action: 'complete', version: 5, occurredAt: now },
  ])
})
