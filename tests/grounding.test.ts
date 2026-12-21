// The evidence checks on their own: what a model call keeps, and why it is refused.
import { expect, it } from 'vitest'
import { checkAction, evidence, requested } from '../src/grounding'
import type { Patch, Schedule, Settings } from '../src/schema'
import { describe } from '../src/wording'

const daily = { open: '11:00', close: '22:00' }
const current: Settings = {
  restaurantId: 'linden',
  version: 1,
  acceptingOrders: true,
  pickupEnabled: true,
  deliveryEnabled: true,
  timezone: 'Europe/Berlin',
  hours: Array.from({ length: 7 }, () => daily),
  prepMinutes: 15,
  pickupMinimumCents: 500,
  deliveryMinimumCents: 1500,
  deliveryFeeCents: 200,
  autoAccept: false,
  autoRejectAfterMinutes: 0,
}
// The week with some days replaced, Monday being day 0.
const week = (days: number[], window: Schedule[number]): Patch => ({
  hours: current.hours.map((usual, day) => (days.includes(day) ? window : usual)),
})
const closes = (at: (day: number) => string): Patch => ({
  hours: current.hours.map((_, day) => ({ ...daily, close: at(day) })),
})
const check = (message: string, patch: Patch, earlier?: string[], settings = current) =>
  requested(patch, settings, evidence(message, earlier)).asked

it('keeps only what the operator asked for and names what it drops as unmentioned', () => {
  const pricing = 'Set the delivery minimum to €20 and the fee to €3.50. Leave pickup unchanged.'
  const wanted = { deliveryMinimumCents: 2000, deliveryFeeCents: 350 }
  const added = { pickupMinimumCents: 2000, pickupEnabled: false, prepMinutes: 30, autoAccept: true }
  // The operator asked to keep pickup, so only the other two additions are worth a remark.
  expect(requested({ ...wanted, ...added }, current, evidence(pricing))).toEqual({
    asked: wanted,
    omitted: ['preparation time', 'auto-accept'],
    missing: [],
  })
  // A value that already holds is no change and earns no remark. Alone, it leaves nothing to propose.
  const echoed = { ...wanted, prepMinutes: 15, pickupMinimumCents: 500 }
  expect(requested(echoed, current, evidence(pricing))).toEqual({
    asked: wanted,
    omitted: [],
    missing: [],
  })
  expect(() => check('Set the delivery minimum to €15', { deliveryMinimumCents: 1500 })).toThrow(
    'Nothing to change: the delivery minimum is already €15.00.',
  )
  // The refusal states what holds, so it is true even where the model got the direction wrong.
  expect(() => check('Turn off delivery', { deliveryEnabled: true })).toThrow(
    'Nothing to change: delivery is already on.',
  )
})

it.each<[string, Patch, string[], string[]?]>([
  [
    'Set the delivery minimum to €20 and the fee to €3.50.',
    { deliveryFeeCents: 350 },
    ['the delivery minimum'],
  ],
  ['Close on Mondays and raise the fee by €1.', week([0], null), ['the delivery fee']],
  ['Close on weekends and set the fee to €3.', { deliveryFeeCents: 300 }, ['opening hours']],
  ['Open from 9 to 5 and set the fee to €3.', { deliveryFeeCents: 300 }, ['opening hours']],
  ['Set prep time to 30 minutes and turn off delivery.', { prepMinutes: 30 }, ['delivery']],
  ['Enable auto-accept and set the fee to €3.', { deliveryFeeCents: 300 }, ['auto-accept']],
  ['Delivery', { deliveryMinimumCents: 1200 }, [], ['Set the minimum to twelve.']],
  ['Pause delivery', { deliveryEnabled: false }, []],
  ['Pause delivery and set the fee to €3.', { deliveryFeeCents: 300 }, []],
  ['Set the fee to €3 and review pickup.', { deliveryFeeCents: 300 }, []],
  ['Leave pickup unchanged and set the fee to €3.', { deliveryFeeCents: 300 }, []],
  ['Pause ordering but keep the fee at €2.50.', { acceptingOrders: false }, []],
  [
    'Pause ordering and set the fee to €3. Actually leave the fee alone.',
    { acceptingOrders: false },
    [],
  ],
  ['Set prep time to 30 minutes and update the fee.', { prepMinutes: 30 }, []],
  ['Pause ordering and raise the fee from €2 to €3.', { acceptingOrders: false }, []],
  ['Raise the fee from €2 to €3.', { deliveryFeeCents: 300 }, []],
  ['Set the fee to €3.', { deliveryFeeCents: 300 }, [], ['Set the pickup minimum to €10.']],
])(
  'only flags settings with a separate value in the current request: %s',
  (message, patch, missing, earlier) => {
    const result = requested(patch, current, evidence(message, earlier))
    expect(result.asked).toEqual(patch)
    expect(result.missing).toEqual(missing)
  },
)

