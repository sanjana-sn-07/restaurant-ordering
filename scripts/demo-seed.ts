import { evaluate, transitions, type Cart } from '../src/policy'
import type { Action, Settings, State, events, items, orders, quotes } from '../src/schema'

export const uid = (r: number, n: number) => `0000000${r}-0000-4000-8000-${String(n).padStart(12, '0')}`

const lindenMenu = [
  ['Roast squash bowl', 900],
  ['Mint lemonade', 200],
  ['Pear tart', 650],
  ['Garden soup', 450],
  ['Wild mushroom risotto', 1450],
  ['Grilled trout', 1790],
  ['Herb potatoes', 490],
  ['Apple spritzer', 325],
  ['Chocolate mousse', 550],
] as const
const caisMenu = [
  ['Miso ramen', 1200],
  ['Iced tea', 200],
  ['Sesame noodles', 650],
  ['Gyoza', 450],
  ['Spicy tofu udon', 1150],
  ['Chicken soba', 1325],
  ['Edamame', 375],
  ['Yuzu soda', 350],
  ['Black sesame pudding', 495],
] as const

// The API examples use stable menu IDs. Tests also rely on stable customer IDs.
export function seedCatalog(restaurantId: string, r: number, demo: boolean) {
  const dishes = r === 1 ? lindenMenu : caisMenu
  const names =
    r === 1
      ? [
          'Sam Adler',
          'Robin Becker',
          'Noor Malik',
          'Lena Weber',
          'Emil Fischer',
          'Ava Klein',
          'Maya Silva',
          'Jonas Wolf',
          'Mina Park',
          'Lea Meyer',
        ]
      : [
          'Inês Costa',
          'Noah Rocha',
          'João Lima',
          'Sofia Reis',
          'Amir Delgado',
          'Rita Lopes',
          'Hana Sato',
          'Marco Alves',
          'Sara Cruz',
          'Tiago Pinto',
        ]
  const menu: (typeof items.$inferSelect)[] = dishes
    .slice(0, demo ? dishes.length : 4)
    .map(([name, priceCents], i) => ({
      restaurantId,
      id: uid(r, i + 1),
      name,
      priceCents,
      available: i !== 3,
      description: i === 3 ? 'Sold out for the day' : '',
    }))
  const patrons = (demo ? names : ['Sam', 'Robin', 'Noor']).map((name, i) => ({
    restaurantId,
    id: uid(r, i + 10),
    name,
  }))
  return { menu, patrons }
}

const minute = 60_000
const day = 24 * 60 * minute
const demoCount = 48

type Ticket = { age: number; mode: Cart['mode']; status: State }
type Event = typeof events.$inferSelect

// The first tickets are in progress at the reference time. The age is in minutes.
const lindenQueue: Ticket[] = [
  { age: 1, mode: 'delivery', status: 'pending' },
  { age: 3, mode: 'pickup', status: 'accepted' },
  { age: 8, mode: 'delivery', status: 'preparing' },
  { age: 15, mode: 'pickup', status: 'ready' },
  { age: 22, mode: 'delivery', status: 'dispatched' },
]
const caisQueue: Ticket[] = [
  { age: 2, mode: 'pickup', status: 'accepted' },
  { age: 10, mode: 'pickup', status: 'preparing' },
  { age: 21, mode: 'pickup', status: 'ready' },
]

function timeline(
  s: Settings,
  id: string,
  mode: Cart['mode'],
  at: number,
  target: State,
  pick: (limit: number) => number,
) {
  const first: State = s.autoAccept ? 'accepted' : 'pending'
  const history: Event[] = [
    {
      orderId: id,
      restaurantId: s.restaurantId,
      version: 1,
      action: 'create',
      previous: null,
      status: first,
      actor: 'demo:checkout',
      occurredAt: new Date(at).toISOString(),
    },
  ]
  function advance(action: Action, elapsed: number) {
    const previous = history.at(-1)!.status
    const status = transitions({ status: previous, mode })[action]
    if (!status) throw Error(`Invalid demo action ${action} from ${previous}`)
    history.push({
      orderId: id,
      restaurantId: s.restaurantId,
      version: history.length + 1,
      action,
      previous,
      status,
      actor: 'demo:operator',
      occurredAt: new Date(at + elapsed * minute).toISOString(),
    })
  }
  if (target === first) return history
  if (target === 'rejected') {
    advance('reject', 1 + pick(3))
    return history
  }
  if (!s.autoAccept) advance('accept', 1 + pick(2))
  if (target === 'accepted') return history
  if (target === 'cancelled') {
    advance('cancel', 3 + pick(3))
    return history
  }
  advance('start', 3 + pick(3))
  if (target === 'preparing') return history
  advance('ready', s.prepMinutes - 2 + pick(3))
  if (target === 'ready') return history
  if (mode === 'delivery') advance('dispatch', s.prepMinutes + 1 + pick(4))
  if (target === 'dispatched') return history
  const travel = mode === 'delivery' ? 14 + pick(15) : 1 + pick(6)
  advance(target === 'failed' ? 'fail' : 'complete', s.prepMinutes + travel)
  return history
}

