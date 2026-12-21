import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { isolated, queueWrites, uid } from './support'
import { createApp } from '../src/index'
import { changes, events, proposals } from '../src/schema'
import { getSettings, manual, propose } from '../src/service'

let fixture: Awaited<ReturnType<typeof isolated>>
const clock = () => new Date('2026-01-09T20:00:00Z')
const app = createApp({ clock })
const context = () => ({ db: fixture.db, restaurantId: 'linden', clock })

beforeAll(async () => {
  fixture = await isolated()
}, 30_000)

afterAll(async () => fixture?.close())

function read(id: string, authorization = fixture.tokens[0]) {
  return app.request(
    '/api/proposals/' + id,
    { headers: authorization ? { Authorization: 'Bearer ' + authorization } : {} },
    { DATABASE_URL: fixture.url },
  )
}

function decide(id: string, decision: 'confirm' | 'decline' = 'confirm') {
  return app.request(
    '/api/proposals/' + id + '/decision',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + fixture.tokens[0], 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    },
    { DATABASE_URL: fixture.url },
  )
}
// The settings changes that carry this proposal's name.
const applied = (id: string) =>
  fixture.db
    .select()
    .from(changes)
    .where(eq(changes.actor, 'assistant:' + id))

it('scopes receipt lookups, returns no command data and never treats a read as approval', async () => {
  const { id } = await propose(context(), { kind: 'settings', patch: { prepMinutes: 23 } })
  expect((await read(id, '')).status).toBe(401)
  expect((await read(id, 'invalid')).status).toBe(401)
  expect((await read(id, fixture.tokens[1])).status).toBe(404)
  const response = await read(id)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(await response.json()).toEqual({ id, state: 'pending', resultVersion: null })
  await decide(id, 'decline')
  expect(await (await read(id)).json()).toEqual({ id, state: 'declined', resultVersion: null })
  expect(await applied(id)).toEqual([])
})

it('recovers the exact committed version despite a subsequent unrelated write', async () => {
  const { id, expectedVersion } = await propose(context(), {
    kind: 'settings',
    patch: { deliveryFeeCents: 355 },
  })
  // Discard the first response. The latest settings version alone cannot identify our write.
  await decide(id)
  await manual(context(), { kind: 'settings', patch: { prepMinutes: 24 } }, expectedVersion + 1)
  const receipt = { id, state: 'confirmed', resultVersion: expectedVersion + 1 }
  expect(await (await read(id)).json()).toEqual(receipt)
  expect(await (await decide(id)).json()).toMatchObject(receipt)
  expect(await applied(id)).toHaveLength(1)
})

it('commits a confirmed change together with its receipt, or neither', async () => {
  const before = await getSettings(context())
  const { id } = await propose(context(), { kind: 'settings', patch: { prepMinutes: 31 } })
  // The change itself succeeds, and then the receipt cannot be written.
  await fixture.db.execute(
    sql`alter table proposals add constraint injected check (state <> 'confirmed') not valid`,
  )
  try {
    expect((await decide(id)).status).toBe(503)
  } finally {
    await fixture.db.execute(sql`alter table proposals drop constraint injected`)
  }
  expect(await (await read(id)).json()).toEqual({ id, state: 'pending', resultVersion: null })
  expect(await getSettings(context())).toEqual(before)
  expect(await applied(id)).toEqual([])

  const after = { version: before.version + 1, prepMinutes: 31 }
  expect(await (await decide(id)).json()).toMatchObject({
    state: 'confirmed',
    resultVersion: after.version,
  })
  expect(await getSettings(context())).toMatchObject(after)
  expect(await applied(id)).toHaveLength(1)
})

it('concurrent retries of one order approval never add a second cancellation', async () => {
  const orderId = uid(1, 100)
  const { id, expectedVersion } = await propose(context(), { kind: 'order', orderId, action: 'cancel' })
  const confirm = async () => decide(id)
  const replies = await queueWrites(fixture, { restaurantId: 'linden', proposalId: id }, [
    confirm,
    confirm,
  ])
  const receipt = { id, state: 'confirmed', resultVersion: expectedVersion + 1 }
  for (const reply of replies) {
    expect(reply.status).toBe(200)
    expect(await reply.json()).toMatchObject(receipt)
  }
  expect(await (await read(id)).json()).toEqual(receipt)
  expect((await read(id, fixture.tokens[1])).status).toBe(404)
  const rows = await fixture.db
    .select()
    .from(events)
    .where(eq(events.actor, 'assistant:' + id))
  expect(rows).toMatchObject([
    { orderId, action: 'cancel', status: 'cancelled', version: expectedVersion + 1 },
  ])
})

it('reports a proposal past its deadline as expired, before and after a late decision', async () => {
  const { id } = await propose(context(), { kind: 'settings', patch: { prepMinutes: 29 } })
  await fixture.db
    .update(proposals)
    .set({ expiresAt: clock().toISOString() })
    .where(eq(proposals.id, id))
  const expired = { id, state: 'expired', resultVersion: null }
  // Nobody has decided yet, and the receipt already says that this can no longer be confirmed.
  expect(await (await read(id)).json()).toEqual(expired)
  for (const decision of ['decline', 'confirm'] as const) {
    const late = await decide(id, decision)
    expect([late.status, await late.json()]).toMatchObject([409, { code: 'EXPIRED' }])
  }
  expect(await (await read(id)).json()).toEqual(expired)
  expect(await applied(id)).toEqual([])
})