it.each<[string, Patch, Patch]>([
  [
    'Raise the delivery fee to €3 but keep the delivery minimum as it is.',
    { deliveryFeeCents: 300, deliveryMinimumCents: 300 },
    { deliveryFeeCents: 300 },
  ],
  ['Set both minimums to €12', { pickupMinimumCents: 1200, deliveryMinimumCents: 1200 }, {}],
  // Amounts: a target, a difference from the current value, cents and words.
  ['Raise the delivery fee by €1', { deliveryFeeCents: 300 }, {}],
  ['Make the delivery fee 50 cents cheaper', { deliveryFeeCents: 150 }, {}],
  ['Take 50 cents off the delivery fee', { deliveryFeeCents: 150 }, {}],
  ['Delivery should be free', { deliveryFeeCents: 0 }, {}],
  ['Customers should pay €4 for delivery', { deliveryFeeCents: 400 }, {}],
  ['Delivery orders must be at least €20', { deliveryMinimumCents: 2000 }, {}],
  ['Add five minutes to the prep time', { prepMinutes: 20 }, {}],
  ['Prep time should be half an hour', { prepMinutes: 30 }, {}],
  ['Set the prep time to twenty-five minutes', { prepMinutes: 25 }, {}],
  ['Reject unaccepted orders automatically after 10 minutes', { autoRejectAfterMinutes: 10 }, {}],
  ['Reject orders that nobody accepts within 15 minutes', { autoRejectAfterMinutes: 15 }, {}],
  // "In 10 minutes" and "for 10 minutes" are the values here, not a delay or a period. Nor do
  // "as soon as possible" and "at once" postpone anything.
  ['Reject orders that are not accepted in 10 minutes', { autoRejectAfterMinutes: 10 }, {}],
  ['Reject orders that have been pending for 10 minutes', { autoRejectAfterMinutes: 10 }, {}],
  ['Orders should be ready in 25 minutes', { prepMinutes: 25 }, {}],
  ['Turn off delivery as soon as possible', { deliveryEnabled: false }, {}],
  ['Pause ordering at once', { acceptingOrders: false }, {}],
  // An automatic rule is worded with its condition.
  [
    'Reject orders automatically if nobody accepts them within 10 minutes',
    { autoRejectAfterMinutes: 10 },
    {},
  ],
  ['Accept orders automatically when they come in', { autoAccept: true }, {}],
  // Switches follow the direction the operator gave.
  ['Pause ordering', { acceptingOrders: false }, {}],
  ['Put ordering on hold', { acceptingOrders: false }, {}],
  ['Stop taking delivery orders', { deliveryEnabled: false }, {}],
  ['No more delivery', { deliveryEnabled: false }, {}],
  ['Turn on auto-accept', { autoAccept: true }, {}],
  ['Accept orders automatically', { autoAccept: true }, {}],
  ['Switch the time zone to Lisbon', { timezone: 'Europe/Lisbon' }, {}],
  // The last clause about a setting decides whether to keep it, and "as it is" keeps something
  // only at the end of a clause.
  ['Delivery orders keep arriving late, turn off delivery', { deliveryEnabled: false }, {}],
  ['Pause ordering as it is too busy', { acceptingOrders: false }, {}],
  // Hours: only the weekdays and times the operator named.
  [
    'Close at 23:00 on Fridays',
    week([0, 1, 2, 3, 4], { open: '11:00', close: '23:00' }),
    week([4], { open: '11:00', close: '23:00' }),
  ],
  ['Open at 9 on weekends', week([5, 6], { open: '09:00', close: '22:00' }), {}],
  ['Set the hours for weekends to 10:00 to 20:00', week([5, 6], { open: '10:00', close: '20:00' }), {}],
  // One time sets one side. A closing time the model made up is dropped.
  [
    'Open at 10:00 on Saturdays and Sundays',
    week([5, 6], { open: '10:00', close: '24:00' }),
    week([5, 6], { open: '10:00', close: '22:00' }),
  ],
  [
    'Stay open until midnight every day',
    week([0, 1, 2, 3, 4, 5, 6], { open: '11:00', close: '24:00' }),
    {},
  ],
  ['We are closed on Mondays from now on', week([0], null), {}],
  ['We are closing later on Fridays, at 23:00', week([4], { open: '11:00', close: '23:00' }), {}],
  // A weekday the operator excepts or asks to keep stays as it is.
  [
    'Close at 20:00 every day except Sunday',
    week([0, 1, 2, 3, 4, 5, 6], { open: '11:00', close: '20:00' }),
    week([0, 1, 2, 3, 4, 5], { open: '11:00', close: '20:00' }),
  ],
  [
    'Open at 10:00 every day but Monday',
    week([0, 1, 2, 3, 4, 5, 6], { open: '10:00', close: '22:00' }),
    week([1, 2, 3, 4, 5, 6], { open: '10:00', close: '22:00' }),
  ],
  // The exception ends with its sentence, and a weekday with a time of its own is not one.
  [
    'Close at 20:00 on weekdays except Friday\nClose at 18:00 on Sundays',
    closes((day) => (day === 6 ? '18:00' : day < 5 ? '20:00' : '22:00')),
    closes((day) => (day === 6 ? '18:00' : day < 4 ? '20:00' : '22:00')),
  ],
  ['Close at 20:00 every day, but Sunday at 18:00', closes((day) => (day < 6 ? '20:00' : '18:00')), {}],
  ['Close on Sundays and Mondays', week([0, 6], null), {}],
  [
    'Starting today, close at 20:00 every day but keep Saturdays and Sundays as they are',
    week([0, 1, 2, 3, 4, 5, 6], { open: '11:00', close: '20:00' }),
    week([0, 1, 2, 3, 4], { open: '11:00', close: '20:00' }),
  ],
])('%s', (message, proposed, kept) => {
  expect(check(message, proposed)).toEqual(Object.keys(kept).length ? kept : proposed)
})

