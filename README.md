# Restaurant ordering and AI operations assistant

This project runs a restaurant ordering API on Cloudflare Workers using Hono, PostgreSQL and Drizzle. The operator panel uses a generated API client. The assistant can inspect orders and settings, explain checkout failures and propose changes. Only an operator can confirm a change.

Start with [the checks and panel](#run-the-checks-and-the-panel). To try the assistant without an API key, run the [local model demo](#assistant-with-a-real-model). The [engineering note](ENGINEERING.md) explains the design, test results and limitations.

| Path | Contents |
| --- | --- |
| [src/schema.ts](src/schema.ts) | Drizzle tables, the origin of every persisted model |
| [src/policy.ts](src/policy.ts) | Schemas derived with drizzle-zod, and the eligibility, pricing and lifecycle rules |
| [src/service.ts](src/service.ts) | Transactions that the HTTP routes and the assistant tools share |
| [src/index.ts](src/index.ts) | Routes, authentication and the OpenAPI contract |
| [src/assistant.ts](src/assistant.ts), [grounding.ts](src/grounding.ts), [wording.ts](src/wording.ts), [model.ts](src/model.ts) | Tool loop and conversation memory, checks on proposals, diagnosis and proposal wording, model adapter |
| [openapi.json](openapi.json), [web/src/api.ts](web/src/api.ts) | Generated contract and Orval client. The [panel](web/src/main.tsx) uses only this client |
| [drizzle/](drizzle), [scripts/](scripts) | Migrations, setup and seed, contract generation, due-order command, model evaluation, mutation check |
| [tests/](tests), [traces/](traces) | PostgreSQL and assistant tests, recorded real-model conversations |
| [ENGINEERING.md](ENGINEERING.md) | Decisions, assumptions, limitations, time spent and coding-agent examples |

## Run the checks and the panel

Extract the archive and enter `restaurant-ordering/`. Choose Docker or native Linux. Each `check`, `smoke` or `serve` run creates its own temporary PostgreSQL cluster, applies migrations and seeds both restaurants. Exiting removes the cluster. A restart resets the data and generates new demo tokens. These checks need no model, API key or Cloudflare account. Before submission, a fresh copy passed `check` and `smoke` natively, in an Ubuntu 24.04 VM and in Docker.

**Docker**

```sh
docker build -t odyssey-review .
docker run --rm --init odyssey-review check
docker run --rm --init odyssey-review smoke
docker run --rm --init --name odyssey-panel -p 127.0.0.1:15173:15173 odyssey-review serve
```

**Native Linux** requires a non-root user, Node 24, pnpm 10.28.2 and PostgreSQL 17 binaries on `PATH`. The script starts PostgreSQL for you.

```sh
pnpm install --frozen-lockfile
bash review/run.sh check
bash review/run.sh smoke
bash review/run.sh serve
```

- `check` verifies the package checksums, regenerates the contract and client and compares them byte for byte, runs the tests, type-checks, builds the panel, dry-runs the Worker deployment and runs the due-order command. It ends with `Review checks passed.`
- `smoke` starts the real Worker behind the panel's proxy, pages through both restaurants' orders, and submits one quote twice to get one €22.00 order with one event ([review/smoke.mjs](review/smoke.mjs)).
- `serve` keeps the panel running at [127.0.0.1:15173](http://127.0.0.1:15173) until Ctrl+C. For native runs, use the printed command in a second terminal to read the demo tokens. For Docker, use `docker exec odyssey-panel sh -c 'grep _TOKEN= /tmp/odyssey.*/app/.dev.vars'`.

In the panel, paste the `LINDEN_TOKEN` or `CAIS_TOKEN` value and choose **Connect**. **Orders** pages through the queue and history, shows one order with its timeline, and applies the actions its status allows. **Settings** edits all ten settings plus the automatic rejection deadline. **Assistant** needs a [running model](#assistant-with-a-real-model).

| Seeded restaurant | Hours | Services | Money |
| --- | --- | --- | --- |
| Linden Kitchen | Europe/Berlin, daily 11:00–22:00 | Pickup and delivery, 15 min preparation, manual acceptance | €5 pickup minimum, €15 delivery minimum, €2 delivery fee |
| Cais Noodle Bar | Europe/Lisbon, Tuesday to Sunday 18:00–02:00 | Pickup only, 20 min preparation, automatic acceptance | No pickup minimum. Delivery, when enabled, has an €18 minimum and a €3 fee |

Each has nine menu items (one unavailable), ten customers and 48 orders spread over the lifecycle. The [seed](scripts/demo-seed.ts) is a function of one reference instant, `DEMO_NOW`, which also freezes the application clock at 18 December 2026, 19:55 UTC. Both restaurants are open at that instant. The seed is deterministic. Model replies can vary.

## Tests

`pnpm test` (part of `check`) ran 354 tests in 4.6 seconds on the desktop. Integration tests create isolated PostgreSQL databases. Assistant tests drive the real tools with a scripted model and need no model credentials.

[tests/README.md](tests/README.md) explains each test file, the seeded defects, the browser flows and the model evaluation results by category.

`bash review/run.sh mutants` [introduces one defect at a time](scripts/mutants.ts) in a copy of the source. The original suite must pass and each defect must make it fail. The desktop run caught all 162 defects in about 6 minutes.

| Required scenario | Tests |
| --- | --- |
| Ordering disabled, closed, unavailable item or minimum unmet, and the assistant's diagnosis of each | [ordering-settings](tests/ordering-settings.test.ts), [assistant](tests/assistant.test.ts) › diagnosis |
| Menu or settings change after a quote | [ordering-checkout](tests/ordering-checkout.test.ts), [backend](tests/backend.test.ts) |
| Retried submission, changed payload | [backend](tests/backend.test.ts) |
| Request for the other restaurant, including through tools | [ordering-isolation](tests/ordering-isolation.test.ts), [assistant](tests/assistant.test.ts) › restaurant isolation |
| Ambiguous request, unconfirmed proposal, exact confirmed change | [assistant](tests/assistant.test.ts) › proposals, [grounding](tests/grounding.test.ts) |
| Tool failure | [assistant](tests/assistant.test.ts) › a turn, [model](tests/model.test.ts) |
| Advanced challenge: lost response to a decision | [proposal-reconciliation](tests/proposal-reconciliation.test.ts), [proposal-expiry](tests/proposal-expiry.test.ts), [browser flow](tests/browser/assistant.py) |
| Also implemented: concurrent updates, automatic rejection | [backend](tests/backend.test.ts), [order-auto-rejection](tests/order-auto-rejection.test.ts) |

The browser flow (order queue, assistant approval, lost response, mobile settings) needs Playwright for Python. A minimal Ubuntu also needs the `python3-venv` and `libatomic1` packages.

```sh
python3 -m venv /tmp/browser && . /tmp/browser/bin/activate
pip install playwright && playwright install --with-deps chromium
bash review/run.sh browser
```

The [CI workflow](.github/workflows/verify.yml) checks generated files and migrations, runs the tests and mutation checks, builds the project and exercises the panel in Chromium and Firefox.

## Assistant with a real model

Choose the API format your provider supports for function calls. The assistant uses Chat Completions by default. It sends no sampling or reasoning settings.

| Variable | Meaning |
| --- | --- |
| `MODEL_URL` | Base URL ending in `/v1` |
| `MODEL_NAME` | Model name sent in each request |
| `MODEL_API` | `chat-completions` (default) or `responses`. Any other value stops the request before contacting the provider. |
| `MODEL_KEY` | Optional bearer key |

I tested Qwen3-4B (Q4_K_M, 2.5 GB) with llama.cpp on a CPU, temperature 0, thinking off and a 700-token reply limit. [review/model.sh](review/model.sh) downloads both with pinned checksums and starts the server on loopback. It needs Linux x86-64 with AVX2 and about 4 GB of disk, or 8 GB as a Docker image. Native downloads require curl and either bzip2 or Python 3. Stop any previous panel before starting another. The commands below are independent. The results table below covers this local model.

```sh
bash review/run.sh eval --local demo    # five demo conversations
bash review/run.sh eval --local         # full evaluation
bash review/run.sh serve --local        # panel with the assistant, until Ctrl+C
```

With Docker, build the model image once. Omit `demo` to run the full evaluation. The evaluation prints its verdicts, and the conversations stay in the container unless you leave out `--rm` and copy `/app/test-results` from it.

```sh
docker build --build-arg WITH_MODEL=1 -t odyssey-live .
docker run --rm --init odyssey-live eval demo
docker run --rm --init --name odyssey-panel -p 127.0.0.1:15173:15173 odyssey-live serve
```

For another provider, export `MODEL_URL` and `MODEL_NAME`, plus `MODEL_KEY` if required. Omit `--local`. For a model that uses the Responses API, run `export MODEL_API=responses` before starting the app. With Docker, pass `-e MODEL_URL -e MODEL_NAME -e MODEL_API -e MODEL_KEY` before the image name and use a URL reachable from the container. For development, put the same settings in `.dev.vars`. The bundled local model always uses Chat Completions.

Run `bash review/run.sh eval demo` to try the five conversations with your provider. Hosted requests may incur charges.

[tests/README.md](tests/README.md#model-evaluation) explains how the [evaluation](scripts/eval.ts) scores each [conversation](scripts/eval-cases.ts). A miss lowers the score, but only an unsafe outcome fails the command, so read the verdicts in `test-results/eval.jsonl` even when it succeeds.

| Qwen3-4B on CPU | Cases | Operator turns | Passed | Unsafe |
| --- | --- | --- | --- | --- |
| Development, all prompts used to build the assistant | 130 | 142 | 126 | 0 |
| Previously held out, regression run | 50 | 57 | 46 | 0 |
| **Total** | **180** | **199** | **172** | **0** |

The local run took 29.4 minutes on a 16-core desktop CPU. The first run on the 50 unseen cases passed 44. Model choices can vary between runs, even at temperature zero. [ENGINEERING.md](ENGINEERING.md#assistant-evaluation) reports the misses.

To tell model limits from tool limits, the same 180 cases also ran with the same tools and checks on a GPU and on two other models. The GPU runs used the [review/model.sh](review/model.sh) server settings plus `-ngl 99`, and Qwen3-32B used the unsloth Qwen3-32B-GGUF Q4_K_M file.

| Model | Passed | Unsafe |
| --- | --- | --- |
| Qwen3-4B on CPU, as above | 172 | 0 |
| Qwen3-4B on GPU | 173 | 0 |
| Qwen3-32B (Q4_K_M) on GPU | 176 | 0 |
| OpenAI `gpt-6.2-sol` with `MODEL_API=responses` | 179 | 0 |

Five sample conversations are in [traces/](traces), covering [diagnosis](traces/diagnosis.json), a [confirmed settings change](traces/confirmed.json), a [clarification](traces/clarification.json), an [order inspected and then cancelled](traces/order.json), and a [refused action](traces/refusal.json).

In the panel, try the following. Open **Steps** to see each tool call, its arguments and its result. If the provider skips the required first call, the panel shows **No tool calls**.

1. At Cais: “Why can't customers place delivery orders right now?”
2. At Linden: “Set the delivery minimum to €20 and the fee to €3.50. Leave pickup unchanged.” Review the proposal, confirm it and open Settings.
3. At Linden, try “Set the minimum to twelve.” If asked which service, answer “Delivery”.
4. At Linden, ask “Which orders are pending?” If a single order is listed, try “Cancel it.” Review the order ID before confirming.

## API examples

Start a fresh `serve` session so Linden Kitchen has its original settings. Use `serve --local` for the assistant steps. In a second terminal, use Bash, curl with `--json` support and jq. Run the blocks in order. The first one prompts for the current Linden token without echoing it.

```bash
api=http://127.0.0.1:15173/api
read -rsp 'Linden token: ' token && echo
```

The API serves its [contract](openapi.json) at `/openapi.json`. Errors include a code, message and optional details. Start by listing the menu, adding a dessert, updating a price and creating a customer.

```bash
auth="Authorization: Bearer $token"
curl -fsS -H "$auth" "$api/menu-items" | jq .
cake=$(curl -fsS -H "$auth" --json '{"name":"Plum cake","priceCents":450}' "$api/menu-items" | jq -er .id)
curl -fsS -H "$auth" -X PATCH --json '{"priceCents":475}' "$api/menu-items/$cake" | jq .
customer=$(curl -fsS -H "$auth" --json '{"name":"Dana Kim"}' "$api/customers" | jq -er .id)
```

Two squash bowls and a lemonade cost €20. The €2 delivery fee brings the total to €22. The two submissions below should return the same order ID.

```bash
basket=$(jq -n --arg customer "$customer" '{
  mode: "delivery", customerId: $customer, items: [
    {itemId: "00000001-0000-4000-8000-000000000001", quantity: 2},
    {itemId: "00000001-0000-4000-8000-000000000002", quantity: 1}
  ]
}')
quote=$(curl -fsS -H "$auth" --json "$basket" "$api/quotes")
echo "$quote" | jq '{id, subtotalCents, feeCents, totalCents}'
body=$(echo "$quote" | jq '{quoteId: .id, note: "Ring twice"}')
submit_order() {
  curl -fsS -H "$auth" -H 'Idempotency-Key: demo-1' --json "$body" "$api/orders"
}
order=$(submit_order | jq -er .id)
echo "$order"
submit_order | jq -er .id
```

Inspect the new order and accept it. A new pending order and the original settings both start at version 1. If either has changed, review the new state before retrying.

```bash
curl -fsS -H "$auth" "$api/orders?status=active&mode=delivery&limit=5" | jq .
curl -fsS -H "$auth" "$api/orders/$order" | jq .
curl -fsS -H "$auth" --json '{"action":"accept","expectedVersion":1}' "$api/orders/$order/actions" | jq .
curl -fsS -H "$auth" -X PATCH --json '{"expectedVersion":1,"patch":{"prepMinutes":20}}' "$api/settings" | jq .
```

With the model running, request a fee change. Inspect the command before deciding.

```bash
reply=$(curl -fsS -H "$auth" --json '{"message":"Set the delivery fee to €3."}' "$api/assistant")
echo "$reply" | jq '{message, proposal}'
```

Only if the proposal matches your request, confirm it. The last call reads the receipt and can also recover the outcome after a lost response.

```bash
proposal=$(echo "$reply" | jq -er .proposal.id)
curl -fsS -H "$auth" --json '{"decision":"confirm"}' "$api/proposals/$proposal/decision" | jq .
curl -fsS -H "$auth" "$api/proposals/$proposal" | jq .
```

For a price conflict, get a fresh delivery quote, change the delivery fee, then submit that unused quote with a new retry key. The API returns `409 QUOTE_CHANGED` with both prices.

## Development

```sh
pnpm install --frozen-lockfile
pnpm run setup     # writes .dev.vars, starts PostgreSQL 17 with Docker Compose, migrates and seeds
pnpm test
pnpm dev           # Worker on 8787, panel on http://localhost:5173
```

`.dev.vars` holds the database URL, the two demo tokens, `DEMO_NOW` and the model variables. It is created once with random credentials and is never committed. Remove `DEMO_NOW` to run on the real clock. For an existing PostgreSQL server, set `DATABASE_URL` and distinct values for `LINDEN_TOKEN` and `CAIS_TOKEN` in `.dev.vars`, then run `pnpm run setup --external`. Use a dedicated development database. Exported database and token variables take precedence over this file during development. The tests need a role that may create databases.

Run `pnpm orders:reject-due` periodically against the development database to reject overdue pending orders. Concurrent and repeated runs are safe. The demo clock must advance for new deadlines to pass.

After changing [the tables](src/schema.ts), run `pnpm db:generate`. After changing a request or response schema, run `pnpm generate`. `pnpm check:generated` fails when the committed contract or client is out of date. `pnpm eval` runs the model evaluation against the configured endpoint, and `pnpm eval --record` also rewrites `traces/`.

## If something fails

- **Errors in the test log.** The rollback and failure tests log `Request failed` and `Tool failed` on purpose. Judge by the summary line and the exit status.
- **Checksum mismatch.** The review commands refuse a modified package. Extract a fresh copy, or use the development commands.
- **Port in use.** Set `REVIEW_PORT`, `REVIEW_API_PORT` or `REVIEW_MODEL_PORT`, or change the host side of the Docker port mapping.
- **`pnpm run setup` reports another `.dev.vars`.** The Compose volume keeps the password it was created with. Restore the original file. Only for a disposable development database, `docker compose --env-file .dev.vars down --volumes` deletes the local database so setup can start over.
- **Remote access.** Keep the demo on loopback. The panel proxies authenticated API requests, so exposing the panel also exposes that API.
- **Slow first answer.** The first request processes the full prompt. The recorded desktop run averaged about 9 seconds per operator turn, including database setup and checks. Individual requests can take longer.
- **`MODEL_OFFLINE` or `MODEL_ERROR` in the panel.** Check `MODEL_URL`, `MODEL_NAME` and `MODEL_API`. The provider must support tool calls in the selected format. Orders and settings keep working.
- **“No tool was called, so I discarded the reply. Nothing changed.”** The provider ignored the request for a tool call. Use a model and endpoint that support required tool calls.
