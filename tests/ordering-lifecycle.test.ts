import { afterAll, beforeAll, expect, it } from 'vitest'
import { isolated, uid } from '../scripts/database'
import { createApp } from '../src/index'
import type { Action, State } from '../src/schema'
import type { Order, Quote, OrderDetail } from '../web/src/api'

const now = '2026-01-09T19:00:00.000Z'
const app = createApp({ clock: () => new Date(now) })
let fixture: Awaited<ReturnType<typeof isolated>>

beforeAll(async () => {
  fixture = await isolated()
}, 30000)

afterAll(async () => {
  await fixture?.close()
})

function api(restaurant: number, path: string, body?: object, retryKey?: string) {
  return app.request(
    '/api/' + path,
    {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + fixture.tokens[restaurant - 1],
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(retryKey ? { 'Idempotency-Key': retryKey } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    },
    { DATABASE_URL: fixture.url },
  )
}

async function success<T>(response: Response): Promise<T> {
  expect(response.status).toBe(200)
  return response.json()
}

type Step = readonly [Action, State]
type Scenario = {
  name: string
  mode: 'pickup' | 'delivery'
  restaurant?: 1 | 2
  initial?: 'pending' | 'accepted'
  steps: readonly Step[]
}

const accept = ['accept', 'accepted'] as const
const start = ['start', 'preparing'] as const
const ready = ['ready', 'ready'] as const
const dispatch = ['dispatch', 'dispatched'] as const
const complete = ['complete', 'completed'] as const
const cancel = ['cancel', 'cancelled'] as const

const scenarios: Scenario[] = [
  {
    name: 'completes an auto-accepted pickup',
    mode: 'pickup',
    restaurant: 2,
    initial: 'accepted',
    steps: [start, ready, complete],
  },
  {
    name: 'completes a manually accepted delivery after dispatch',
    mode: 'delivery',
    steps: [accept, start, ready, dispatch, complete],
  },
  {
    name: 'records a delivery failure after dispatch',
    mode: 'delivery',
    steps: [accept, start, ready, dispatch, ['fail', 'failed']],
  },
  { name: 'rejects a pending order', mode: 'delivery', steps: [['reject', 'rejected']] },
  { name: 'cancels a pending order', mode: 'delivery', steps: [cancel] },
  { name: 'cancels an accepted order', mode: 'delivery', steps: [accept, cancel] },
  { name: 'cancels an order in preparation', mode: 'delivery', steps: [accept, start, cancel] },
  { name: 'cancels a ready delivery', mode: 'delivery', steps: [accept, start, ready, cancel] },
  { name: 'cancels a ready pickup', mode: 'pickup', steps: [accept, start, ready, cancel] },
]

it.each(scenarios)(
  '$name and records its complete history',
  async ({ mode, restaurant = 1, initial = 'pending', steps }) => {
    const quote = await success<Quote>(
      await api(restaurant, 'quotes', {
        mode,
        customerId: uid(restaurant, 10),
        items: [{ itemId: uid(restaurant, 1), quantity: 2 }],
      }),
    )
    const order = await success<Order>(
      await api(restaurant, 'orders', { quoteId: quote.id }, crypto.randomUUID()),
    )
    expect(order).toMatchObject({ mode, status: initial, version: 1 })

    const path = 'orders/' + order.id
    let status: State = initial
    let version = 1
    const history: Omit<OrderDetail['events'][number], 'occurredAt'>[] = [
      { orderId: order.id, action: 'create', previous: null, status, actor: 'checkout', version },
    ]

    for (const [action, nextStatus] of steps) {
      const result = await success<Order>(
        await api(restaurant, path + '/actions', { action, expectedVersion: version }),
      )
      version++
      expect(result).toMatchObject({ id: order.id, status: nextStatus, version })
      history.push({
        orderId: order.id,
        action,
        previous: status,
        status: nextStatus,
        actor: 'operator',
        version,
      })
      status = nextStatus
    }

    const terminal = await success<OrderDetail>(await api(restaurant, path))
    expect(terminal).toMatchObject({ id: order.id, status, version, allowedActions: [] })
    expect(terminal.events).toHaveLength(history.length)
    terminal.events.forEach((event, index) => {
      expect(event).toMatchObject(history[index])
      expect(new Date(event.occurredAt).toISOString()).toBe(now)
    })

    const retry = await api(restaurant, path + '/actions', {
      action: 'complete',
      expectedVersion: version,
    })
    expect(retry.status).toBe(409)
    expect(await retry.json()).toMatchObject({ code: 'INVALID_ACTION', details: { allowedActions: [] } })
    expect(await success<OrderDetail>(await api(restaurant, path))).toEqual(terminal)
  },
)
