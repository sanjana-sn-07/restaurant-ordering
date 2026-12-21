import { z } from '@hono/zod-openapi'
import { Problem } from './policy'

export type ModelEnv = {
  MODEL_URL?: string
  MODEL_NAME?: string
  MODEL_KEY?: string
  MODEL_API?: string
}
export type Call = { name: string; args: unknown }
export type Message =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }
type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } }
export type ToolSpec = {
  type: 'function'
  function: { name: string; description: string; parameters: unknown }
}
// One model step: the conversation so far in, one tool call or the final answer text out.
// `mustCall` asks the provider to return a tool call rather than text.
export type Model = (messages: Message[], tools: ToolSpec[], mustCall: boolean) => Promise<Call | string>

const functionCall = z.object({ name: z.string(), arguments: z.string() })
type Reply = { call?: z.infer<typeof functionCall>; content?: string | null }
type WireFormat = {
  path: string
  request: (messages: Message[], tools: ToolSpec[]) => object
  read: (body: unknown) => Reply
}

const completion = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullish(),
          tool_calls: z.array(z.object({ function: functionCall })).nullish(),
        }),
      }),
    )
    .min(1),
})

const chatCompletions: WireFormat = {
  path: '/chat/completions',
  request: (messages, tools) => ({ messages, tools }),
  read(body) {
    const { content, tool_calls } = completion.parse(body).choices[0].message
    return { content, call: tool_calls?.[0]?.function }
  },
}

// Responses mixes messages and function calls with other items such as reasoning.
const item = z.looseObject({ type: z.string() })
const responseBody = z.object({ output: z.array(item) })
const messageBody = z.object({ content: z.array(item) })

const responses: WireFormat = {
  path: '/responses',
  request(messages, tools) {
    const input = []
    for (const message of messages) {
      if (message.role === 'tool') {
        input.push({
          type: 'function_call_output',
          call_id: message.tool_call_id,
          output: message.content,
        })
        continue
      }
      if (message.content !== null) input.push({ role: message.role, content: message.content })
      if (message.role === 'assistant') {
        // The app replays both sides of the exchange with its own call ID.
        for (const call of message.tool_calls ?? [])
          input.push({ type: 'function_call', call_id: call.id, ...call.function })
      }
    }
    return {
      input,
      tools: tools.map((tool) => ({ type: tool.type, ...tool.function })),
      store: false,
    }
  },
  read(body) {
    const { output } = responseBody.parse(body)
    // The assistant executes one call per step, even if the provider returned several.
    const call = output.find((entry) => entry.type === 'function_call')
    if (call) return { call: functionCall.parse(call) }
    const parts: string[] = []
    for (const entry of output) {
      if (entry.type !== 'message') continue
      for (const part of messageBody.parse(entry).content)
        if (part.type === 'output_text') parts.push(z.string().parse(part.text))
    }
    return { content: parts.join('') }
  },
}

export function modelFor(env: ModelEnv): Model {
  return async (messages, tools, mustCall) => {
    const api = env.MODEL_API ?? 'chat-completions'
    if (api !== 'chat-completions' && api !== 'responses')
      throw new Problem(503, 'MODEL_OFFLINE', 'Set MODEL_API to chat-completions or responses.')
    const format = api === 'responses' ? responses : chatCompletions
    if (!env.MODEL_URL || !env.MODEL_NAME)
      throw new Problem(503, 'MODEL_OFFLINE', 'Set MODEL_URL and MODEL_NAME to use the assistant.')
    const failed = (reason: string) =>
      new Problem(503, 'MODEL_ERROR', `The model ${reason}. This turn changed nothing.`)
    let response: Response
    try {
      response = await fetch(env.MODEL_URL.replace(/\/$/, '') + format.path, {
        method: 'POST',
        signal: AbortSignal.timeout(120_000),
        headers: {
          'Content-Type': 'application/json',
          ...(env.MODEL_KEY ? { Authorization: 'Bearer ' + env.MODEL_KEY } : {}),
        },
        // No sampling parameters: providers differ in which they accept, so the model server sets them.
        body: JSON.stringify({
          model: env.MODEL_NAME,
          ...format.request(messages, tools),
          tool_choice: mustCall ? 'required' : 'auto',
        }),
      })
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError'
      throw failed(timedOut ? 'did not answer within two minutes' : 'could not be reached')
    }
    if (!response.ok) throw failed('request failed with HTTP ' + response.status)
    let reply: Reply
    try {
      reply = format.read(await response.json())
    } catch {
      throw failed('returned an unreadable response')
    }
    const { content, call } = reply
    if (call) {
      try {
        return { name: call.name, args: JSON.parse(call.arguments) }
      } catch {
        return { name: call.name, args: call.arguments }
      }
    }
    const text = content?.replace(/<think>[\s\S]*?<\/think>/g, '').trim()
    if (!text) throw failed('returned neither a tool call nor text')
    // Some local models write a call as text, such as `getSettings({})`, instead of the structured field.
    const [, name, json] = /^(\w+)\s*\(?\s*(\{[\s\S]*\})\s*\)?$/.exec(text) ?? []
    if (tools.some((tool) => tool.function.name === name)) {
      try {
        return { name, args: JSON.parse(json) }
      } catch {}
    }
    return text
  }
}
