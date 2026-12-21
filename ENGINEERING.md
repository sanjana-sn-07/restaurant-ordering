# Engineering note

I designed the assistant so it can propose changes without having permission to apply them. The model interprets the request and chooses a tool. The server enforces restaurant permissions and validates the proposal. Only the operator can approve it.

## Backend decisions and assumptions

I built the TypeScript API with Hono for Cloudflare Workers. API routes and assistant tools share [ordering services](src/service.ts), so a cancellation follows the same rules in chat and in the Orders tab.

[Drizzle](src/schema.ts) defines the PostgreSQL tables. I used drizzle-zod to derive validation schemas and Orval to generate the React panel’s client from OpenAPI. An [automated check](scripts/check-generated.mjs) flags outdated files.

- **Access.** The token limits every request and tool call to one restaurant. Knowing another restaurant’s order ID grants no access. Shared tokens can’t identify individual staff.
- **Checkout.** The ready time must fall within local opening hours, including overnight shifts. A ready time exactly at closing is refused. Prices use integer cents. Minimums apply before delivery fees. Each quote can become one order and never expires, because submission rechecks the menu and settings. Changed item prices require a new quote even if the total stays the same.
- **Retries.** Within a restaurant, the same `Idempotency-Key`, quote and note return the saved result, even a rejection, so a new attempt needs a new key. Changing the input under that key returns a conflict.
- **Orders and settings.** Clients send actions, never statuses. Orders go from pending (skipped by auto-accept) to accepted, preparing and ready. Pickup then completes, and delivery is dispatched before it completes or fails. Only pending orders can be rejected, and cancelling stops at dispatch or completion. Rejected, cancelled, completed and failed are final. Actions and settings edits carry the version the operator saw, so a stale write returns `409 VERSION_CONFLICT`. One version covers all settings, so even unrelated edits can conflict. An invalid settings edit changes nothing. Menu edits have no version, so the last save wins.

## What the assistant can do

The [assistant](src/assistant.ts) can inspect settings and orders, ask for clarification and diagnose checkout problems. An early reply invented a pickup pause when only the soup was unavailable, so the [server now writes diagnosis replies](src/wording.ts) from what [checkout](src/policy.ts) found ([trace](traces/diagnosis.json)).

I limited proposals to **settings changes** and **actions on existing orders**, the two changes the brief asks for. No tool runs SQL or code. The [server checks](src/grounding.ts) each proposal against the operator’s words and can remove unsupported changes or reject the proposal.

In the [pricing trace](traces/confirmed.json), Qwen3-4B proposed exactly the requested €20 delivery minimum and €3.50 fee and left pickup unchanged. In a [scripted test](tests/assistant.test.ts), the server removed a pickup minimum and auto-accept that the model added.

The model has no approval tool. **Confirm change** sends a separate authenticated request. The server rejects the proposal if the record has changed or the five-minute deadline has arrived.

Tool results hide stored notes, descriptions and customer names from the model. I capped each turn at five model calls. Unexpected tool failures stop the turn and appear in **Steps**.

The [model adapter](src/model.ts) speaks Chat Completions or the Responses API, so switching providers leaves the tools and checks unchanged.

## Recovering a lost confirmation

A cancelled order alone can’t tell me whose request succeeded. Each proposal doubles as a receipt. PostgreSQL saves the decision, change and history entry in one transaction.

After a lost reply the panel reads the receipt once. If the outcome is still unknown, the operator chooses whether to retry. A retry returns the saved result if the change succeeded. If the first request never arrived, retrying can still apply the change.

In a [browser test](tests/browser/assistant.py), I dropped the reply after a cancellation committed, blocked the receipt lookup and verified that retrying left exactly one cancellation in the order history.

## How I verified the coding agents’ work

**I questioned a perfect score.** All 24 prompts passed, but six bypassed the model. I asked a second agent to audit the assistant against the brief. Only 58 of its 77 new prompts passed. In nine failures a keyword rule overrode a correct model call. I asked for a rebuild that left tool selection to the model.

**I checked that competing edits overlapped.** I asked the agent to [hold a row lock](tests/support.ts) until PostgreSQL showed both writers waiting. I [verified](tests/backend.test.ts) one saved edit, one history entry and a `409 VERSION_CONFLICT` for the other writer. [Removing the settings lock](scripts/mutants.ts) produced a 503 instead.

## Verification

The assistant is only as safe as the server checks, so I verified in layers. Each answers one question:

- **Do the rules hold?** [354 tests](tests/README.md) cover every scenario in the brief on real PostgreSQL, with a scripted model for the assistant.
- **Would the tests notice a broken rule?** The [mutation check](scripts/mutants.ts) breaks one rule at a time. The tests caught all 162 defects.
- **Does a real model use the tools safely?** The [evaluation](scripts/eval.ts) runs 180 conversations through the API and checks tool results and stored data rather than exact wording.
- **Will it run for a reviewer?** A fresh copy passed [`check` and `smoke`](README.md#run-the-checks-and-the-panel) natively, in an Ubuntu VM and in Docker.

## Assistant evaluation

Qwen3-4B is the primary model because reviewers can run it locally without a key. During development it passed 110 of 112 cases, against 107 for Qwen3-4B-Instruct-2507 and 95 for Qwen3-1.7B.

The rebuilt assistant passed **44 of 50 unseen conversations**. I used three misses to improve the checks and added 18 development cases. The [desktop rerun](README.md#assistant-with-a-real-model) passed **126 of 130 development cases and 46 of the same 50 conversations**.

The eight misses were one unnecessary question, two lists with extra orders, two diagnosis requests sent to the wrong tool and three incorrect edits the server blocked.

To tell model limits from tool limits, I ran the same 180 cases with the same tools and checks on a GPU and on two other models. Qwen3-4B on a GPU passed 173, Qwen3-32B 176 and OpenAI’s `gpt-6.2-sol` 179 through the Responses API. Of the 8 cases Qwen3-4B missed on the CPU, Qwen3-32B passed 6 with the same API format and `gpt-6.2-sol` passed 7. In all four runs, nothing changed before confirmation and every confirmed change matched its proposal. So I kept the tools and listed small-model fixes under Limits.

## Limits and unfinished work

- **Interpreting English.** The rules for settings and order actions match phrases and values. A valid fee change was refused when another sentence stated the current fee. A time is tied to a weekday only when both share a clause, so a day listed apart from its time can take another day’s time. Operators must review the whole proposal, even without a warning.
- **Small models.** Two changes could help Qwen3-4B: narrowing a broad “active” filter to the status the operator named, and clearer diagnosis tool wording.
- **Answers.** The model sees up to six earlier turns and ten orders per search. It can miss a basket item or misstate a result, so check **Steps**. A diagnosis ends the turn, so a second question can go unanswered.
- **Recovery.** Reloading clears the chat and retry button. Before reloading, copy `proposalId` from **Steps** to [look up the receipt](README.md#api-examples).
- **Automatic rejection.** When enabled, PostgreSQL stores [deadlines for new pending orders](tests/order-auto-rejection.test.ts). `pnpm orders:reject-due` rejects overdue orders and is safe to repeat after a restart.
- **Operations.** For a hosted deployment I’d schedule that command and decide how long to keep chat history and records that prevent duplicate orders. An assistant request holds a database connection while the model answers. On the frozen demo clock, proposal and rejection deadlines never pass.

## Time spent

I spent about 16 hours, including coordinating and reviewing the coding agents. The larger share went into validating and testing the different components of the system.
