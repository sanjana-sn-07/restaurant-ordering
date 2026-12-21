import { inArray, sql } from 'drizzle-orm'
import {
  customType,
  pgTable,
  text,
  boolean,
  integer,
  jsonb,
  uuid,
  primaryKey,
  unique,
  foreignKey,
  check,
  index,
} from 'drizzle-orm/pg-core'

export const restaurants = pgTable('restaurants', {
  id: text().primaryKey(),
  name: text().notNull(),
  tokenHash: text().notNull().unique(),
})
const tenant = () =>
  text()
    .notNull()
    .references(() => restaurants.id)
const identity = () => ({ restaurantId: tenant(), id: uuid().defaultRandom().notNull() })
const pgInstant =
  /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d(?:\.\d+)?)(?:Z|([+-])(\d\d)(?::?(\d\d))?(?::?(\d\d))?)$/
// node-postgres hands Drizzle the server's text form, such as "2026-01-09 20:00:00+00".
export function isoInstant(value: string) {
  const parts = pgInstant.exec(value)
  const utc = parts ? Date.parse(parts[1] + 'T' + parts[2] + 'Z') : NaN
  if (!parts || Number.isNaN(utc)) throw new Error('Unexpected timestamp format')
  const [, , , sign, hours = '0', minutes = '0', seconds = '0'] = parts
  const offset = (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000
  return new Date(sign === '-' ? utc + offset : utc - offset).toISOString()
}
const timestampWithZone = customType<{ data: string; driverData: string }>({
  dataType: () => 'timestamp with time zone',
  fromDriver: isoInstant,
})
const instant = () => timestampWithZone().notNull()
export type Schedule = ({ open: string; close: string } | null)[]
export const settings = pgTable(
  'settings',
  {
    restaurantId: tenant().primaryKey(),
    version: integer().notNull().default(1),
    acceptingOrders: boolean().notNull(),
    pickupEnabled: boolean().notNull(),
    deliveryEnabled: boolean().notNull(),
    timezone: text().notNull(),
    hours: jsonb().$type<Schedule>().notNull(),
    prepMinutes: integer().notNull(),
    pickupMinimumCents: integer().notNull(),
    deliveryMinimumCents: integer().notNull(),
    deliveryFeeCents: integer().notNull(),
    autoAccept: boolean().notNull(),
    autoRejectAfterMinutes: integer().notNull().default(0),
  },
  (t) => [
    check('settings_auto_reject_range', sql`${t.autoRejectAfterMinutes} between 0 and 1440`),
    check(
      'valid_amounts',
      sql`${t.prepMinutes} between 0 and 1440 and ${t.pickupMinimumCents} >= 0 and ${t.deliveryMinimumCents} >= 0 and ${t.deliveryFeeCents} >= 0`,
    ),
  ],
)
export type Settings = typeof settings.$inferSelect
export const items = pgTable(
  'menu_items',
  {
    ...identity(),
    name: text().notNull(),
    description: text().notNull().default(''),
    priceCents: integer().notNull(),
    available: boolean().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.restaurantId, t.id] }),
    check('price_range', sql`${t.priceCents} between 0 and 100000`),
  ],
)
export const customers = pgTable('customers', { ...identity(), name: text().notNull() }, (t) => [
  primaryKey({ columns: [t.restaurantId, t.id] }),
])

