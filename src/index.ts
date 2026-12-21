import { OpenAPIHono, z } from '@hono/zod-openapi'
import { bodyLimit } from 'hono/body-limit'
import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import { eq } from 'drizzle-orm'
import { restaurants } from './schema'
import {
  id,
  settingsView,
  settingsInput,
  restaurantView,
  proposalView,
  orderQuery,
  orderPage,
  quoteInput,
  quoteView,
  orderView,
  detailView,
  submitInput,
  actionInput,
  customerInput,
  customerView,
  itemView,
  itemInput,
  itemPatch,
  chatInput,
  chatView,
  demoClock,
  problem,
  Problem,
  type Clock,
} from './policy'
import * as service from './service'
import { assist } from './assistant'
import { modelFor, type Model, type ModelEnv } from './model'

type Env = ModelEnv & { DATABASE_URL: string; DEMO_NOW?: string }
type Bindings = { Bindings: Env; Variables: { scope: service.Context; name: string } }
const json = (schema: z.ZodType) => ({ 'application/json': { schema } })
const failures = {
  400: 'The request is malformed or fails validation.',
  401: 'The bearer token is missing or maps to no restaurant.',
  404: 'No such resource in this restaurant.',
  409: 'The request conflicts with current state. The code says how to proceed.',
  413: 'The body exceeds 32 KB.',
  422: 'An ordering or settings rule rejects the request.',
  503: 'The database or the model is unavailable. Nothing is claimed about the outcome.',
}
type Failure = keyof typeof failures
const retryKey = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)
const utf8 = new TextDecoder('utf-8', { fatal: true })

// Stored text must be what the client sent, so undecodable bytes are refused instead of replaced.
function parseJson(bytes: ArrayBuffer): unknown {
  let content: string
  try {
    content = utf8.decode(bytes)
  } catch {
    throw new Problem(400, 'INVALID_JSON', 'Use valid UTF-8 in the request body.')
  }
  return JSON.parse(content)
}

