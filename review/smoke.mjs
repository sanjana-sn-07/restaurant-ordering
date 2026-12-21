import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'

// Exercise the panel proxy and actual Worker, including authentication and an HTTP retry.
export async function smoke(url, checkout) {
  const { LINDEN_TOKEN, CAIS_TOKEN } = parseEnv(readFileSync('.dev.vars', 'utf8'))
  const request = async (path, token, body, key) => {
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
    if (key) headers['Idempotency-Key'] = key
    const r = await fetch(url + '/api/' + path, {
      headers,
      method: body ? 'POST' : 'GET',
      body: JSON.stringify(body),
    })
    assert.equal(r.status, 200, path + ' returned HTTP ' + r.status)
    return r.json()
  }
  assert.match(await (await fetch(url)).text(), /<script/)
  for (const [token, id] of [
    [LINDEN_TOKEN, 'linden'],
    [CAIS_TOKEN, 'cais'],
  ]) {
    assert.equal((await request('restaurant', token)).id, id)
    const first = await request('orders', token)
    const last = await request('orders?cursor=' + first.nextCursor, token)
    assert.equal(first.orders.length, 25)
    assert.equal(last.orders.length, 23)
    assert.equal(last.nextCursor, null)
    assert.equal(new Set([...first.orders, ...last.orders].map((o) => o.id)).size, 48)
    const active = await request('orders?status=active', token)
    assert.equal(active.orders.length, id === 'linden' ? 5 : 3)
  }
  console.log('Panel and Worker verified for both restaurants.')
  if (!checkout) return
  const quote = await request('quotes', LINDEN_TOKEN, {
    customerId: '00000001-0000-4000-8000-000000000010',
    mode: 'delivery',
    items: [
      { itemId: '00000001-0000-4000-8000-000000000001', quantity: 2 },
      { itemId: '00000001-0000-4000-8000-000000000002', quantity: 1 },
    ],
  })
  assert.equal(quote.totalCents, 2200)
  const submit = () => request('orders', LINDEN_TOKEN, { quoteId: quote.id }, 'review-retry')
  const order = await submit()
  assert.deepEqual(await submit(), order)
  assert.equal((await request('orders/' + order.id, LINDEN_TOKEN)).events.length, 1)
  assert.equal((await request('orders?limit=100', LINDEN_TOKEN)).orders.length, 49)
  console.log('Checkout verified. Two submissions produced one €22.00 order and one event.')
}
