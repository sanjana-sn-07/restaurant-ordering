import { asc } from 'drizzle-orm'
import { expect, vi } from 'vitest'
import { isolated } from '../scripts/database'
import type { createApp } from '../src/index'
import type { Call, Message, Model } from '../src/model'
import { changes, events, items, orders, proposals, settings } from '../src/schema'

export { isolated, uid } from '../scripts/database'
export type Fixture = Awaited<ReturnType<typeof isolated>>
// Friday 20:00 in Berlin and 19:00 in Lisbon: both seeded restaurants are open.
export const open = '2026-01-09T19:00:00Z'

// Sends one API request as a restaurant: 1 is Linden, 2 is Cais.
export async function send(
  app: ReturnType<typeof createApp>,
  fixture: Fixture,
  path: string,
  options: { venue?: number; method?: string; body?: unknown; key?: string; env?: object } = {},
) {
  const { venue = 1, body, method = body === undefined ? 'GET' : 'POST', key, env } = options
  const response = await app.request(
    '/api/' + path,
    {
      method,
      headers: {
        Authorization: 'Bearer ' + fixture.tokens[venue - 1],
        'Content-Type': 'application/json',
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    { DATABASE_URL: fixture.url, ...env },
  )
  return { status: response.status, body: (await response.json()) as any }
}

// A second writer can be blocked by the first, so follow the whole wait chain.
async function blockedWriters(fixture: Fixture, holderPid: number) {
  const result = await fixture.pool.query<{ waiting: number }>(
    `with recursive blocked(pid) as (
       select $1::int
       union
       select a.pid from pg_stat_activity a
       join blocked b on b.pid = any(pg_blocking_pids(a.pid))
       where a.datname = current_database()
     )
     select count(*)::int as waiting from blocked where pid <> $1`,
    [holderPid],
  )
  return result.rows[0].waiting
}

type WriteTarget = { restaurantId: string } & (
  { orderId?: string } | { proposalId: string } | { quoteId: string }
)

function targetRow(target: WriteTarget) {
  if ('quoteId' in target) return { table: 'quotes', id: target.quoteId }
  if ('proposalId' in target) return { table: 'proposals', id: target.proposalId }
  if (target.orderId) return { table: 'orders', id: target.orderId }
}

// Hold the target until PostgreSQL sees every request waiting, even on a fast machine.
export async function queueWrites<T>(
  fixture: Fixture,
  target: WriteTarget,
  writes: (() => Promise<T>)[],
  whileBlocked?: () => void,
) {
  const row = targetRow(target)
  const holder = await fixture.pool.connect()
  let pending: Promise<T>[] = []
  let drained: Promise<unknown> | undefined
  try {
    await holder.query('begin')
    // NO KEY UPDATE blocks the application's FOR UPDATE but lets the order's foreign key
    // check read the quote. Otherwise that later check could mask a missing quote lock.
    const lock = row
      ? await holder.query(
          `select pg_backend_pid() as pid from ${row.table}
           where "restaurantId" = $1 and id = $2 for no key update`,
          [target.restaurantId, row.id],
        )
      : await holder.query(
          'select pg_backend_pid() as pid from settings where "restaurantId" = $1 for update',
          [target.restaurantId],
        )
    expect(lock.rowCount).toBe(1)
    let finished = false
    pending = writes.map(async (write) => {
      try {
        return await write()
      } finally {
        finished = true
      }
    })
    drained = Promise.allSettled(pending)

    await vi.waitUntil(
      async () => {
        if (finished) throw new Error('A write finished before the target row was released.')
        return (await blockedWriters(fixture, lock.rows[0].pid)) === writes.length
      },
      { timeout: 3000 },
    )
    whileBlocked?.()
  } finally {
    try {
      await holder.query('rollback')
    } finally {
      holder.release()
      await drained
    }
  }
  return Promise.all(pending)
}

// Everything that only a manual operation or a confirmed proposal may change.
export async function snapshot({ db }: Fixture) {
  return {
    settings: await db.select().from(settings).orderBy(asc(settings.restaurantId)),
    items: await db.select().from(items).orderBy(asc(items.restaurantId), asc(items.id)),
    orders: await db.select().from(orders).orderBy(asc(orders.restaurantId), asc(orders.id)),
    events: await db.select().from(events).orderBy(asc(events.orderId), asc(events.version)),
    changes: await db.select().from(changes).orderBy(asc(changes.restaurantId), asc(changes.version)),
    proposals: await db.select().from(proposals).orderBy(asc(proposals.id)),
  }
}

type Move = Call | string | ((messages: Message[]) => Call | string | Promise<Call | string>)
export const call = (name: string, args: unknown = {}): Call => ({ name, args })
// A model that plays a script, one move per model call, and records what it was sent.
export function scripted(...moves: Move[]) {
  const sent: { messages: Message[]; mustCall: boolean }[] = []
  const model: Model = async (messages, _tools, mustCall) => {
    sent.push({ messages: structuredClone(messages), mustCall })
    const move = moves[sent.length - 1]
    if (move === undefined) throw new Error('The script has no move for model call ' + sent.length)
    return typeof move === 'function' ? move(messages) : move
  }
  return Object.assign(model, { sent })
}