const fromMonday = (...windows: [open: string, close: string][]): Patch => ({
  hours: [...windows.map(([open, close]) => ({ open, close })), ...current.hours.slice(windows.length)],
})

it.each<[string, Patch, Patch]>([
  [
    'Close at 20:00 on Mondays and at 18:00 on Sundays',
    closes((d) => (d === 0 ? '20:00' : d === 6 ? '18:00' : daily.close)),
    closes((d) => (d === 0 ? '18:00' : d === 6 ? '20:00' : daily.close)),
  ],
  [
    'On weekdays close at 21:00, on weekends at 23:00',
    closes((d) => (d < 5 ? '21:00' : '23:00')),
    closes((d) => (d < 5 ? '23:00' : '21:00')),
  ],
  [
    'Close at 19:00 on Monday and Tuesday at 20:00',
    closes((d) => ['19:00', '20:00'][d] ?? daily.close),
    closes((d) => ['20:00', '19:00'][d] ?? daily.close),
  ],
  [
    'Mondays: 12:00 to 20:00. Tuesdays: 10:00 to 18:00.',
    fromMonday(['12:00', '20:00'], ['10:00', '18:00']),
    fromMonday(['10:00', '18:00'], ['12:00', '20:00']),
  ],
  [
    'Close at 21:30 Monday to Thursday, and at 23:00 on Friday and Saturday',
    closes((d) => (d < 4 ? '21:30' : d < 6 ? '23:00' : daily.close)),
    closes((d) => (d < 4 ? '23:00' : d < 6 ? '21:30' : daily.close)),
  ],
])('accepts the stated hours and refuses swapped times: %s', (message, right, swapped) => {
  expect(check(message, right)).toEqual(right)
  expect(() => check(message, swapped)).toThrow(/does not give .* for/)
})

