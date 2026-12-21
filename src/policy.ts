import { z } from '@hono/zod-openapi'
import { createSelectSchema } from 'drizzle-zod'
import {
  settings,
  restaurants,
  proposals,
  items,
  customers,
  orders,
  quotes,
  events,
  turns,
  actions,
  modes,
  states,
  problemCodes,
  type ProblemCode,
  type Settings,
  type Order,
  type Action,
  type State,
  type Line,
  type Schedule,
} from './schema'

export class Problem extends Error {
  constructor(
    public status: 400 | 401 | 404 | 409 | 422 | 503,
    public code: ProblemCode,
    message: string,
    public details?: unknown,
  ) {
    super(message)
  }
  body() {
    return { code: this.code, message: this.message, details: this.details }
  }
}
export const problem = z
  .object({
    code: z.enum(problemCodes).openapi('ProblemCode'),
    message: z.string(),
    details: z
      .unknown()
      .optional()
      .describe(
        'Depends on the code. VERSION_CONFLICT: currentVersion. INVALID_ACTION: allowedActions. QUOTE_CHANGED: the quoted and the current terms. An ordering rule: the whole check with every blocker. INVALID_INPUT: the rejected fields. A proposal decision: the state of the proposal.',
      ),
  })
  .openapi('Problem')
export const id = z.uuid().transform((v) => v.toLowerCase())
export const version = z.int().positive().max(2147483647)
const money = z.int().min(0).max(100_000)
// No basket exceeds 50 lines of 99 items at the highest price, so no minimum may either.
const minimum = z
  .int()
  .min(0)
  .max(50 * 99 * 100_000)
const total = z.int().min(0).max(2147483647)
const minutes = z.int().min(0).max(1440)
// PostgreSQL text cannot store NUL, and UTF-8 encoding replaces unpaired surrogates.
const storedText = z
  .string()
  .refine(
    (value) => !/[\u0000\uD800-\uDFFF]/u.test(value),
    'Use valid Unicode text without NUL characters.',
  )
const storedName = storedText.trim().min(1).max(100)
// Enums that several schemas share are named once, so the contract and client have one type each.
const mode = z.enum(modes).openapi('ServiceMode')
const status = z.enum(states).openapi('OrderStatus')
const action = z.enum(actions).openapi('OrderAction')
const opening = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const closing = z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/)
const window = z.strictObject({ open: opening, close: closing }).nullable().openapi('OpeningWindow')
// The API schemas below derive from the Drizzle tables. Field rules live here once.
export const settingsView = createSelectSchema(settings, {
  version,
  timezone: z.string().min(1).max(100),
  hours: z.array(window).min(7).max(7).describe('One window per weekday, Monday first. Null is closed.'),
  prepMinutes: minutes,
  pickupMinimumCents: minimum,
  deliveryMinimumCents: minimum,
  deliveryFeeCents: money,
  autoRejectAfterMinutes: minutes.describe('Zero disables automatic rejection.'),
})
  .omit({ restaurantId: true })
  .openapi('Settings')
export const patchSchema = settingsView
  .omit({ version: true })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Supply at least one change')
  .openapi('SettingsPatch', { minProperties: 1 })
export const itemView = createSelectSchema(items, { priceCents: money })
  .omit({ restaurantId: true })
  .openapi('MenuItem')
const itemFields = itemView
  .pick({ available: true, priceCents: true })
  .extend({ name: storedName, description: storedText.max(500) })
// A new item needs a name and a price. Unless stated, it is available and has no description.
export const itemInput = itemFields
  .partial({ available: true, description: true })
  .strict()
  .openapi('MenuItemInput')
export const itemPatch = itemFields
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Supply at least one change')
  .openapi('MenuItemPatch', { minProperties: 1 })
export const customerView = createSelectSchema(customers)
  .omit({ restaurantId: true })
  .openapi('Customer')
export const customerInput = z.strictObject({ name: storedName }).openapi('CustomerInput')
export const basket = z
  .array(z.strictObject({ itemId: id, quantity: z.int().min(1).max(99) }))
  .min(1)
  .max(50)
  .refine((a) => new Set(a.map((x) => x.itemId)).size === a.length, 'Duplicate menu item')
export const quoteInput = z.strictObject({ mode, customerId: id, items: basket }).openapi('QuoteInput')
export const submitInput = z
  .strictObject({ quoteId: id, note: storedText.max(500).default('') })
  .openapi('OrderInput')
const lines = z.array(
  z
    .object({
      itemId: z.uuid(),
      name: z.string(),
      quantity: z.int(),
      unitCents: z.int(),
      lineCents: z.int(),
    })
    .openapi('OrderLine'),
)
export const instant = z.iso.datetime()
// The price and time snapshot that a quote and its order share.
const snapshot = {
  mode,
  lines,
  subtotalCents: total,
  feeCents: total,
  totalCents: total,
  createdAt: instant,
  fulfillmentAt: instant,
}
export const quoteView = createSelectSchema(quotes, snapshot)
  .omit({ restaurantId: true })
  .openapi('Quote')
