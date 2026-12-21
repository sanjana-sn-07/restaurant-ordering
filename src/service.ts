import type { z } from '@hono/zod-openapi'
import { and, count, eq, desc, asc, inArray, notInArray, lte, sql } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import {
  settings,
  orders,
  events,
  quotes,
  items,
  customers,
  submissions,
  changes,
  proposals,
  activeOrderStates,
  type State,
  type Command,
  type Action,
  type Patch,
  type Settings,
  type Order,
  type Proposal,
} from './schema'
import {
  Problem,
  transitions,
  evaluate,
  validateSettings,
  patchSchema,
  samePrice,
  type itemInput,
  type itemPatch,
  type Cart,
  type Clock,
} from './policy'

export type DB = NodePgDatabase
export type Context = { db: DB; restaurantId: string; clock: Clock }
export async function digest(s: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
}
export function found<T>(row: T | undefined, what = 'Resource'): T {
  if (!row) throw new Problem(404, 'NOT_FOUND', `${what} not found.`)
  return row
}
export function withoutScope<T extends { restaurantId: string }>({ restaurantId, ...rest }: T) {
  return rest
}
function versionCheck(current: number, expected: number) {
  if (current !== expected)
    throw new Problem(409, 'VERSION_CONFLICT', 'State changed. Refresh and review again.', {
      currentVersion: current,
    })
}
export async function getSettings(c: Context) {
  return found((await c.db.select().from(settings).where(eq(settings.restaurantId, c.restaurantId)))[0])
}
export function menu(c: Context) {
  return c.db.select().from(items).where(eq(items.restaurantId, c.restaurantId)).orderBy(asc(items.id))
}
export async function createItem(c: Context, input: z.output<typeof itemInput>) {
  const [item] = await c.db
    .insert(items)
    .values({ available: true, ...input, restaurantId: c.restaurantId })
    .returning()
  return item
}
export async function editItem(c: Context, id: string, patch: z.output<typeof itemPatch>) {
  return found(
    (
      await c.db
        .update(items)
        .set(patch)
        .where(and(eq(items.restaurantId, c.restaurantId), eq(items.id, id)))
        .returning()
    )[0],
    'Menu item',
  )
}
export function listCustomers(c: Context) {
  return c.db
    .select()
    .from(customers)
    .where(eq(customers.restaurantId, c.restaurantId))
    .orderBy(asc(customers.id))
}
export async function createCustomer(c: Context, name: string) {
  return (await c.db.insert(customers).values({ name, restaurantId: c.restaurantId }).returning())[0]
}
export async function getCustomer(c: Context, id: string) {
  return found(
    (
      await c.db
        .select()
        .from(customers)
        .where(and(eq(customers.restaurantId, c.restaurantId), eq(customers.id, id)))
    )[0],
    'Customer',
  )
}
export type OrderQuery = {
  limit?: number
  cursor?: string
  status?: State | 'active' | 'history'
  mode?: Cart['mode']
  customerId?: string
}
// Keyset pages, newest first. The API, the panel and the assistant's findOrders tool share this query.
export async function listOrders(
  c: Context,
  { limit = 25, cursor, status, mode, customerId }: OrderQuery = {},
) {
  const restaurant = eq(orders.restaurantId, c.restaurantId)
  let before
  if (cursor) {
    // Compare at database precision. The anchor ignores filters because its status may have changed.
    const [anchor] = await c.db
      .select({ at: sql<string>`${orders.createdAt}::text` })
      .from(orders)
      .where(and(restaurant, eq(orders.id, cursor)))
    before = sql`(${orders.createdAt}, ${orders.id}) < (${found(anchor, 'Cursor').at}::timestamptz, ${cursor}::uuid)`
  }
  const page = await c.db
    .select({
      id: orders.id,
      status: orders.status,
      mode: orders.mode,
      timezone: orders.timezone,
      createdAt: orders.createdAt,
      totalCents: orders.totalCents,
    })
    .from(orders)
    .where(
      and(
        restaurant,
        customerId ? eq(orders.customerId, customerId) : undefined,
        mode ? eq(orders.mode, mode) : undefined,
        status === 'active'
          ? inArray(orders.status, activeOrderStates)
          : status === 'history'
            ? notInArray(orders.status, activeOrderStates)
            : status && eq(orders.status, status),
        before,
      ),
    )
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(limit + 1)
  return {
    orders: page.slice(0, limit),
    nextCursor: page.length > limit ? page[limit - 1].id : null,
  }
}
export async function getOrder(c: Context, id: string) {
  const { row, customerName } = found(
    (
      await c.db
        .select({ row: orders, customerName: customers.name })
        .from(orders)
        .innerJoin(
          customers,
          and(eq(customers.restaurantId, orders.restaurantId), eq(customers.id, orders.customerId)),
        )
        .where(and(eq(orders.restaurantId, c.restaurantId), eq(orders.id, id)))
    )[0],
    'Order',
  )
  const history = await c.db
    .select()
    .from(events)
    .where(and(eq(events.restaurantId, c.restaurantId), eq(events.orderId, id)))
    .orderBy(events.version)
  return {
    ...withoutScope(row),
    customerName,
    events: history.filter((e) => e.version <= row.version).map(withoutScope),
    allowedActions: Object.keys(transitions(row)) as Action[],
  }
}
function basketRows(c: Context, cart: Cart['items']) {
  return c.db
    .select()
    .from(items)
    .where(
      and(
        eq(items.restaurantId, c.restaurantId),
        inArray(
          items.id,
          cart.map((line) => line.itemId),
        ),
      ),
    )
    .orderBy(asc(items.id))
}