it.each<[string, Patch]>([
  ['Close at 20:00.', week([6], { ...daily, close: '20:00' })],
  ['Close at 20:00.', closes(() => '20:00')],
  ['Close at 20:00 every other day.', closes(() => '20:00')],
  ['Open at 10.', week([0, 1, 2, 3, 4, 5, 6], { ...daily, open: '10:00' })],
])('asks which days instead of guessing (%#): %s', (message, proposed) => {
  expect(() => check(message, proposed)).toThrow(/which days.*weekdays.*every day/)
})

it.each<[string, Patch]>([
  ['On Sundays only', week([6], { ...daily, close: '20:00' })],
  ['Every day.', closes(() => '20:00')],
])('uses the time from the previous request after the operator answers: %s', (answer, proposed) => {
  expect(check(answer, proposed, ['Close at 20:00'])).toEqual(proposed)
})

it.each<[string, Patch]>([
  ['Close at 20:00 every day', closes(() => '20:00')],
  ['Close at 20:00 every single day', closes(() => '20:00')],
  ['Close at 20:00 all 7 days', closes(() => '20:00')],
  ['Close at 20:00 seven days a week', closes(() => '20:00')],
  [
    'Close at 18:15 on Monday and at 20:30 on all other days.',
    closes((d) => (d === 0 ? '18:15' : '20:30')),
  ],
  [
    'From Monday to Thursday close at 21:30, Friday and Saturday at 23:00',
    closes((d) => (d < 4 ? '21:30' : d < 6 ? '23:00' : daily.close)),
  ],
  [
    'On Mondays and Tuesdays close at 20:00, and on Sundays at 18:00',
    closes((d) => (d < 2 ? '20:00' : d === 6 ? '18:00' : daily.close)),
  ],
  [
    'Mondays and Tuesdays: 12:00 to 20:00. Wednesdays: 10:00 to 18:00.',
    fromMonday(['12:00', '20:00'], ['12:00', '20:00'], ['10:00', '18:00']),
  ],
  [
    'Close at 9pm on weekdays and 11pm on Fridays and Saturdays',
    closes((d) => (d < 4 ? '21:00' : d < 6 ? '23:00' : daily.close)),
  ],
  [
    'Open at 9 on Monday and Tuesday, 10 on Wednesday',
    fromMonday(['09:00', '22:00'], ['09:00', '22:00'], ['10:00', '22:00']),
  ],
  ['Sundays open at noon and close at 8pm', week([6], { open: '12:00', close: '20:00' })],
  [
    'Change Saturday. We open at 10 and close at midnight.',
    week([5], { open: '10:00', close: '24:00' }),
  ],
  [
    'Open on Monday and Tuesday at 08:30, and close on Monday at 18:30.',
    fromMonday(['08:30', '18:30'], ['08:30', '22:00']),
  ],
  [
    'Open at 08:30 on Mondays and Tuesdays, and close at 18:30 on Tuesdays.',
    fromMonday(['08:30', '22:00'], ['08:30', '18:30']),
  ],
  [
    'Open at 09:00 on Monday and Tuesday. Close at 20:00 on Monday, Tuesday and Wednesday.',
    fromMonday(['09:00', '20:00'], ['09:00', '20:00'], ['11:00', '20:00']),
  ],
  [
    'Open at 09:00 on Monday and Tuesday. On Monday, Tuesday and Wednesday close at 20:00.',
    fromMonday(['09:00', '20:00'], ['09:00', '20:00'], ['11:00', '20:00']),
  ],
  [
    'Open at 09:00 on Monday and Wednesday. Close at 20:00 on Monday, Tuesday, and Wednesday.',
    fromMonday(['09:00', '20:00'], ['11:00', '20:00'], ['09:00', '20:00']),
  ],
])('keeps the full schedule for shared or separately stated times: %s', (message, proposed) => {
  expect(check(message, proposed)).toEqual(proposed)
})

