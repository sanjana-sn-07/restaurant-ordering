import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { isolated, open, queueWrites, send, uid } from './support'
import { createApp } from '../src/index'
import { changes, events, orders, proposals, settings, type Command } from '../src/schema'
import { propose } from '../src/service'

const restaurantId = 'linden'
const orderId = uid(1, 100)
let fixture: Awaited<ReturnType<typeof isolated>>

beforeAll(async () => {
  fixture = await isolated()
}, 30000)

afterAll(async () => {
  await fixture?.close()
})

async function targetState() {
  return {
    settings: await fixture.db.select().from(settings).where(eq(settings.restaurantId, restaurantId)),
    changes: await fixture.db.select().from(changes).where(eq(changes.restaurantId, restaurantId)),
    order: await fixture.db
      .select()
      .from(orders)
      .where(and(eq(orders.restaurantId, restaurantId), eq(orders.id, orderId))),
    events: await fixture.db
      .select()
      .from(events)
      .where(and(eq(events.restaurantId, restaurantId), eq(events.orderId, orderId)))
      .orderBy(events.version),
  }
}

const scenarios = [
  { kind: 'settings', patch: { deliveryFeeCents: 375 } },
  { kind: 'order', orderId, action: 'cancel' },
] satisfies Command[]

it.each(scenarios)(
  'rejects an expired $kind confirmation after its target lock becomes available',
  async (command) => {
    let now = Date.parse(open)
    const clock = () => new Date(now)
    const app = createApp({ clock })
    const proposal = await propose({ db: fixture.db, restaurantId, clock }, command)
    const before = await targetState()
    const confirm = () =>
      send(app, fixture, 'proposals/' + proposal.id + '/decision', { body: { decision: 'confirm' } })

    const [reply] = await queueWrites(fixture, { restaurantId, ...command }, [confirm], () => {
      now = Date.parse(proposal.expiresAt)
    })
    expect(reply.status).toBe(409)
    expect(reply.body).toMatchObject({ code: 'EXPIRED', details: { state: 'expired' } })
    const [stored] = await fixture.db
      .select()
      .from(proposals)
      .where(and(eq(proposals.restaurantId, restaurantId), eq(proposals.id, proposal.id)))
    expect(stored).toMatchObject({ state: 'expired', resultVersion: null })
    expect(await targetState()).toEqual(before)

    const retry = await confirm()
    expect(retry.status).toBe(409)
    expect(retry.body).toMatchObject({ code: 'EXPIRED' })
    expect(await targetState()).toEqual(before)
  },
)