export function createApp(options: { clock?: Clock; model?: Model } = {}) {
  const app = new OpenAPIHono<Bindings>()
  app.openAPIRegistry.registerComponent('securitySchemes', 'bearer', { type: 'http', scheme: 'bearer' })
  app.onError((error, c) => {
    if (error instanceof Problem) return c.json(error.body(), error.status)
    if (error instanceof z.ZodError)
      return c.json(
        {
          code: 'INVALID_INPUT',
          message: 'Check your input.',
          details: error.issues.map(({ path, message }) => ({ path, message })),
        },
        400,
      )
    if (error instanceof SyntaxError)
      return c.json({ code: 'INVALID_JSON', message: 'Check the request body.' }, 400)
    // The message names the cause. A database error keeps row values in other fields, which stay out.
    console.error('Request failed:', error.name, error.message)
    const message =
      c.req.method === 'GET'
        ? 'The service is unavailable. Try again shortly.'
        : c.req.method === 'POST' && c.req.path === '/api/orders'
          ? 'Could not verify the result. Retry submissions with the same key.'
          : 'Could not verify the result. Check the current state before retrying.'
    return c.json({ code: 'SERVICE_UNAVAILABLE', message }, 503)
  })
  app.notFound((c) => c.json({ code: 'NOT_FOUND', message: 'Resource not found.' }, 404))
  app.use(
    '/api/*',
    bodyLimit({
      maxSize: 32768,
      onError: (c) => c.json({ code: 'TOO_LARGE', message: 'Request too large.' }, 413),
    }),
  )
  // The token alone selects the restaurant. Every service call below receives that scope.
  app.use('/api/*', async (c, next) => {
    const token = c.req.header('Authorization')?.match(/^Bearer (\S+)$/i)?.[1]
    const denied = new Problem(401, 'UNAUTHORIZED', 'A valid restaurant token is required.')
    if (!token) throw denied
    const client = new pg.Client({
      connectionString: c.env.DATABASE_URL,
      connectionTimeoutMillis: 5000,
      statement_timeout: 6000,
    })
    await client.connect()
    try {
      const db = drizzle(client)
      const [restaurant] = await db
        .select({ id: restaurants.id, name: restaurants.name })
        .from(restaurants)
        .where(eq(restaurants.tokenHash, await service.digest(token)))
      if (!restaurant) throw denied
      c.set('scope', {
        restaurantId: restaurant.id,
        db,
        clock: options.clock ?? demoClock(c.env.DEMO_NOW),
      })
      c.set('name', restaurant.name)
      c.header('Cache-Control', 'no-store')
      await next()
    } finally {
      await client.end()
    }
  })
  // One declaration drives the contract and the runtime parsing of body, query and response.
  function route<B extends z.ZodType, Q extends z.ZodType, R extends z.ZodType>(
    spec: {
      method: 'get' | 'patch' | 'post'
      path: string
      operationId: string
      summary: string
      body?: B
      query?: Q
      // The request must carry an Idempotency-Key header.
      retryable?: true
      response: R
      // Failures beyond those the request shape implies.
      fails?: Failure[]
    },
    handler: (
      scope: service.Context,
      input: { body: z.output<B>; query: z.output<Q>; id: string; key: string },
      c: { name: string; env: Env },
    ) => Promise<unknown>,
  ) {
    const { method, path, operationId, summary, body, query, response } = spec
    const params = path.includes('{id}') ? z.object({ id: z.uuid() }) : undefined
    const headers = spec.retryable ? z.object({ 'Idempotency-Key': retryKey }) : undefined
    const codes = new Set<Failure>([401, 503, ...(spec.fails ?? [])])
    if (body) codes.add(400).add(413)
    if (query || headers) codes.add(400)
    if (params) codes.add(400).add(404)
    app.openAPIRegistry.registerPath({
      method,
      path: '/api' + path,
      operationId,
      summary,
      security: [{ bearer: [] }],
      request: {
        params,
        headers,
        query: query as z.ZodObject | undefined,
        body: body ? { required: true, content: json(body) } : undefined,
      },
      responses: {
        200: { description: 'Success', content: json(response) },
        ...Object.fromEntries(
          [...codes]
            .sort()
            .map((code) => [code, { description: failures[code], content: json(problem) }]),
        ),
      },
    })
    app.on(method.toUpperCase(), '/api' + path.replace('{id}', ':id'), async (c) => {
      if (query && Object.values(c.req.queries()).some((values) => values.length > 1))
        throw new Problem(400, 'INVALID_INPUT', 'Supply each filter only once.')
      const sent = headers?.parse({ 'Idempotency-Key': c.req.header('Idempotency-Key') })
      const data = await handler(
        c.get('scope'),
        {
          id: params ? id.parse(c.req.param('id')) : '',
          key: sent?.['Idempotency-Key'] ?? '',
          query: query?.parse(c.req.query()) as z.output<Q>,
          body: (body ? body.parse(parseJson(await c.req.arrayBuffer())) : undefined) as z.output<B>,
        },
        { name: c.get('name'), env: c.env },
      )
      const parsed = response.safeParse(data)
      if (!parsed.success) throw Error('Unexpected response shape')
      return c.json(parsed.data as object)
    })
  }
  route(
    {
      method: 'get',
      path: '/restaurant',
      operationId: 'getRestaurant',
      summary: 'Identify the restaurant this token belongs to',
      response: restaurantView,
    },
    async (scope, _, c) => ({
      id: scope.restaurantId,
      name: c.name,
      ...(c.env.DEMO_NOW ? { demoNow: scope.clock().toISOString() } : {}),
    }),
  )
  route(
    {
      method: 'get',
      path: '/settings',
      operationId: 'getSettings',
      summary: 'Read the ordering settings and their version',
      response: settingsView,
    },
    (scope) => service.getSettings(scope),
  )
  route(
    {
      method: 'patch',
      path: '/settings',
      operationId: 'updateSettings',
      summary: 'Change settings that were observed at expectedVersion',
      body: settingsInput,
      response: settingsView,
      fails: [409, 422],
    },
    (scope, { body }) =>
      service.manual(scope, { kind: 'settings', patch: body.patch }, body.expectedVersion),
  )
  route(
    {
      method: 'get',
      path: '/menu-items',
      operationId: 'listMenu',
      summary: 'List menu items',
      response: z.array(itemView),
    },
    (scope) => service.menu(scope),
  )
  route(
    {
      method: 'post',
      path: '/menu-items',
      operationId: 'createMenuItem',
      summary: 'Create a menu item. It is available unless the request says otherwise',
      body: itemInput,
      response: itemView,
    },
    (scope, { body }) => service.createItem(scope, body),
  )
  route(
    {
      method: 'patch',
      path: '/menu-items/{id}',
      operationId: 'editMenuItem',
      summary: 'Edit a menu item. Existing quotes and orders keep their snapshot',
      body: itemPatch,
      response: itemView,
    },
    (scope, { body, id }) => service.editItem(scope, id, body),
  )
  route(
    {
      method: 'get',
      path: '/customers',
      operationId: 'listCustomers',
      summary: 'List customers',
      response: z.array(customerView),
    },
    (scope) => service.listCustomers(scope),
  )
  route(
    {
      method: 'post',
      path: '/customers',
      operationId: 'createCustomer',
      summary: 'Create a customer',
      body: customerInput,
      response: customerView,
    },
    (scope, { body }) => service.createCustomer(scope, body.name),
  )
  route(
    {
      method: 'get',
      path: '/customers/{id}',
      operationId: 'getCustomer',
      summary: 'Read a customer',
      response: customerView,
    },
    (scope, { id }) => service.getCustomer(scope, id),
  )
  route(
    {
      method: 'post',
      path: '/quotes',
      operationId: 'createQuote',
      summary: 'Price a basket under the current menu and settings',
      body: quoteInput,
      response: quoteView,
      fails: [404, 422],
    },
    (scope, { body }) => service.quote(scope, body),
  )
  route(
    {
      method: 'post',
      path: '/orders',
      operationId: 'submitOrder',
      summary: 'Turn a quote into one order. A retry with the same Idempotency-Key returns that order',
      body: submitInput,
      retryable: true,
      response: orderView,
      fails: [404, 409, 422],
    },
    (scope, { body, key }) => service.submit(scope, key, body),
  )
  route(
    {
      method: 'get',
      path: '/orders',
      operationId: 'listOrders',
      summary: 'List orders, newest first, one keyset page at a time',
      query: orderQuery,
      response: orderPage,
      fails: [404],
    },
    (scope, { query }) => service.listOrders(scope, query),
  )
  route(
    {
      method: 'get',
      path: '/orders/{id}',
      operationId: 'getOrder',
      summary: 'Read an order with its history and currently allowed actions',
      response: detailView,
    },
    (scope, { id }) => service.getOrder(scope, id),
  )
  route(
    {
      method: 'post',
      path: '/orders/{id}/actions',
      operationId: 'actOnOrder',
      summary: 'Apply a lifecycle action to an order that was observed at expectedVersion',
      body: actionInput,
      response: orderView,
      fails: [409],
    },
    (scope, { body, id }) =>
      service.manual(scope, { kind: 'order', orderId: id, action: body.action }, body.expectedVersion),
  )
  route(
    {
      method: 'post',
      path: '/assistant',
      operationId: 'askAssistant',
      summary: 'Ask the assistant. It can read, and it can propose a change for the operator to decide',
      body: chatInput,
      response: chatView,
      fails: [404, 409],
    },
    (scope, { body }, c) => assist(scope, body, options.model ?? modelFor(c.env)),
  )
  route(
    {
      method: 'get',
      path: '/proposals/{id}',
      operationId: 'getProposal',
      summary: 'Read the recorded outcome of a proposal, for example after a lost response',
      response: proposalView
        .pick({ id: true, state: true, resultVersion: true })
        .openapi('ProposalReceipt'),
    },
    (scope, { id }) => service.getProposal(scope, id),
  )
  route(
    {
      method: 'post',
      path: '/proposals/{id}/decision',
      operationId: 'decideProposal',
      summary: 'Confirm or decline a proposal. Only this operator request can apply it',
      body: z.strictObject({ decision: z.enum(['confirm', 'decline']) }).openapi('Decision'),
      response: proposalView,
      fails: [409],
    },
    (scope, { body, id }) => service.decide(scope, id, body.decision),
  )
  app.doc('/openapi.json', doc)
  return app
}
export const doc = {
  openapi: '3.0.3' as const,
  info: {
    title: 'Restaurant ordering and operations',
    version: '1.0.0',
    description:
      'Every request carries a bearer token that maps to one restaurant, and every operation is confined to it. Money is integer cents. Failures use the Problem shape with a stable code.',
  },
}
export default createApp()