it.each<[string, Patch, RegExp]>([
  ['Close at 20:00 all 7 days', closes(() => '19:00'), /does not give 19:00/],
  ['Set the minimum to €20', { deliveryMinimumCents: 2000 }, /pickup or delivery/],
  // Also when the model's reading happens to match the current value: the operator may mean pickup.
  ['Set the minimum to €15', { deliveryMinimumCents: 1500 }, /pickup or delivery/],
  ['Set the delivery fee to €3.50', { deliveryFeeCents: 500 }, /gives €3.50 .* not €5.00/],
  ['Raise the delivery fee by €1', { deliveryFeeCents: 100 }, /gives €3.00/],
  ['Take 50 cents off the delivery fee', { deliveryFeeCents: 50 }, /gives €1.50/],
  ['Make the delivery fee a bit higher', { deliveryFeeCents: 350 }, /does not give a value/],
  ['Increase the prep time by 20%', { prepMinutes: 18 }, /does not give a value/],
  ['Take 10% off the delivery fee', { deliveryFeeCents: 180 }, /does not give a value/],
  // An amount belongs to the setting it was written for, so the model may not swap two of them.
  [
    'Set the delivery minimum to €20 and the fee to €3.50',
    { deliveryMinimumCents: 350, deliveryFeeCents: 2000 },
    /gives €20.00 for the delivery minimum, not €3.50/,
  ],
  // Nor does a minimum written for one service stand for the other, however pickup is excluded.
  [
    'Set the delivery minimum to €20 and the fee to €3.50. No changes to pickup.',
    { pickupMinimumCents: 2000 },
    /does not ask to change the pickup minimum/,
  ],
  [
    'Set the delivery minimum to €20. Pickup must not be changed.',
    { pickupEnabled: false },
    /keep pickup/,
  ],
  ['Resume ordering', { acceptingOrders: false }, /turn order intake on, not off/],
  ['Stop taking delivery orders', { acceptingOrders: false }, /does not ask to change order intake/],
  ['Turn off delivery', { pickupEnabled: false }, /does not ask to change pickup/],
  ['Set the delivery fee to €3', { deliveryEnabled: false }, /does not ask to change delivery\./],
  ['Delivery orders must cost at least €20', { deliveryFeeCents: 2000 }, /change the delivery fee/],
  ['Switch the time zone to Lisbon', { timezone: 'Europe/Madrid' }, /does not name the time zone/],
  [
    'Close at 23:00 on Fridays',
    week([4], { open: '11:00', close: '23:30' }),
    /does not give 23:30 for Friday/,
  ],
  [
    'Close at 23:00 on Fridays',
    week([5], { open: '11:00', close: '23:00' }),
    /is about Friday, and this would change other weekdays/,
  ],
  [
    'Open from 10 to 8 on Saturdays',
    week([5], { open: '10:00', close: '21:00' }),
    /does not give 21:00 for Saturday/,
  ],
  ['Open later on Mondays', week([0], null), /does not ask to close on Monday/],
  // A closing time is not a closed day, and closing one day does not close another.
  ['Close at 20:00 on Sundays', week([6], null), /does not ask to close on Sunday/],
  ['Close early on Sundays', week([6], null), /does not ask to close on Sunday/],
  ['We need to close sooner. Close at 20:00 on Sundays', week([6], null), /close on Sunday/],
  ['Close on Mondays and open at 10 on Tuesdays', week([1], null), /close on Tuesday/],
  // A change to a weekday the request excepts or keeps is refused with what the request covers.
  [
    'Close at 20:00 every day except Sunday',
    week([6], { open: '11:00', close: '20:00' }),
    /is about Monday, Tuesday, Wednesday, Thursday, Friday, Saturday, and this would change other/,
  ],
  [
    'Close at 20:00 every day but keep Sunday as it is',
    week([6], { open: '11:00', close: '20:00' }),
    /asks to keep the weekdays this would change/,
  ],
  // A confirmed change applies at once. In a change to anything but the opening hours, a weekday
  // or a time of day is a delay too, whatever else the model adds to the call.
  ['Pause ordering tomorrow', { acceptingOrders: false }, /later time/],
  ['Set the prep time to 20 minutes in 10 minutes', { prepMinutes: 20 }, /later time/],
  ['Disable delivery if the driver is late', { deliveryEnabled: false }, /sets a condition/],
  // Only the sentence that words an automatic rule may hold a condition, and only for that rule.
  [
    'Pause ordering if it rains. Accept orders automatically.',
    { acceptingOrders: false, autoAccept: true },
    /sets a condition/,
  ],
  ['Pause ordering when we auto-reject an order', { acceptingOrders: false }, /sets a condition/],
  ['Turn off delivery on Sundays', { deliveryEnabled: false }, /later time/],
  ['Pause ordering at 10pm', { acceptingOrders: false }, /later time/],
  [
    'Set the prep time to 30 minutes on Fridays at 18:00',
    { prepMinutes: 30, ...week([4], { open: '18:00', close: '22:00' }) },
    /later time/,
  ],
  // It also stays, so a change for one day or a limited period is refused.
  ['Pause ordering for 30 minutes', { acceptingOrders: false }, /limits the change/],
  ['Pause ordering for the rest of the week', { acceptingOrders: false }, /limits the change/],
  ['Turn off delivery tonight', { deliveryEnabled: false }, /limits the change/],
  ['Close for the day', week([4], null), /limits the change/],
  ['Close this Sunday', week([6], null), /limits the change/],
  // A question is not an instruction.
  ['Should we raise the delivery fee to €5?', { deliveryFeeCents: 500 }, /is a question/],
  ['Would it be a good idea to turn off delivery?', { deliveryEnabled: false }, /is a question/],
])('refuses “%s”', (message, proposed, reason) => {
  expect(() => check(message, proposed)).toThrow(reason)
})

