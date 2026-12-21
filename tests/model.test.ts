// The provider adapter against a stubbed OpenAI-compatible endpoint.
import { afterAll, afterEach, expect, it, vi } from 'vitest'
import { toolSpecs } from '../src/assistant'
import { modelFor, type Message } from '../src/model'

const env = { MODEL_URL: 'https://model.example/v1/', MODEL_NAME: 'test-model', MODEL_KEY: 'key' }
const messages: Message[] = [{ role: 'user', content: 'What is the delivery fee?' }]
const provider = vi.fn<typeof fetch>()
vi.stubGlobal('fetch', provider)
afterEach(() => provider.mockReset())
afterAll(() => vi.unstubAllGlobals())

const replies = (message: object) =>
  provider.mockResolvedValueOnce(Response.json({ choices: [{ message }] }))
const step = (mustCall = true) => modelFor(env)(messages, toolSpecs, mustCall)
const toolCall = (name: string, args: string) => ({ function: { name, arguments: args } })

it('sends the conversation and tools without sampling parameters and takes the first call', async () => {
  replies({ tool_calls: [toolCall('getSettings', '{}'), toolCall('findOrders', '{}')] })
  expect(await step()).toEqual({ name: 'getSettings', args: {} })
  replies({ content: 'It is €2.00.' })
  expect(await step(false)).toBe('It is €2.00.')

  const [[url, first], [, second]] = provider.mock.calls
  expect(url).toBe('https://model.example/v1/chat/completions')
  expect(first?.headers).toMatchObject({ Authorization: 'Bearer key' })
  // Each call carries the time limit.
  expect(first?.signal).toBeInstanceOf(AbortSignal)
  expect(JSON.parse(first!.body as string)).toEqual({
    model: 'test-model',
    messages,
    tools: JSON.parse(JSON.stringify(toolSpecs)),
    tool_choice: 'required',
  })
  expect(JSON.parse(second!.body as string).tool_choice).toBe('auto')
})

it.each([
  ['<think>They want the fee.</think>\nIt is €2.00.', 'It is €2.00.'],
  // Some local models write the call as text. Only a known tool name makes it a call.
  ['getSettings({})', { name: 'getSettings', args: {} }],
  ['findOrders {"status": "active"}', { name: 'findOrders', args: { status: 'active' } }],
  ['runSql({"query": "select 1"})', 'runSql({"query": "select 1"})'],
])('reads the text reply %j', async (content, expected) => {
  replies({ content })
  expect(await step(false)).toEqual(expected)
})

it('passes arguments that are not JSON on as written, for the tool schema to reject', async () => {
  replies({ tool_calls: [toolCall('getOrder', '{order:')] })
  expect(await step()).toEqual({ name: 'getOrder', args: '{order:' })
})

it.each([
  ['is unreachable', () => provider.mockRejectedValueOnce(new TypeError('fetch failed'))],
  ['times out', () => provider.mockRejectedValueOnce(new DOMException('late', 'TimeoutError'))],
  ['answers with HTTP 500', () => provider.mockResolvedValueOnce(new Response('busy', { status: 500 }))],
  ['answers without a completion', () => provider.mockResolvedValueOnce(Response.json({ error: {} }))],
  ['answers with neither a call nor text', () => replies({ content: '<think>Hm.</think>' })],
])('fails with MODEL_ERROR when the provider %s', async (_name, arrange) => {
  arrange()
  await expect(step()).rejects.toMatchObject({ status: 503, code: 'MODEL_ERROR' })
})

it('fails with MODEL_OFFLINE without a request when no endpoint is configured', async () => {
  await expect(modelFor({})(messages, toolSpecs, true)).rejects.toMatchObject({
    status: 503,
    code: 'MODEL_OFFLINE',
  })
  expect(provider).not.toHaveBeenCalled()
})

it('sends the same request for explicit and default Chat Completions', async () => {
  replies({ content: 'Done.' })
  replies({ content: 'Done.' })
  const chat = modelFor({ ...env, MODEL_API: 'chat-completions' })
  expect(await chat(messages, toolSpecs, false)).toBe(await step(false))
  const [[url, first], [other, second]] = provider.mock.calls
  expect([url, first?.method, first?.headers, first?.body]).toEqual([
    other,
    second?.method,
    second?.headers,
    second?.body,
  ])
})

it.each(['', 'unknown'])('refuses MODEL_API %j before sending a request', async (MODEL_API) => {
  await expect(modelFor({ ...env, MODEL_API })(messages, toolSpecs, true)).rejects.toMatchObject({
    status: 503,
    code: 'MODEL_OFFLINE',
    message: expect.stringMatching(/(?=.*chat-completions)(?=.*responses)/),
  })
  expect(provider).not.toHaveBeenCalled()
})

const responses = modelFor({ ...env, MODEL_API: 'responses' })
const respond = (...output: object[]) => provider.mockResolvedValueOnce(Response.json({ output }))
const answer = (...parts: string[]) => ({
  type: 'message',
  role: 'assistant',
  content: parts.map((text) => ({ type: 'output_text', text })),
})