const orderRow = createSelectSchema(orders, {
  ...snapshot,
  status,
  version,
  autoRejectAt: instant.nullable(),
}).omit({ restaurantId: true })
export const orderView = orderRow.openapi('Order')
export const orderSummary = orderRow
  .pick({ id: true, status: true, mode: true, timezone: true, createdAt: true, totalCents: true })
  .openapi('OrderSummary')
export const orderPage = z
  .object({ orders: z.array(orderSummary), nextCursor: z.uuid().nullable() })
  .openapi('OrderPage')
export const orderQuery = z.strictObject({
  status: z
    .enum([...states, 'active', 'history'])
    .optional()
    .describe('One status, "active" for every unfinished order, or "history" for every finished one.'),
  mode: mode.optional(),
  customerId: id.optional(),
  cursor: id.optional().describe('The nextCursor of the previous page, with the same filters.'),
  limit: z.coerce.number().int().min(1).max(100).default(25).describe('Page size.'),
})
const eventView = createSelectSchema(events, {
  version,
  occurredAt: instant,
  status,
  // Inline, because OpenAPI 3.0 cannot mark a reference to the shared enum as nullable.
  previous: z.enum(states).nullable().describe('Null for the event that created the order.'),
})
  .omit({ restaurantId: true })
  .openapi('OrderEvent')
export const detailView = orderRow
  .extend({
    customerName: z.string(),
    events: z.array(eventView),
    allowedActions: z.array(action),
  })
  .openapi('OrderDetail')
export const restaurantView = createSelectSchema(restaurants)
  .pick({ id: true, name: true })
  .extend({ demoNow: instant.optional().describe('Present only when DEMO_NOW freezes the clock.') })
  .openapi('Restaurant')
export const proposalView = createSelectSchema(proposals, {
  state: (schema) => schema.openapi('ProposalState'),
  expiresAt: instant,
  expectedVersion: version,
  resultVersion: version.nullable().describe('The version the confirmed change produced.'),
  command: z.union([
    z.strictObject({ kind: z.literal('settings'), patch: patchSchema }),
    z.strictObject({ kind: z.literal('order'), orderId: z.uuid(), action }),
  ]),
  before: z.record(z.string(), z.unknown()).describe('The values this proposal would replace.'),
})
  .omit({ restaurantId: true })
  .openapi('Proposal')
const step = z
  .object({
    tool: z.string(),
    args: z.unknown().describe('The arguments the model wrote, with order references resolved.'),
    result: z.unknown().optional().describe('What the tool returned. Absent when it failed.'),
    error: problem
      .optional()
      .describe('Why the call was refused or failed. The model reads the same error.'),
  })
  .openapi('AssistantStep')
export const chatInput = z
  .strictObject({
    message: storedText.trim().min(1).max(1500),
    conversationId: id.optional().describe('Continue this conversation. Omit it to start a new one.'),
  })
  .openapi('AssistantInput')
export const chatView = createSelectSchema(turns, {
  steps: z.array(step).describe('Every tool call of this turn, in order.'),
  outcome: (schema) =>
    schema.describe(
      'How the turn ended: an answer, a question to the operator, a proposal awaiting their decision, a tool failure, or the step limit.',
    ),
})
  .pick({ conversationId: true, message: true, outcome: true, steps: true })
  .extend({ proposal: proposalView.optional() })
  .openapi('AssistantReply')
export const actionInput = z
  .strictObject({ action, expectedVersion: version })
  .openapi('OrderActionInput')
export const settingsInput = z
  .strictObject({ patch: patchSchema, expectedVersion: version })
  .openapi('SettingsInput')
export type Clock = () => Date
// DEMO_NOW freezes time, so approval expiry and automatic rejection deadlines never come due.
export function demoClock(value?: string): Clock {
  if (!value) return () => new Date()
  const at = Date.parse(value)
  if (!z.iso.datetime({ offset: true }).safeParse(value).success || Number.isNaN(at))
    throw new Problem(
      503,
      'INVALID_CLOCK',
      'Set DEMO_NOW to an ISO 8601 instant such as 2026-01-09T19:00:00Z, or remove it.',
    )
  return () => new Date(at)
}
export type Cart = z.infer<typeof quoteInput>