async function sellableCount(c: Context) {
  const [row] = await c.db
    .select({ total: count() })
    .from(items)
    .where(and(eq(items.restaurantId, c.restaurantId), eq(items.available, true)))
  return row.total
}

// Share-lock the selected items in a stable order. Unrelated dishes remain editable.
async function check(c: Context, mode: Cart['mode'], cart: Cart['items']) {
  const s = found(
    (
      await c.db.select().from(settings).where(eq(settings.restaurantId, c.restaurantId)).for('share')
    )[0],
  )
  const catalog = await basketRows(c, cart).for('share')
  // The basket rows are only part of the menu, so the menu-wide count is read separately.
  const sellableItems = await sellableCount(c)
  return { ...evaluate(s, catalog, mode, cart, c.clock(), { sellableItems }), settings: s }
}
// Why customers can or cannot order now, per service type. A basket is given by item names.
// One read snapshot keeps settings, menu counts and basket items consistent without blocking edits.
export function diagnose(
  c: Context,
  checked: readonly Cart['mode'][],
  basket?: { item: string; quantity: number }[],
) {
  return c.db.transaction(
    async (db) => {
      const scope = { ...c, db }
      const s = await getSettings(scope)
      const menu = basket
        ? await db.select().from(items).where(eq(items.restaurantId, c.restaurantId))
        : []
      const cart = basket?.map(({ item: name, quantity }) => {
        const wanted = name.trim().toLowerCase()
        const exact = menu.filter((item) => item.name.toLowerCase() === wanted)
        // Without an exact name, accept the one item whose name contains it, also in the plural.
        const [item, ...others] = exact.length
          ? exact
          : menu.filter((item) => item.name.toLowerCase().includes(wanted.replace(/s$/, '')))
        if (!item || others.length)
          throw new Problem(
            404,
            'UNKNOWN_ITEM',
            item
              ? `"${name}" matches several menu items: ${[item, ...others].map((i) => i.name).join(', ')}.`
              : `No menu item matches "${name}".`,
          )
        return { itemId: item.id, name: item.name, quantity }
      })
      const sellableItems = await sellableCount(scope)
      return {
        basket: cart?.map(({ name, quantity }) => ({ name, quantity })),
        checks: checked.map((mode) => {
          const { facts } = evaluate(s, menu, mode, cart, c.clock(), { sellableItems })
          return { canOrder: !facts.blockers.length, ...facts }
        }),
      }
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  )
}
export function quote(c: Context, input: Cart) {
  return c.db.transaction(async (db) => {
    const { customerId, mode, items: cart } = input
    await getCustomer({ ...c, db }, customerId)
    const { facts, price } = await check({ ...c, db }, mode, cart)
    const first = facts.blockers[0]
    if (first) throw new Problem(422, first.code, first.message, facts)
    return (
      await db
        .insert(quotes)
        .values({ restaurantId: c.restaurantId, customerId, mode, ...price })
        .returning()
    )[0]
  })
}
export async function submit(c: Context, key: string, input: { quoteId: string; note: string }) {
  const restaurantId = c.restaurantId
  const fingerprint = await digest(JSON.stringify([input.quoteId, input.note]))
  const result = await c.db.transaction(async (db) => {
    const claim = await db
      .insert(submissions)
      .values({ restaurantId, key, fingerprint })
      .onConflictDoNothing()
      .returning()
    const where = and(eq(submissions.restaurantId, restaurantId), eq(submissions.key, key))
    if (!claim.length) {
      // Read Committed needs a fresh statement after waiting for a concurrent insert.
      const [saved] = await db.select().from(submissions).where(where)
      if (saved.fingerprint !== fingerprint)
        throw new Problem(
          409,
          'IDEMPOTENCY_CONFLICT',
          'This key already identifies a different submission.',
        )
      return saved.result!
    }
    async function save(result: NonNullable<typeof submissions.$inferSelect.result>) {
      await db.update(submissions).set({ result }).where(where)
      return result
    }
    const [q] = await db
      .select()
      .from(quotes)
      .where(and(eq(quotes.restaurantId, restaurantId), eq(quotes.id, input.quoteId)))
      .for('update')
    if (!q) return save({ status: 404, error: { code: 'NOT_FOUND', message: 'Quote not found.' } })
    const [used] = await db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.restaurantId, restaurantId), eq(orders.quoteId, q.id)))
    if (used)
      return save({
        status: 409,
        error: { code: 'QUOTE_ALREADY_USED', message: 'Request another quote for a new purchase.' },
      })
    const { facts, price, settings: s } = await check({ ...c, db }, q.mode, q.lines)
    const first = facts.blockers[0]
    if (first) return save({ status: 422, error: { ...first, details: facts } })
    if (!samePrice(q, price))
      return save({
        status: 409,
        error: {
          code: 'QUOTE_CHANGED',
          message: 'Review the new terms and request a fresh quote.',
          details: { quoted: withoutScope(q), current: price },
        },
      })
    const [order] = await db
      .insert(orders)
      .values({
        restaurantId,
        quoteId: q.id,
        customerId: q.customerId,
        mode: q.mode,
        note: input.note,
        ...price,
        status: s.autoAccept ? 'accepted' : 'pending',
        autoRejectAt:
          !s.autoAccept && s.autoRejectAfterMinutes > 0
            ? new Date(Date.parse(price.createdAt) + s.autoRejectAfterMinutes * 60000).toISOString()
            : null,
      })
      .returning()
    await db.insert(events).values({
      restaurantId,
      orderId: order.id,
      version: 1,
      action: 'create',
      status: order.status,
      actor: 'checkout',
      occurredAt: price.createdAt,
    })
    return save({ order })
  })
  if ('error' in result)
    throw new Problem(result.status, result.error.code, result.error.message, result.error.details)
  return result.order
}