it('replays Responses tool calls and results using the application’s own IDs', async () => {
  const first = { name: 'getSettings', arguments: '{}' }
  const second = { name: 'findOrders', arguments: '{"status":"pending"}' }
  const system = { role: 'system', content: 'Use the supplied tools.' } as const
  const previous = { role: 'assistant', content: 'The fee is €2.' } as const
  const question = { role: 'user', content: 'Any pending orders?' } as const
  const history: Message[] = [
    system,
    ...messages,
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_7', type: 'function', function: first }],
    },
    { role: 'tool', tool_call_id: 'call_7', content: '{"fee":2}' },
    previous,
    question,
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_8', type: 'function', function: second }],
    },
    { role: 'tool', tool_call_id: 'call_8', content: '[]' },
  ]
  const timeout = vi.spyOn(AbortSignal, 'timeout')
  try {
    respond(answer('None.'))
    expect(await responses(history, toolSpecs, false)).toBe('None.')
    expect(timeout).toHaveBeenCalledWith(120_000)
    const [[url, options]] = provider.mock.calls
    expect(url).toBe('https://model.example/v1/responses')
    expect(options?.method).toBe('POST')
    expect(options?.headers).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer key' })
    expect(options?.signal).toBe(timeout.mock.results[0].value)
    expect(JSON.parse(options!.body as string)).toEqual({
      model: env.MODEL_NAME,
      input: [
        system,
        ...messages,
        { type: 'function_call', call_id: 'call_7', ...first },
        { type: 'function_call_output', call_id: 'call_7', output: '{"fee":2}' },
        previous,
        question,
        { type: 'function_call', call_id: 'call_8', ...second },
        { type: 'function_call_output', call_id: 'call_8', output: '[]' },
      ],
      tools: toolSpecs.map((tool) => ({ type: 'function', ...tool.function })),
      tool_choice: 'auto',
      store: false,
    })
  } finally {
    timeout.mockRestore()
  }
})

it('takes only the first Responses call even when text appears first', async () => {
  respond(
    { type: 'reasoning', id: 'rs_1', summary: [] },
    answer('Checking.'),
    {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'provider_1',
      name: 'findOrders',
      arguments: '{"status":"ready"}',
    },
    { type: 'function_call', id: 'fc_2', call_id: 'provider_2', name: 'getSettings', arguments: '{}' },
  )
  const model = modelFor({
    MODEL_URL: 'https://model.example/v1',
    MODEL_NAME: 'test-model',
    MODEL_API: 'responses',
  })
  expect(await model(messages, toolSpecs, true)).toEqual({
    name: 'findOrders',
    args: { status: 'ready' },
  })
  const [[url, options]] = provider.mock.calls
  expect(url).toBe('https://model.example/v1/responses')
  expect(options?.headers).toEqual({ 'Content-Type': 'application/json' })
  expect(JSON.parse(options!.body as string).tool_choice).toBe('required')
})

it('passes invalid JSON arguments from Responses to the tool schema unchanged', async () => {
  respond({ type: 'function_call', call_id: 'provider_1', name: 'getOrder', arguments: '{order:' })
  expect(await responses(messages, toolSpecs, true)).toEqual({ name: 'getOrder', args: '{order:' })
})

it('joins only Responses output text in order and removes thinking across parts', async () => {
  respond(
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Ignore this.' }] },
    answer('<think>Thinking', '.</think>  Delivery '),
    answer('costs ', '€2.  '),
  )
  expect(await responses(messages, toolSpecs, false)).toBe('Delivery costs €2.')
})

it.each([
  ['getSettings({})', { name: 'getSettings', args: {} }],
  ['findOrders {"status":"ready"}', { name: 'findOrders', args: { status: 'ready' } }],
  ['runSql({})', 'runSql({})'],
  ['getSettings({bad})', 'getSettings({bad})'],
])('recovers only known, well-formed tool calls from Responses text %j', async (text, expected) => {
  respond(answer(text))
  expect(await responses(messages, toolSpecs, false)).toEqual(expected)
})

const unreadable = 'returned an unreadable response'
const empty = 'returned neither a tool call nor text'
it.each<[string, () => unknown, string]>([
  [
    'unreachable',
    () => provider.mockRejectedValueOnce(new TypeError('offline')),
    'could not be reached',
  ],
  [
    'timeout',
    () => provider.mockRejectedValueOnce(new DOMException('late', 'TimeoutError')),
    'did not answer within two minutes',
  ],
  [
    'HTTP 500',
    () => provider.mockResolvedValueOnce(new Response('busy', { status: 500 })),
    'request failed with HTTP 500',
  ],
  ['invalid JSON', () => provider.mockResolvedValueOnce(new Response('not JSON')), unreadable],
  ['no output array', () => provider.mockResolvedValueOnce(Response.json({ error: {} })), unreadable],
  [
    'malformed function call',
    () => respond({ type: 'function_call', name: 'getSettings', arguments: {} }),
    unreadable,
  ],
  [
    'malformed text',
    () => respond({ type: 'message', content: [{ type: 'output_text', text: 4 }] }),
    unreadable,
  ],
  ['empty output', () => respond(), empty],
  ['thinking only', () => respond(answer('<think>Hm.</think>')), empty],
  [
    'no visible text',
    () => respond({ type: 'message', content: [{ type: 'refusal', refusal: 'Declined.' }] }),
    empty,
  ],
])('reports a Responses failure without retrying: %s', async (_case, arrange, reason) => {
  arrange()
  await expect(responses(messages, toolSpecs, true)).rejects.toMatchObject({
    status: 503,
    code: 'MODEL_ERROR',
    message: expect.stringContaining(reason),
  })
  expect(provider).toHaveBeenCalledTimes(1)
})

it('forwards the configured format through the evaluation runner', async () => {
  const { config } = await import('../scripts/database')
  vi.stubEnv('DATABASE_URL', 'postgresql://127.0.0.1:1/unused')
  vi.stubEnv('MODEL_API', 'responses')
  try {
    expect(config().model.MODEL_API).toBe('responses')
  } finally {
    vi.unstubAllEnvs()
  }
})