it('reads a short answer together with the request before it', () => {
  const minimum = ['Set the minimum to €20']
  expect(check('Delivery', { deliveryMinimumCents: 2000 }, minimum)).toEqual({
    deliveryMinimumCents: 2000,
  })
  expect(() => check('Delivery', { deliveryMinimumCents: 2000 })).toThrow(/does not ask to change/)
  // A new amount replaces the one it follows, and a complete request takes no value from the last one.
  const fee = ['Set the delivery fee to €3']
  expect(check('Make it €4 instead', { deliveryFeeCents: 400 }, fee)).toEqual({ deliveryFeeCents: 400 })
  expect(() => check('Set the pickup minimum to €10', { deliveryMinimumCents: 1000 }, fee)).toThrow(
    /does not ask to change the delivery minimum/,
  )
  // Nor does it give its value or direction to a setting that only the last one named.
  const pickup = 'Set the pickup minimum to €10'
  expect(() => check(pickup, { deliveryFeeCents: 1000 }, ['Update the fee'])).toThrow(
    /does not give a value for the delivery fee/,
  )
  expect(() => check('Turn delivery off', { acceptingOrders: false }, ['Is ordering on?'])).toThrow(
    /turn order intake on, not off/,
  )
  const offered = ['Why is delivery failing?', 'Delivery is disabled. Do you want to enable it?']
  const disabled = { ...current, deliveryEnabled: false }
  const enable = (earlier: string[]) => check('Yes please', { deliveryEnabled: true }, earlier, disabled)
  expect(enable(offered)).toEqual({ deliveryEnabled: true })
  // Without the offer, "yes" gives no direction.
  expect(() => enable(offered.slice(0, 1))).toThrow(/on or off/)
  expect(check('Mondays', week([0], null), ['Close one day a week'])).toEqual(week([0], null))
  // A weekday in the answer does not turn a closing time into a closed day.
  const closing = ['Close at 20:00']
  expect(() => check('On Sundays only', week([6], null), closing)).toThrow(/close on Sunday/)
  expect(check('On Sundays only', week([6], { open: '24:00', close: '20:00' }), closing)).toEqual(
    week([6], { open: '11:00', close: '20:00' }),
  )
  // "Tonight" in the question before it does not date a change to the weekly hours.
  const friday = week([4], { open: '11:00', close: '23:00' })
  expect(check('Close at 23:00 on Fridays', friday, ["Why can't anyone order tonight?"])).toEqual(friday)
})