function preparedPatch(s: Settings, input: Patch) {
  const patch = patchSchema.parse(input)
  validateSettings({ ...s, ...patch })
  const entries = Object.keys(patch) as (keyof Patch)[]
  const before = Object.fromEntries(entries.map((k) => [k, s[k]]))
  return { patch, before }
}
function nextState(order: Pick<Order, 'mode' | 'status'>, action: Action) {
  const allowed = transitions(order)
  const next = allowed[action]
  if (!next) {
    const allowedActions = Object.keys(allowed)
    throw new Problem(
      409,
      'INVALID_ACTION',
      `A ${order.status} ${order.mode} order does not allow "${action}". Allowed actions: ${allowedActions.join(', ') || 'none'}.`,
      { allowedActions },
    )
  }
  return next
}
const proposalRetryMessage = 'Refresh and request a new proposal.'
// How long the operator has to decide a proposal.
const proposalLifetimeMs = 5 * 60_000
const isPast = (expiresAt: string, clock: Clock) => new Date(expiresAt) <= clock()
// A pending proposal past its deadline can no longer be confirmed, whether or not anyone tried.
export function proposalState(p: Pick<Proposal, 'state' | 'expiresAt'>, clock: Clock) {
  return p.state === 'pending' && isPast(p.expiresAt, clock) ? 'expired' : p.state
}
// The wait for the row lock may outlast a proposal, so its deadline is checked again under the lock.
function checkApprovalDeadline(c: Context, expiresAt?: string) {
  if (expiresAt && isPast(expiresAt, c.clock)) throw new Problem(409, 'EXPIRED', proposalRetryMessage)
}

// The manual and approval paths both run this command in a short transaction. The row lock makes
// the version check decisive: nothing can change the row between the check and the write.
async function execute(c: Context, cmd: Command, expected: number, actor: string, expiresAt?: string) {
  const { db, restaurantId } = c
  if (cmd.kind === 'settings') {
    const scope = eq(settings.restaurantId, restaurantId)
    const [s] = await db.select().from(settings).where(scope).for('update')
    checkApprovalDeadline(c, expiresAt)
    versionCheck(s.version, expected)
    const { patch } = preparedPatch(s, cmd.patch)
    const [row] = await db
      .update(settings)
      .set({ ...patch, version: expected + 1 })
      .where(scope)
      .returning()
    await db
      .insert(changes)
      .values({ restaurantId, version: row.version, actor, patch, occurredAt: c.clock().toISOString() })
    return row
  }
  const scope = and(eq(orders.restaurantId, restaurantId), eq(orders.id, cmd.orderId))
  const o = found((await db.select().from(orders).where(scope).for('update'))[0], 'Order')
  checkApprovalDeadline(c, expiresAt)
  versionCheck(o.version, expected)
  return applyOrderAction(c, o, cmd.action, actor)
}

