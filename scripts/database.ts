import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { eq } from 'drizzle-orm'
import {
  restaurants,
  items,
  settings,
  customers,
  orders,
  quotes,
  events,
  type State,
} from '../src/schema'
import { digest, type DB } from '../src/service'
import { demoOrders, seedCatalog, uid } from './demo-seed'
export { uid }
export const freshToken = () => randomBytes(24).toString('hex')
export async function initialize(db: DB, tokens: string[], demoAt?: Date) {
  await migrate(db, { migrationsFolder: 'drizzle' })
  await db.transaction(async (tx) => {
    for (const r of [1, 2]) {
      const linden = r === 1,
        restaurantId = linden ? 'linden' : 'cais'
      const inserted = await tx
        .insert(restaurants)
        .values({
          id: restaurantId,
          name: linden ? 'Linden Kitchen' : 'Cais Noodle Bar',
          tokenHash: await digest(tokens[r - 1]),
        })
        .onConflictDoNothing()
        .returning()
      if (!inserted.length) {
        const [existing] = await tx.select().from(restaurants).where(eq(restaurants.id, restaurantId))
        if (existing.tokenHash !== (await digest(tokens[r - 1])))
          throw Error('Demo token mismatch. Restore the original .dev.vars for this database.')
        continue
      }
      const timezone = linden ? 'Europe/Berlin' : 'Europe/Lisbon'
      const [configuration] = await tx
        .insert(settings)
        .values({
          restaurantId,
          acceptingOrders: true,
          pickupEnabled: true,
          deliveryEnabled: linden,
          timezone,
          hours: Array.from({ length: 7 }, (_, i) =>
            linden ? { open: '11:00', close: '22:00' } : i ? { open: '18:00', close: '02:00' } : null,
          ),
          prepMinutes: linden ? 15 : 20,
          pickupMinimumCents: linden ? 500 : 0,
          deliveryMinimumCents: linden ? 1500 : 1800,
          deliveryFeeCents: linden ? 200 : 300,
          autoAccept: !linden,
        })
        .returning()
      const catalog = seedCatalog(restaurantId, r, !!demoAt)
      await tx.insert(items).values(catalog.menu)
      await tx.insert(customers).values(catalog.patrons)
      if (demoAt) {
        const demo = demoOrders(configuration, r, catalog, demoAt)
        await tx.insert(quotes).values(demo.snapshots)
        await tx.insert(orders).values(demo.tickets)
        await tx.insert(events).values(demo.history)
        continue
      }
      // The tests and the model evaluation rely on these small fixtures, so keep them stable.
      const flow: [string, State][] = [
        ['create', linden ? 'pending' : 'accepted'],
        ...(linden ? [['accept', 'accepted'] as [string, State]] : []),
        ['start', 'preparing'],
        ['ready', 'ready'],
      ]
      // Six orders at different stages: new, accepted, preparing, ready, cancelled and completed.
      const histories: [string, State][][] = [
        flow.slice(0, 1),
        flow.slice(0, -2),
        flow.slice(0, -1),
        flow,
        [flow[0], ['cancel', 'cancelled']],
        [...flow, ['complete', 'completed']],
      ]
      for (const [i, steps] of histories.entries()) {
        const mode = linden && i % 2 === 0 ? 'delivery' : 'pickup'
        const at = (j: number) =>
          new Date(Date.UTC(2026, 0, 9 - (i % 3), 19, 50 - i * 6 + j * 2)).toISOString()
        const unitCents = linden ? 900 : 1200,
          subtotalCents = unitCents * 3,
          feeCents = mode === 'delivery' ? 200 : 0
        const q: typeof quotes.$inferSelect = {
          restaurantId,
          id: uid(r, 20 + i),
          customerId: uid(r, 10 + (i % 3)),
          createdAt: at(0),
          fulfillmentAt: new Date(Date.parse(at(0)) + (linden ? 15 : 20) * 60000).toISOString(),
          timezone,
          mode,
          lines: [
            {
              name: catalog.menu[0].name,
              itemId: uid(r, 1),
              quantity: 3,
              unitCents,
              lineCents: subtotalCents,
            },
          ],
          subtotalCents,
          feeCents,
          totalCents: subtotalCents + feeCents,
        }
        const orderId = uid(r, 100 + i)
        await tx.insert(quotes).values(q)
        await tx.insert(orders).values({
          ...q,
          id: orderId,
          quoteId: q.id,
          version: steps.length,
          status: steps.at(-1)![1],
          note: i === 0 ? 'Please include napkins.' : '',
        })
        await tx.insert(events).values(
          steps.map(([action, status], j) => ({
            restaurantId,
            orderId,
            action,
            status,
            previous: steps[j - 1]?.[1] ?? null,
            version: j + 1,
            actor: 'seed',
            occurredAt: at(j),
          })),
        )
      }
    }
  })
}

// Reads .dev.vars; variables set in the environment take precedence.
export function config() {
  const file = existsSync('.dev.vars') ? parseEnv(readFileSync('.dev.vars', 'utf8')) : {}
  const { DATABASE_URL, DEMO_NOW, MODEL_NAME, MODEL_URL, MODEL_KEY, MODEL_API } = {
    ...file,
    ...process.env,
  }
  if (!DATABASE_URL) throw Error('Run pnpm run setup first')
  return {
    connectionString: DATABASE_URL,
    demoNow: DEMO_NOW,
    model: { MODEL_NAME, MODEL_URL, MODEL_KEY, MODEL_API },
  }
}
// Tests and the live demo each own a new disposable database, never the development tables.
export async function isolated(demoAt?: Date) {
  const base = new URL(config().connectionString)
  const name = 'ordering_test_' + randomUUID().replaceAll('-', '')
  const admin = new pg.Client({ connectionString: base.href })
  await admin.connect()
  await admin.query('CREATE DATABASE ' + name)
  base.pathname = '/' + name
  const pool = new pg.Pool({ connectionString: base.href })
  const closedConnections = new Set<Promise<void>>()
  pool.on('connect', (client) => {
    const closed = new Promise<void>((resolve) => client.once('end', resolve))
    closedConnections.add(closed)
    void closed.then(() => closedConnections.delete(closed))
  })
  const db = drizzle(pool)
  const tokens = [freshToken(), freshToken()]
  const close = async () => {
    try {
      await pool.end()
      // pg-pool can finish removing clients before their sockets finish closing.
      await Promise.all(closedConnections)
      await admin.query('DROP DATABASE ' + name + ' WITH (FORCE)')
    } finally {
      await admin.end()
    }
  }
  try {
    await initialize(db, tokens, demoAt)
  } catch (e) {
    await close()
    throw e
  }
  return { db, tokens, pool, close, url: base.href }
}
