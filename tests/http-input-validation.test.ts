import { afterAll, beforeAll, expect, it } from 'vitest'
import { isolated, uid } from '../scripts/database'
import { createApp } from '../src/index'
import { customers } from '../src/schema'

const app = createApp({ clock: () => new Date('2026-01-09T19:00:00Z') })
let fixture: Awaited<ReturnType<typeof isolated>>

beforeAll(async () => {
  fixture = await isolated()
}, 30000)

afterAll(async () => {
  await fixture?.close()
})

function request(path: string, body?: string | Uint8Array<ArrayBuffer>) {
  return app.request(
    '/api/' + path,
    {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + fixture.tokens[0],
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body,
    },
    { DATABASE_URL: fixture.url },
  )
}

it('rejects a malformed UTF-8 JSON body before storing a customer', async () => {
  const before = await (await request('customers')).json()
  const body = new TextEncoder().encode('{"name":"X"}')
  body[body.indexOf('X'.charCodeAt(0))] = 0xff

  const response = await request('customers', body)

  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ code: 'INVALID_JSON' })
  expect(await (await request('customers')).json()).toEqual(before)
})

it('preserves valid UTF-8, including an explicitly supplied replacement character', async () => {
  const name = 'Zoë 王 🍜 �'
  const body = new TextEncoder().encode(JSON.stringify({ name }))
  const response = await request('customers', body)

  expect(response.status).toBe(200)
  const customer = (await response.json()) as { id: string; name: string }
  expect(customer.name).toBe(name)
  expect(await (await request('customers/' + customer.id)).json()).toEqual(customer)
})

it.each([
  ['two different customers', 'customerId=' + uid(1, 11)],
  ['the same customer repeated', 'customerId=' + uid(1, 10)],
  ['a percent-encoded repeat of the key', '%63ustomerId=' + uid(1, 11)],
])('rejects an order filter with %s', async (_scenario, secondParameter) => {
  const response = await request('orders?customerId=' + uid(1, 10) + '&' + secondParameter)

  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ code: 'INVALID_INPUT' })
})

it('answers a body over 32 KB, a submission without a retry key and an unknown route as problems', async () => {
  const before = await fixture.db.select().from(customers)
  const large = await request('customers', JSON.stringify({ name: 'x'.repeat(40_000) }))
  expect([large.status, await large.json()]).toMatchObject([413, { code: 'TOO_LARGE' }])
  expect(await fixture.db.select().from(customers)).toEqual(before)

  const keyless = await request('orders', JSON.stringify({ quoteId: uid(1, 20) }))
  expect([keyless.status, await keyless.json()]).toMatchObject([
    400,
    { code: 'INVALID_INPUT', details: [{ path: ['Idempotency-Key'] }] },
  ])

  const unknown = await request('refunds')
  expect([unknown.status, await unknown.json()]).toMatchObject([404, { code: 'NOT_FOUND' }])
})