// Call with the order row locked in the current transaction.
async function applyOrderAction(c: Context, o: Order, action: Action, actor: string) {
  const { db, restaurantId } = c
  const scope = and(eq(orders.restaurantId, restaurantId), eq(orders.id, o.id))
  const status = nextState(o, action)
  const [row] = await db
    .update(orders)
    .set({ status, version: o.version + 1 })
    .where(scope)
    .returning()
  await db.insert(events).values({
    restaurantId,
    orderId: o.id,
    version: row.version,
    previous: o.status,
    status,
    actor,
    action,
    // The locked order serializes transitions. Keep event times monotonic if the clock moves back.
    occurredAt: sql`greatest(
      ${c.clock().toISOString()}::timestamptz,
      ${o.createdAt}::timestamptz,
      (select max(${events.occurredAt}) from ${events}
       where ${events.restaurantId} = ${restaurantId} and ${events.orderId} = ${o.id})
    )`,
  })
  return row
}
// Pending rows with stored deadlines are the durable jobs. Claim and finish a batch atomically.
export function processDueRejections(db: DB, clock: Clock, limit = 100): Promise<number> {
  const now = clock()
  return db.transaction(async (tx) => {
    const due = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.status, 'pending'), lte(orders.autoRejectAt, now.toISOString())))
      .orderBy(asc(orders.autoRejectAt), asc(orders.restaurantId), asc(orders.id))
      .limit(limit)
      .for('update', { skipLocked: true })
    for (const order of due)
      await applyOrderAction(
        { db: tx, restaurantId: order.restaurantId, clock: () => now },
        order,
        'reject',
        'auto-reject',
      )
    return due.length
  })
}

export function manual(c: Context, cmd: Command, version: number) {
  return c.db.transaction((db) => execute({ ...c, db }, cmd, version, 'operator'))
}
// Stores a change for the operator to decide. `observedVersion` is the settings version the
// caller computed its patch from, so a patch built on outdated values is refused here.
export async function propose(c: Context, command: Command, observedVersion?: number) {
  let expectedVersion: number, before: Record<string, unknown>
  if (command.kind === 'settings') {
    const s = await getSettings(c)
    if (observedVersion !== undefined) versionCheck(s.version, observedVersion)
    const ready = preparedPatch(s, command.patch)
    before = ready.before
    command = { kind: 'settings', patch: ready.patch }
    expectedVersion = s.version
  } else {
    const o = await getOrder(c, command.orderId)
    before = { status: o.status, next: nextState(o, command.action), mode: o.mode }
    expectedVersion = o.version
  }
  const expiresAt = new Date(c.clock().getTime() + proposalLifetimeMs).toISOString()
  const [proposal] = await c.db
    .insert(proposals)
    .values({ restaurantId: c.restaurantId, command, before, expectedVersion, expiresAt })
    .returning()
  return withoutScope(proposal)
}
function proposalScope(c: Context, id: string) {
  return and(eq(proposals.restaurantId, c.restaurantId), eq(proposals.id, id))
}

// Only the proposal receipt can establish whether this particular operation committed.
export async function getProposal(c: Context, id: string) {
  const p = found((await c.db.select().from(proposals).where(proposalScope(c, id)))[0], 'Proposal')
  return { id, state: proposalState(p, c.clock), resultVersion: p.resultVersion }
}

export async function decide(c: Context, id: string, decision: 'confirm' | 'decline') {
  const row = await c.db.transaction(async (db) => {
    const scope = proposalScope(c, id)
    const p = found((await db.select().from(proposals).where(scope).for('update'))[0], 'Proposal')
    // Repeating a decision returns its saved result. Contradicting it must not look like success.
    const opposite = decision === 'confirm' ? 'declined' : 'confirmed'
    if (p.state === opposite)
      throw new Problem(409, 'ALREADY_DECIDED', `This proposal was already ${p.state}.`, {
        state: p.state,
      })
    if (p.state !== 'pending') return p
    let state: Proposal['state'] = 'declined',
      resultVersion: number | null = null
    if (proposalState(p, c.clock) === 'expired') state = 'expired'
    else if (decision === 'confirm') {
      try {
        const actor = 'assistant:' + id
        const result = await execute({ ...c, db }, p.command, p.expectedVersion, actor, p.expiresAt)
        state = 'confirmed'
        resultVersion = result.version
      } catch (e) {
        if (!(e instanceof Problem) || (e.code !== 'VERSION_CONFLICT' && e.code !== 'EXPIRED')) throw e
        state = e.code === 'EXPIRED' ? 'expired' : 'stale'
      }
    }
    return (await db.update(proposals).set({ state, resultVersion }).where(scope).returning())[0]
  })
  if (row.state === 'stale' || row.state === 'expired')
    throw new Problem(
      409,
      row.state === 'stale' ? 'VERSION_CONFLICT' : 'EXPIRED',
      proposalRetryMessage,
      { state: row.state },
    )
  return withoutScope(row)
}
