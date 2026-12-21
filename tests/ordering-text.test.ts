import { afterAll, beforeAll, expect, it } from 'vitest'
import { isolated, uid } from '../scripts/database'
import { createApp } from '../src/index'
import type { Customer, Quote } from '../web/src/api'

const app = createApp({ clock: () => new Date('2026-01-09T19:00:00Z') })
const itemId = uid(1, 1)
let fixture: Awaited<ReturnType<typeof isolated>>

beforeAll(async () => {
  fixture = await isolated()
}, 30000)

afterAll(async () => {
  await fixture?.close()
})

async function request(path: string, method = 'GET', body?: object, key?: string) {
  return app.request(
    '/api/' + path,
    {
      method,
      headers: {
        Authorization: 'Bearer ' + fixture.tokens[0],
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    },
    { DATABASE_URL: fixture.url },
  )
}

async function readJson<T = unknown>(response: Response): Promise<T> {
  expect(response.status).toBe(200)
  return response.json()
}

async function expectInvalidText(response: Response, field: string) {
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ code: 'INVALID_INPUT', details: [{ path: [field] }] })
}

function createQuote(customerId = uid(1, 10)) {
  return request('quotes', 'POST', {
    mode: 'pickup',
    customerId,
    items: [{ itemId, quantity: 1 }],
  })
}

it.each([
  { label: 'NUL', codeUnit: 0x0000 },
  { label: 'unpaired high surrogate', codeUnit: 0xd800 },
  { label: 'unpaired low surrogate', codeUnit: 0xdc00 },
])('rejects $label in persistent text before writing or claiming a retry key', async ({ codeUnit }) => {
  const invalid = 'Before' + String.fromCharCode(codeUnit) + 'after'
  const beforeCustomers = await readJson(await request('customers'))
  await expectInvalidText(await request('customers', 'POST', { name: invalid }), 'name')
  expect(await readJson(await request('customers'))).toEqual(beforeCustomers)

  const beforeMenu = await readJson(await request('menu-items'))
  await expectInvalidText(
    await request('menu-items', 'POST', { name: invalid, priceCents: 100 }),
    'name',
  )
  await expectInvalidText(await request('menu-items/' + itemId, 'PATCH', { name: invalid }), 'name')
  await expectInvalidText(
    await request('menu-items/' + itemId, 'PATCH', { description: invalid }),
    'description',
  )
  expect(await readJson(await request('menu-items'))).toEqual(beforeMenu)

  const { id: quoteId } = await readJson<Quote>(await createQuote())
  const beforeOrders = await readJson(await request('orders'))
  const key = 'invalid-note-' + codeUnit
  await expectInvalidText(await request('orders', 'POST', { quoteId, note: invalid }, key), 'note')
  expect(await readJson(await request('orders'))).toEqual(beforeOrders)
  expect(
    await readJson(await request('orders', 'POST', { quoteId, note: 'By the door' }, key)),
  ).toMatchObject({ quoteId, note: 'By the door' })
})

it('preserves valid Unicode through database writes and reads', async () => {
  const name = 'Zoë 王 🧑🏽‍🍳'
  const menuName = 'Ramen 麺 🍜'
  const description = '豆腐 and mushrooms\nWithout chili.'
  const note = 'Ring once 🔔\nMerci!'
  const customer = await readJson<Customer>(await request('customers', 'POST', { name }))
  expect(await readJson(await request('customers/' + customer.id))).toEqual({
    id: customer.id,
    name,
  })
  expect(
    await readJson(await request('menu-items/' + itemId, 'PATCH', { name: menuName, description })),
  ).toMatchObject({ id: itemId, name: menuName, description })
  expect(await readJson(await request('menu-items'))).toContainEqual(
    expect.objectContaining({ id: itemId, name: menuName, description }),
  )
  const { id: quoteId } = await readJson<Quote>(await createQuote(customer.id))
  const order = await readJson<{ id: string }>(
    await request('orders', 'POST', { quoteId, note }, 'unicode-order'),
  )
  expect(await readJson(await request('orders/' + order.id))).toMatchObject({
    note,
    customerId: customer.id,
    lines: [expect.objectContaining({ name: menuName })],
  })
})