const minute = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3))
function interval(window: NonNullable<Schedule[number]>) {
  const start = minute(window.open),
    end = minute(window.close)
  return { start, end: end < start ? end + 1440 : end }
}
export function validateSettings(value: Settings) {
  const { timezone, hours } = value
  try {
    if (!/^[A-Za-z][A-Za-z0-9_+./-]*$/.test(timezone)) throw Error()
    new Intl.DateTimeFormat('en', { timeZone: timezone })
  } catch {
    throw new Problem(422, 'INVALID_TIMEZONE', 'Use an IANA time zone.')
  }
  hours.forEach((window, i) => {
    if (!window) return
    const { start, end } = interval(window),
      next = hours[(i + 1) % 7]
    if (start === end || (next && end > 1440 + minute(next.open)))
      throw new Problem(422, 'INVALID_HOURS', 'Opening windows must have duration and cannot overlap.', {
        day: i,
      })
  })
}
const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
function local(date: Date, zone: string) {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  const parts = Object.fromEntries(f.formatToParts(date).map((p) => [p.type, p.value]))
  return { day: days.indexOf(parts.weekday), time: parts.hour + ':' + parts.minute }
}
function openAt(hours: Schedule, day: number, time: string) {
  return [0, 1].some((offset) => {
    const w = hours[(day + 7 - offset) % 7]
    if (!w) return false
    const { start, end } = interval(w),
      at = minute(time) + offset * 1440
    return start <= at && at < end
  })
}
export type Blocker = { code: ProblemCode; message: string; itemId?: string }
export function evaluate(
  s: Settings,
  menu: (typeof items.$inferSelect)[],
  mode: Cart['mode'],
  cart: Cart['items'] | undefined,
  now: Date,
  { sellableItems = menu.filter((item) => item.available).length } = {},
) {
  const fulfillment = new Date(now.getTime() + s.prepMinutes * 60000)
  const at = local(fulfillment, s.timezone),
    nowLocal = local(now, s.timezone)
  const minimumCents = mode === 'delivery' ? s.deliveryMinimumCents : s.pickupMinimumCents
  const feeCents = mode === 'delivery' ? s.deliveryFeeCents : 0
  const blockers: Blocker[] = []
  function block(code: ProblemCode, message: string, itemId?: string) {
    blockers.push(itemId ? { code, message, itemId } : { code, message })
  }
  if (!s.acceptingOrders) block('ORDERING_PAUSED', 'New orders are paused.')
  if (!s[mode === 'delivery' ? 'deliveryEnabled' : 'pickupEnabled'])
    block('MODE_DISABLED', (mode === 'delivery' ? 'Delivery' : 'Pickup') + ' is disabled.')
  if (!openAt(s.hours, at.day, at.time))
    block(
      'OUTSIDE_HOURS',
      `With ${s.prepMinutes} min prep the earliest fulfillment is ${days[at.day]} ${at.time} in ${s.timezone}, outside opening hours.`,
    )
  if (!sellableItems) block('EMPTY_MENU', 'No menu items are available.')
  const lines: Line[] = []
  for (const { itemId, quantity } of cart ?? []) {
    const item = menu.find((i) => i.id === itemId)
    if (!item?.available) {
      block('ITEM_UNAVAILABLE', `${item ? item.name : 'Item ' + itemId} is unavailable.`, itemId)
      continue
    }
    lines.push({
      itemId,
      name: item.name,
      unitCents: item.priceCents,
      quantity,
      lineCents: item.priceCents * quantity,
    })
  }
  const subtotalCents = lines.reduce((a, l) => a + l.lineCents, 0)
  // The minimum is judged only for a complete basket.
  const complete = !!cart && lines.length === cart.length
  if (complete && subtotalCents < minimumCents)
    block(
      'MINIMUM_NOT_MET',
      `Add €${((minimumCents - subtotalCents) / 100).toFixed(2)} in items to meet the €${(minimumCents / 100).toFixed(2)} ${mode} minimum before fees.`,
    )
  const facts = {
    mode,
    checkedAt: now.toISOString(),
    localNow: days[nowLocal.day] + ' ' + nowLocal.time,
    timezone: s.timezone,
    prepMinutes: s.prepMinutes,
    fulfillmentLocal: days[at.day] + ' ' + at.time,
    fulfillmentAt: fulfillment.toISOString(),
    window: s.hours[at.day],
    previousWindow: s.hours[(at.day + 6) % 7],
    sellableItems,
    minimumCents,
    feeCents,
    subtotalCents: complete ? subtotalCents : null,
    blockers,
  }
  return {
    facts,
    price: {
      lines,
      subtotalCents,
      feeCents,
      totalCents: subtotalCents + feeCents,
      timezone: s.timezone,
      createdAt: now.toISOString(),
      fulfillmentAt: facts.fulfillmentAt,
    },
  }
}
export function transitions(o: Pick<Order, 'mode' | 'status'>): Partial<Record<Action, State>> {
  switch (o.status) {
    case 'pending':
      return { accept: 'accepted', reject: 'rejected', cancel: 'cancelled' }
    case 'accepted':
      return { start: 'preparing', cancel: 'cancelled' }
    case 'preparing':
      return { ready: 'ready', cancel: 'cancelled' }
    case 'ready':
      return o.mode === 'pickup'
        ? { complete: 'completed', cancel: 'cancelled' }
        : { dispatch: 'dispatched', cancel: 'cancelled' }
    case 'dispatched':
      return { complete: 'completed', fail: 'failed' }
    default:
      return {}
  }
}
export function samePrice(
  old: Pick<Order, 'lines' | 'feeCents' | 'totalCents'>,
  current: Pick<Order, 'lines' | 'feeCents' | 'totalCents'>,
) {
  return (
    old.totalCents === current.totalCents &&
    old.feeCents === current.feeCents &&
    old.lines.every(
      (l, i) => l.unitCents === current.lines[i]?.unitCents && l.name === current.lines[i]?.name,
    )
  )
}