const [first, second] = ['00000001-0000-4000-8000-000000000100', '00000001-0000-4000-8000-000000000101']
it.each([
  ['Cancel order 17', 'cancel', true],
  ['Please mark it as ready', 'ready', true],
  ['The customer picked it up', 'complete', true],
  ['Show me order 17', 'cancel', false],
  ['Do not cancel order 17', 'cancel', false],
  ['Accept it', 'reject', false],
  ['Cancel it when the kitchen closes', 'cancel', false],
  ['Shall I cancel order 17?', 'cancel', false],
  ['Is order 17 ready?', 'ready', false],
  // A reason may name a time of day: the action still applies now.
  ['Order 17 was picked up at 19:30, complete it', 'complete', true],
  ['Send order 17 out', 'dispatch', true],
  [`Order ${first} is ready, send it out`, 'dispatch', true],
  // Among several orders each takes the action written next to it, and a list of orders shares one.
  [`Accept ${first} and cancel ${second}`, 'accept', true],
  [`Accept ${first} and cancel ${second}`, 'cancel', false],
  [`Accept orders ${second} and ${first}`, 'accept', true],
] as const)('an order action for “%s”: %s is allowed: %s', (message, action, allowed) => {
  const attempt = () => checkAction(action, first, evidence(message))
  if (allowed) expect(attempt).not.toThrow()
  else expect(attempt).toThrow(/Not proposed/)
})

it('takes an order action from the message before only when this one names none', () => {
  const earlier = [`Cancel order ${first}`]
  expect(() => checkAction('cancel', first, evidence('Yes', earlier))).not.toThrow()
  expect(() => checkAction('cancel', first, evidence('Do not cancel it', earlier))).toThrow(
    /does not ask for the order action "cancel"/,
  )
  expect(() => checkAction('cancel', second, evidence(`Accept order ${second}`, earlier))).toThrow(
    /asks for "accept"/,
  )
})

it('describes a proposal by the values that change', () => {
  const { hours } = week([4], { open: '11:00', close: '23:00' })
  expect(describe({ kind: 'settings', patch: { hours, deliveryFeeCents: 350 } }, current)).toBe(
    'Friday 11:00–22:00 → 11:00–23:00; the delivery fee €2.00 → €3.50',
  )
})