export function demoOrders(
  s: Settings,
  r: number,
  catalog: ReturnType<typeof seedCatalog>,
  anchor: Date,
) {
  const snapshots: (typeof quotes.$inferSelect)[] = []
  const tickets: (typeof orders.$inferInsert)[] = []
  const history: Event[] = []
  const { menu, patrons } = catalog
  const now = Math.floor(anchor.getTime() / minute) * minute
  // A small per-venue generator keeps baskets and service times repeatable on every fresh install.
  let seed = r * 7919
  function pick(limit: number) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return Math.floor((seed / 2 ** 32) * limit)
  }
  const pickupNotes = [
    '',
    'I’ll bring my own bag.',
    'No cutlery, thanks.',
    'Please label the bag with my name.',
  ]
  const deliveryNotes = [
    '',
    'Please ring the bell.',
    'Use the courtyard entrance.',
    'Leave at the reception desk.',
  ]
  // Keep the first sample addressable for the quick start. Rotate the remaining
  // customer order so adjacent service days do not repeat the same guest list.
  const customerIds = patrons.map(({ id }) => id)
  function nextCustomer(index: number) {
    if (index && index % customerIds.length === 0) {
      for (let i = customerIds.length - 1; i > 0; i--) {
        const other = pick(i + 1)
        const current = customerIds[i]
        customerIds[i] = customerIds[other]
        customerIds[other] = current
      }
    }
    return customerIds[index % customerIds.length]
  }
  function add(at: number, mode: Cart['mode'], status: State) {
    const i = tickets.length
    const main = [1, 5, 6][pick(3)]
    const basket = [{ itemId: uid(r, main), quantity: 1 + pick(2) }]
    if (mode === 'delivery' || pick(3) > 0) basket.push({ itemId: uid(r, pick(2) ? 7 : 3), quantity: 1 })
    if (pick(3) > 0) basket.push({ itemId: uid(r, pick(2) ? 2 : 8), quantity: basket[0].quantity })
    if (pick(4) === 0 || (mode === 'delivery' && main === 1))
      basket.push({ itemId: uid(r, 9), quantity: 1 })
    const { price, facts } = evaluate(s, menu, mode, basket, new Date(at))
    if (facts.blockers.some((b) => b.code === 'OUTSIDE_HOURS')) return
    if (facts.blockers.length) throw Error('Ineligible demo basket: ' + facts.blockers[0].code)
    const quote = {
      restaurantId: s.restaurantId,
      id: uid(r, 200 + i),
      customerId: nextCustomer(i),
      mode,
      ...price,
    }
    const id = uid(r, 100 - i)
    const steps = timeline(s, id, mode, at, status, pick)
    const notes = mode === 'delivery' ? deliveryNotes : pickupNotes
    snapshots.push(quote)
    tickets.push({
      ...quote,
      id,
      quoteId: quote.id,
      version: steps.length,
      status,
      note: i === 0 ? notes[1] : pick(3) === 0 ? notes[pick(notes.length)] : '',
    })
    history.push(...steps)
  }

  for (const ticket of r === 1 ? lindenQueue : caisQueue) {
    add(now - ticket.age * minute, ticket.mode, ticket.status)
  }
  // Sample lunch and evening windows in UTC. The same local-time checks as checkout skip closed days.
  const slots =
    r === 1
      ? [1150, 1110, 1070, 1030, 810, 750, 690, 640]
      : [1410, 1350, 1290, 1240, 1200, 1160, 1120, 1080]
  const midnight = Math.floor(now / day) * day
  for (let d = 0; d < 14 && tickets.length < demoCount; d++) {
    for (const slot of slots) {
      const at = midnight - d * day + (slot + pick(28)) * minute
      if (at > now - 60 * minute) continue
      const i = tickets.length
      const mode = s.deliveryEnabled && (i % 19 === 12 || pick(2) === 0) ? 'delivery' : 'pickup'
      let status: State = 'completed'
      if (i % 11 === 6) status = 'cancelled'
      else if (!s.autoAccept && i % 17 === 8) status = 'rejected'
      else if (mode === 'delivery' && i % 19 === 12) status = 'failed'
      add(at, mode, status)
      if (tickets.length === demoCount) break
    }
  }
  if (tickets.length !== demoCount) throw Error('Insufficient eligible demo order times.')
  return { snapshots, tickets, history }
}