export const modes = ['pickup', 'delivery'] as const
export const states = [
  'pending',
  'accepted',
  'preparing',
  'ready',
  'dispatched',
  'completed',
  'rejected',
  'cancelled',
  'failed',
] as const
export type State = (typeof states)[number]
export const activeOrderStates: State[] = ['pending', 'accepted', 'preparing', 'ready', 'dispatched']
export type Line = {
  itemId: string
  name: string
  quantity: number
  unitCents: number
  lineCents: number
}
const snapshot = () => ({
  ...identity(),
  customerId: uuid().notNull(),
  mode: text({ enum: modes }).notNull(),
  lines: jsonb().$type<Line[]>().notNull(),
  subtotalCents: integer().notNull(),
  feeCents: integer().notNull(),
  totalCents: integer().notNull(),
  timezone: text().notNull(),
  fulfillmentAt: instant(),
  createdAt: instant(),
})
export const quotes = pgTable('quotes', snapshot(), (t) => [
  primaryKey({ columns: [t.restaurantId, t.id] }),
  foreignKey({
    columns: [t.restaurantId, t.customerId],
    foreignColumns: [customers.restaurantId, customers.id],
  }),
])
export const orders = pgTable(
  'orders',
  {
    ...snapshot(),
    quoteId: uuid().notNull(),
    status: text({ enum: states }).notNull(),
    version: integer().default(1).notNull(),
    note: text().notNull().default(''),
    autoRejectAt: timestampWithZone(),
  },
  (t) => [
    primaryKey({ columns: [t.restaurantId, t.id] }),
    unique().on(t.restaurantId, t.quoteId),
    index('restaurant_history').on(t.restaurantId, t.createdAt, t.id),
    index('customer_history').on(t.restaurantId, t.customerId, t.createdAt, t.id),
    index('order_status_history').on(t.restaurantId, t.status, t.createdAt, t.id),
    index('active_order_queue')
      .on(t.restaurantId, t.createdAt, t.id)
      .where(inArray(t.status, activeOrderStates).inlineParams()),
    index('pending_order_auto_reject_at')
      .on(t.autoRejectAt, t.restaurantId, t.id)
      .where(sql`${t.status} = 'pending' and ${t.autoRejectAt} is not null`),
    foreignKey({
      columns: [t.restaurantId, t.quoteId],
      foreignColumns: [quotes.restaurantId, quotes.id],
    }),
    foreignKey({
      columns: [t.restaurantId, t.customerId],
      foreignColumns: [customers.restaurantId, customers.id],
    }),
    check(
      'order_math',
      sql`${t.totalCents} = ${t.subtotalCents} + ${t.feeCents} and ${t.subtotalCents} >= 0 and ${t.feeCents} >= 0 and (${t.mode} = 'delivery' or ${t.feeCents} = 0)`,
    ),
  ],
)
export type Order = typeof orders.$inferSelect
export const events = pgTable(
  'order_events',
  {
    restaurantId: tenant(),
    orderId: uuid().notNull(),
    version: integer().notNull(),
    action: text().notNull(),
    previous: text({ enum: states }),
    status: text({ enum: states }).notNull(),
    actor: text().notNull(),
    occurredAt: instant(),
  },
  (t) => [
    primaryKey({ columns: [t.restaurantId, t.orderId, t.version] }),
    foreignKey({
      columns: [t.restaurantId, t.orderId],
      foreignColumns: [orders.restaurantId, orders.id],
    }),
  ],
)
// Every code a failure can carry. The contract publishes the list, so a client can switch on it.
export const problemCodes = [
  // The request itself
  'INVALID_JSON',
  'INVALID_INPUT',
  'TOO_LARGE',
  'UNAUTHORIZED',
  'NOT_FOUND',
  // Ordering and settings rules
  'ORDERING_PAUSED',
  'MODE_DISABLED',
  'OUTSIDE_HOURS',
  'EMPTY_MENU',
  'ITEM_UNAVAILABLE',
  'MINIMUM_NOT_MET',
  'INVALID_TIMEZONE',
  'INVALID_HOURS',
  // Conflicts with current state
  'VERSION_CONFLICT',
  'INVALID_ACTION',
  'QUOTE_CHANGED',
  'QUOTE_ALREADY_USED',
  'IDEMPOTENCY_CONFLICT',
  'EXPIRED',
  'ALREADY_DECIDED',
  'CONVERSATION_BUSY',
  // Availability
  'SERVICE_UNAVAILABLE',
  'MODEL_OFFLINE',
  'MODEL_ERROR',
  'INVALID_CLOCK',
  // Refused tool calls, which appear only in the steps of an assistant reply
  'UNKNOWN_TOOL',
  'INVALID_ARGUMENTS',
  'REPEATED_CALL',
  'TOOL_FAILED',
  'NOT_GROUNDED',
  'UNCHANGED',
  'INVALID_SETTING',
  'UNKNOWN_ITEM',
  'UNKNOWN_ORDER',
] as const
export type ProblemCode = (typeof problemCodes)[number]
export type ErrorBody = { code: ProblemCode; message: string; details?: unknown }
export const submissions = pgTable(
  'submissions',
  {
    restaurantId: tenant(),
    key: text().notNull(),
    fingerprint: text().notNull(),
    result: jsonb().$type<{ order: Order } | { error: ErrorBody; status: 409 | 422 | 404 }>(),
  },
  (t) => [primaryKey({ columns: [t.restaurantId, t.key] })],
)
export type Patch = Partial<Omit<Settings, 'restaurantId' | 'version'>>
export const actions = [
  'accept',
  'reject',
  'start',
  'ready',
  'dispatch',
  'complete',
  'cancel',
  'fail',
] as const
export type Action = (typeof actions)[number]
export type Command =
  { kind: 'settings'; patch: Patch } | { kind: 'order'; orderId: string; action: Action }
export const proposals = pgTable(
  'proposals',
  {
    ...identity(),
    command: jsonb().$type<Command>().notNull(),
    before: jsonb().$type<Record<string, unknown>>().notNull(),
    expectedVersion: integer().notNull(),
    expiresAt: instant(),
    state: text({ enum: ['pending', 'confirmed', 'declined', 'stale', 'expired'] })
      .notNull()
      .default('pending'),
    resultVersion: integer(),
  },
  (t) => [primaryKey({ columns: [t.restaurantId, t.id] })],
)
export type Proposal = typeof proposals.$inferSelect
export const changes = pgTable(
  'settings_history',
  {
    restaurantId: tenant(),
    version: integer().notNull(),
    actor: text().notNull(),
    patch: jsonb().$type<Patch>().notNull(),
    occurredAt: instant(),
  },
  (t) => [primaryKey({ columns: [t.restaurantId, t.version] })],
)
export type Step = { tool: string; args: unknown; result?: unknown; error?: ErrorBody }
export const outcomes = ['answer', 'clarification', 'proposal', 'failed', 'stopped'] as const
// One row per assistant turn. It is both the conversation memory and the record of each tool call.
export const turns = pgTable(
  'assistant_turns',
  {
    restaurantId: tenant(),
    conversationId: uuid().notNull(),
    turn: integer().notNull(),
    input: text().notNull(),
    steps: jsonb().$type<Step[]>().notNull(),
    message: text().notNull(),
    outcome: text({ enum: outcomes }).notNull(),
    proposalId: uuid(),
    createdAt: instant(),
  },
  (t) => [
    primaryKey({ columns: [t.restaurantId, t.conversationId, t.turn] }),
    foreignKey({
      columns: [t.restaurantId, t.proposalId],
      foreignColumns: [proposals.restaurantId, proposals.id],
    }),
  ],
)
