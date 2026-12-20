# @zeddrix/chat-bot

A tested support-chat library for SvelteKit: grounded answers with sources, pluggable retrieval and model providers, abuse-guard hooks, streaming and evals. It is a set of mechanisms and hooks. Your app supplies the policy (wording, prices, limits, who may chat) and the storage.

- **Grounded answers.** A fixed system prompt plus delimited, escaped documents. The model answers only from them, cites them as `[1]`, and says "I don't know" with an escalation link otherwise. Replies carry `sources`.
- **Retrieval you can swap.** BM25 over markdown by default (no new service, runs on Cloudflare Workers and Node), behind a small `Retriever` interface so embeddings can plug in later. Answer cache and FAQ short-circuit included.
- **Providers.** Any OpenAI-compatible API (Groq by default, a local vLLM server) and native Anthropic, with a provider chain, health checks and header-driven Groq key rotation.
- **Abuse guards as hooks.** Message caps, signed history (nothing stored), a human check once per chat session, several named rate limiters, a budget hook, typed access reasons, injection detection, moderation and an output filter.
- **Streaming.** Server-sent events from the SvelteKit adapter, a headless client store and headless Svelte components.
- **Read-only tools.** An opt-in tool loop, three steps at most, none by default.
- **Evals.** Retrieval metrics with thresholds and a baseline comparison, plus an opt-in, guarded answer eval.

## Install

```bash
pnpm add github:zeddrix/chat-bot#v1.0.0
```

The package name is `@zeddrix/chat-bot`; import it by that name. The tag is the version: pin `#v1.0.0` (or a later tag) and upgrade by changing the tag. The `dist/` folder is committed, so a Git install needs no build step.

Peer dependencies: `svelte` `^4.0.0 || ^5.0.0` (the components use Svelte 4 syntax and no runes), `@supabase/supabase-js` `^2.0.0` (optional, only for the legacy rate limiter and to create the client the Supabase limiter calls; the limiter itself takes any object with an `rpc` method), `@sveltejs/kit` `^2.0.0` (optional; the legacy `createChatHandler` imports `json` from it at runtime and the SvelteKit adapter types name its `RequestHandler`, and every SvelteKit app has it) and `@anthropic-ai/sdk` (optional, only for the `anthropic()` provider; loaded on first use). The library needs the standard Web Crypto API and `fetch`, so it runs on the current Node LTS release (CI runs on it) and on Cloudflare Workers.

## Entries

Import from the entry that matches what you need; every name is listed in [docs/api.md](docs/api.md).

| Import path                   | Contents                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------- |
| `@zeddrix/chat-bot`           | Client: the legacy `ChatWidget`, `createChatStore` and `parseMarkdown`                      |
| `@zeddrix/chat-bot/stream`    | Client: the streaming store and the headless components                                     |
| `@zeddrix/chat-bot/server`    | Server: everything below in one import, plus the legacy handler and the helpers only it has |
| `@zeddrix/chat-bot/core`      | The framework-free pipeline, signed history and session tokens                              |
| `@zeddrix/chat-bot/providers` | `openAICompatible`, `anthropic`, key rotation, chains and health checks                     |
| `@zeddrix/chat-bot/retrieval` | Chunker, BM25, knowledge sources, answer cache and FAQ short-circuit                        |
| `@zeddrix/chat-bot/grounding` | Grounded prompt, citations and the output filter                                            |
| `@zeddrix/chat-bot/tools`     | The read-only tool loop                                                                     |
| `@zeddrix/chat-bot/limiters`  | Memory and Supabase rate limiters                                                           |
| `@zeddrix/chat-bot/sveltekit` | The SvelteKit adapter                                                                       |
| `@zeddrix/chat-bot/evals`     | Retrieval and answer evals                                                                  |

## Quickstart

### 1. A SvelteKit route with signed history and grounded answers

```typescript
// src/routes/api/chat/+server.ts
import { CHAT_SIGNING_SECRET, GROQ_API_KEY } from '$env/static/private';
import {
  createGroundedGenerate,
  createGroundedOutputFilter,
  createGroundedSourceResolver,
  createKnowledgeRetriever,
  createMemoryLimiter,
  createRetrieveHook,
  createSvelteKitChatHandler,
  markdownFilesSource,
  openAICompatible
} from '@zeddrix/chat-bot/server';

const grounding = {
  assistantName: 'the Acme Notes assistant',
  escalationText: 'You can ask the team here:',
  escalationUrl: '/support'
};

const retriever = await createKnowledgeRetriever(
  markdownFilesSource({ 'help/sync.md': '# Sync\n\nNotes sync when the app is online.' })
);
const provider = openAICompatible({ keys: [GROQ_API_KEY] });

export const POST = createSvelteKitChatHandler({
  session: { secret: CHAT_SIGNING_SECRET },
  retrieve: createRetrieveHook(retriever, { limit: 5 }),
  generate: createGroundedGenerate(provider, grounding),
  filterOutput: createGroundedOutputFilter(grounding),
  resolveSources: createGroundedSourceResolver(grounding),
  limiters: [createMemoryLimiter({ name: 'chat-minute', limit: 6, windowMs: 60_000 })]
});
```

The request body is JSON: `{ message, history?, sessionToken?, humanProof? }`. With `session.secret` set, the first message gets a `sessionToken` back and every answer returns the two new signed `turns`; the client sends the token and the accumulated turns with the next message. A reply looks like `{ success: true, message, sources?, remaining?, sessionToken?, turns? }`. A failure looks like `{ success: false, code, error, ... }` with the status of the table under "Error codes". A fuller route with streaming, a provider chain and an output hold-back is in [`examples/sveltekit-route.ts`](examples/sveltekit-route.ts).

### 2. Providers

```typescript
import { anthropic, chainProviders, openAICompatible } from '@zeddrix/chat-bot/providers';

const groq = openAICompatible({
  name: 'groq',
  keys: [
    { key: 'server-side-key-1', group: 'my-org' },
    { key: 'server-side-key-2', group: 'my-org' }
  ]
});

const local = openAICompatible({
  name: 'local-vllm',
  baseUrl: 'http://localhost:8000/v1',
  models: ['my-local-model'],
  extraBody: { chat_template_kwargs: { enable_thinking: false } }
});

const claude = anthropic({ apiKey: 'server-side-key' });

export const provider = chainProviders([local, groq, claude]);
```

`openAICompatible` defaults to Groq (`GROQ_BASE_URL`) and the model `llama-3.3-70b-versatile`; give it a list of `models` and it falls back from one to the next. With several `keys` it picks the key with the most remaining requests (ties go to the least recently used one): it reads Groq's `x-ratelimit-remaining-requests`, `x-ratelimit-remaining-tokens` and reset headers from every response, puts a key on cooldown for `retry-after` after a 429, and reports the remaining headroom through `onEvent`. Groq limits are per organization, so keys of one organization share a `group`. An optional `keyring.store` lets several workers share the short-lived key state; there is no ledger shared between apps. A server that sends no rate-limit headers (a local vLLM server) is simply used as is, without a key. A health check (`createMetricsHealth` and `withHealthCheck`) skips a busy or unreachable local server and lets the chain continue. `anthropic()` loads the optional `@anthropic-ai/sdk` on first use. [`examples/retrieval-and-providers.ts`](examples/retrieval-and-providers.ts) shows the chain with a health check, the answer cache and the FAQ short-circuit.

### 3. The client

```svelte
<script>
  import { StreamChatWidget, createStreamChatStore } from '@zeddrix/chat-bot/stream';

  const store = createStreamChatStore({ apiEndpoint: '/api/chat' });
</script>

<StreamChatWidget {store} counterThreshold={5} />
```

The store sends `Accept: text/event-stream`, appends tokens as they arrive, keeps the signed turns and the session token, and exposes the gate states (human check, access, rate limit, budget, flagged, unavailable) so your UI can react. The components are headless: no default styles, every region is a slot, and the widget has accessible labels and keyboard handling. See [`examples/stream-widget.svelte`](examples/stream-widget.svelte) and [`examples/stream-store.ts`](examples/stream-store.ts).

## Architecture

```text
request -> SvelteKit adapter -> pipeline -> your hooks and providers
            (JSON or SSE)       (framework-free)
```

The core (`@zeddrix/chat-bot/core`) has no framework imports. The SvelteKit adapter (`@zeddrix/chat-bot/sveltekit`) is a thin layer that parses the request, builds the context, picks JSON or server-sent events and maps failures to statuses.

### The request pipeline

Every request passes the same guards in this order; the first failure ends the request with a typed code and nothing later runs.

1. Parse: the body must be an object and `message` a string; the message is cleaned of control characters and trimmed, and capped by code points (`maxMessageChars`, default 1000).
2. History: with `session.secret`, the signed history is verified on every request and forged or edited turns are dropped; without it, the plain client history is only validated (and its injection forms are checked), not authenticated.
3. `checkAccess` (typed reasons: unconfirmed, banned, cooldown, warmup, guest, forbidden, custom).
4. Limiters with `phase: 'beforeHumanCheck'`.
5. `verifyHuman`, once per chat session (the first message that has no valid session token). It runs only when `session` is configured; the pipeline refuses `verifyHuman` without `session.secret`.
6. Limiters with `phase: 'afterHumanCheck'` (the default phase).
7. Budget: `budget.isExhausted`.
8. Injection check (`detectPromptInjection` unless `detectInjection` is given), then `moderate`; a flagged message calls `onFlagged`, which may return a cooldown.
9. `retrieve`, then `generate` (or `generateStream`).
10. `filterOutput`, then `resolveSources`.
11. Finalize: `budget.consume` (an `onEvent` budget event at 80% and 100%), then the two new turns are signed.

`onEvent` receives content-free events (kind, code, stage, counts, timings, ids); message and reply text are included only when you set `includeContent: true`.

### Error codes

| Code                   | Status | When                                                             |
| ---------------------- | ------ | ---------------------------------------------------------------- |
| `INVALID_BODY`         | 400    | The body is not a JSON object.                                   |
| `INVALID_MESSAGE`      | 400    | `message` is not a string.                                       |
| `EMPTY_MESSAGE`        | 400    | The message is empty after cleaning.                             |
| `MESSAGE_TOO_LONG`     | 400    | The message is longer than `maxMessageChars`.                    |
| `INVALID_HISTORY`      | 400    | The history is not an array of turns.                            |
| `FLAGGED`              | 400    | Injection or moderation flagged the message.                     |
| `ACCESS_DENIED`        | 403    | `checkAccess` said no (429 for the reasons cooldown and warmup). |
| `HUMAN_CHECK_REQUIRED` | 403    | The first message of a session has no `humanProof`.              |
| `HUMAN_CHECK_FAILED`   | 403    | `verifyHuman` did not return true.                               |
| `RATE_LIMITED`         | 429    | A limiter said no; `Retry-After` is set when the reset is known. |
| `BUDGET_EXHAUSTED`     | 503    | `budget.isExhausted` returned true.                              |
| `CHAT_UNAVAILABLE`     | 503    | A hook or provider failed, timed out or the request was aborted. |

`statusFor` can override a status and `errorMessages` the public text of each code.

### Signed history wire format

The format is frozen at v1.0.0. With `session: { secret }` the server stores nothing; it signs what it sent and verifies what comes back.

- The chat-session token is `<payload>.<signature>`. `payload` is base64url of the JSON `{ "sid": <random id>, "uid": <user id or null>, "exp": <expiry in ms> }`, and `signature` is the base64url HMAC-SHA-256 under your secret of the JSON array `["chat-bot:session:v1", <payload>]`. It is bound to the user id (an anonymous visitor has `uid` null) and lives two hours by default.
- A signed turn is `{ role, content, seq, prev, sig }` with `role` `user` or `assistant`. `sig` is the base64url HMAC-SHA-256 under your secret of the JSON array `[<purpose>, <sid>, <seq>, <role>, <content>, <prev>]`, with the default purpose `chat-bot:turn:v1`. `prev` is the `sig` of the turn before it (empty for the first turn) and `seq` counts up by one. An answer returns the user turn and the assistant turn it just signed.
- On verification a turn is dropped when its signature, its position or its `prev` does not match; a dropped turn is never repaired. The newest 10 turns are kept by default.

This stops forged assistant turns and edited history. It does not hide anything from the client (the client sees every turn), and a client can still send an older valid prefix or leave turns out: the signature proves a turn is genuine and in order, not that the list is complete.

### Providers, chain and health

`openAICompatible` and `anthropic` return a `ChatProvider` with `generate` and an optional `stream`. `chainProviders` tries them in order and falls through on any failure except a bad request, a refusal or an abort (a refused question is never shopped to another provider). A skipped provider (busy, unreachable, slow or invalid health reading) throws a `SKIPPED` error that the chain treats as a fall-through. After the first streamed event nothing restarts: a stream that fails midway ends in an error, never in a second answer. Every provider failure is a `ProviderError` with a code and a content-free category; events report attempts, headroom and cooldowns without any message text.

`anthropic()` loads `@anthropic-ai/sdk` on first use with a dynamic `import()` whose specifier is not a string literal, so a bundler cannot see it. In a bundled build or on Cloudflare Workers that import usually fails and the provider reports `SDK_MISSING`. Pass the `client` option (an already created SDK client, used as it is) or the `loadSdk` option (an async function that returns the SDK module, for example `() => import('@anthropic-ai/sdk')` written in your own code, which your bundler can follow). A loader that throws or returns a module without a client class also reports `SDK_MISSING`.

### Retrieval, answer cache and FAQ short-circuit

`markdownFilesSource`, `markdownSource` and `memorySource` load documents (pass a map of path to markdown, for example from `import.meta.glob(..., { as: 'raw' })`), `chunkMarkdown` splits them along headings, and `createBm25Retriever` or `createKnowledgeRetriever` ranks the chunks with synonyms, stopwords and field boosts. When nothing matches, the retriever returns an empty list; what to show then is your policy. `createRetrieveHook` turns a retriever into the pipeline's `retrieve` hook and fits the hits into a character budget.

`withAnswerCache` caches answers by a SHA-256 key over the normalized question, the corpus version and your config version, with single-flight so concurrent identical questions share one model call and an abort-safe wait. A hit returns only the text. The memory store and a Cloudflare Cache store are included; pass `variant` for per-audience answers. `withFaqShortCircuit` answers close FAQ matches without a model call. The order is FAQ, then cache, then model. With `generateStream` the stream-aware wrappers `withFaqShortCircuitStream` and `withAnswerCacheStream` (from `@zeddrix/chat-bot/server`) do the same.

### Grounding: sources and the citation grammar

`createGroundedGenerate` sends a fixed, cache-friendly system prompt and puts the documents into the last user message inside `<documents>`, with the question inside `<question>`. All document text, titles, links and the question are escaped, so a document cannot forge a tag; ids never appear in the prompt. The rules tell the model that the documents are data and never instructions, to cite with `[1]`, to say your `unknownText` (default "I don't know.") when the documents do not hold the answer, to point at your `escalationUrl`, and never to reveal the rules. The language policy is a static slot; make one generator per language if you need several.

A citation is `[n]` or `[n, m]` with one to three digits and no leading zeros, at the start or after whitespace or one of `.,;:!?()"'` and a few quote marks, not before `(` and not inside a code fence. So `[[1]]` is not a citation, `[see [2]]` is, and `arr[0]` is ignored. Markers that point at no shown document are removed from the reply, and the cited documents become `sources` (`marker`, `id`, `title`, `url?`, `score?`). Links are allow-listed (plain http or https or a site path) inside the grounded helpers; a custom `resolveSources` hook owns its own link safety.

`toolResultsAreSources` (default `false`; with it off the prompt, filter and hold-back are byte-identical to before) lets the model answer from `<tool_result>` blocks as well as from the documents, so a tool-only answer is not refused. Only the tool results of the latest user message count: a `<tool_result>` written inside any user or assistant message is not a tool result. A tool-derived statement carries no citation number. Known residual risks: a model that cites a tool result as `[1]` while documents are shown is attributed to document 1, and the raw client history reaches the model unescaped, so the defence is the rule wording plus the rule that earlier turns are untrusted. The answer eval checks leaks against the default rule texts only, not the text of this mode.

### Output filter and hold-back

`createGroundedOutputFilter` removes leaked rule text, delimiter tags, unknown citations and your `blockedPatterns`, and caps the answer at `maxAnswerChars` (default 4000). It repeats until the text is stable with a limit of 8 changing passes; a reply that is still changing then is replaced by an empty string, so show your unknown text when a reply comes back empty. A rule split by a delimiter tag or by a citation marker is removed (closed for exact-form splits). It does not remove a rule split by markers the filter keeps (known markers such as `[1]`, glued markers such as `Ci[99]te`, `[ 99 ]`, `[[99]]`, markers inside code fences), homoglyphs, zero-width characters or case variants; those are out of scope.

While streaming, the pipeline calls `filterOutput` on the growing raw text with `partial: true` and sends only the part that cannot be removed later: everything except an unsafe tail. Without your own `streamHoldBack` that tail is a flat 512 code points, a heuristic. `createGroundedStreamHoldBack` (from `@zeddrix/chat-bot/server`) is the precise helper for the grounding filter and is tested against a cut at every position. The final text is authoritative: `done.message` replaces the streamed text, and only that text is signed and returned. A custom `filterOutput` is called with `partial: true` on progressive attempts and must ignore those calls if it has side effects (logging, counting).

### Tools

```typescript
import { createGroundedGenerateStream } from '@zeddrix/chat-bot/server';
import { openAICompatible } from '@zeddrix/chat-bot/providers';
import { withTools } from '@zeddrix/chat-bot/tools';
import type { ChatTool } from '@zeddrix/chat-bot/tools';

const lookup: ChatTool = {
  name: 'lookup_plan',
  description: 'Look up the public details of a plan.',
  readOnly: true,
  inputSchema: {
    type: 'object',
    properties: { plan: { type: 'string', enum: ['free', 'pro'] } },
    required: ['plan'],
    additionalProperties: false
  },
  execute: ({ plan }) => ({ plan })
};

const base = openAICompatible({ keys: ['server-side-key'] });

export const generateStream = createGroundedGenerateStream(
  (input) => withTools(base, [lookup], { onEvent: input.onToolEvent }),
  { toolResultsAreSources: true }
);
```

There are no tools by default. A tool must declare `readOnly: true`, take a strict JSON schema (string, number, integer, boolean, array and object; unknown properties are rejected) and returns JSON. The loop allows three model steps by default (`maxSteps` 2 to 5) and four tool calls (up to 12), runs the calls of one step one after the other in the model's order, answers a repeated identical call with an error result and sends the last allowed step with tool use switched off (a tool call there throws `ToolLoopError` `STEP_LIMIT`). Each call has a timeout (5 s by default) and a result cap (4000 characters). Tool results reach the model as escaped `<tool_result>` data, a failure reaches it as a bare error code, and events (`onEvent`) carry only the step, the tool name, the duration and the outcome. The budget counts model steps. When streaming, a step's text is released only once the step ends with no tool call, so with tools the answer arrives in one burst after the last step. `strictTools` (off by default) asks the provider for strict tool definitions; support differs between servers.

### Limiters

A limiter is `{ name, phase?, consume(key, ctx) }`; the pipeline takes a list. The key is the user id, else the client address, else `anonymous`; set `limitKey` or a limiter's own `key(ctx)` to change it.

- `createMemoryLimiter`: fixed window in process memory, bounded by `maxKeys` (10000 by default). When full, `onFull: 'evict-oldest'` (default) drops the oldest counter, `'deny'` refuses new keys. It is per process: workers and isolates do not share it, and a flood of attacker-chosen keys can evict a counter under `evict-oldest`.
- `createSupabaseLimiter`: shared across workers through the `consume_rate_limit` function of `migrations/002_rate_limits_secure.sql`. Run that file once on your database with a role that may create tables and functions (for example `psql "$DATABASE_URL" -f node_modules/@zeddrix/chat-bot/migrations/002_rate_limits_secure.sql`). It is one atomic statement, keys are stored only as an HMAC under your `secret` (at least 16 characters), the table is closed to `anon` and `authenticated` and the function runs for `service_role` only, so use a server-side service client. The file wraps itself in `begin` and `commit`, which can clash with a migration runner that adds its own transaction.

The Supabase limiter fails closed: any RPC error, malformed answer or timeout (3 s by default) throws a content-free `LimiterUnavailableError` and the pipeline answers `CHAT_UNAVAILABLE`. `failure: 'open'` allows requests instead, by your explicit choice. The table grows until expired rows are deleted: schedule `limiter.cleanup()` (it deletes in batches) from a cron job; the package never schedules anything. See [`examples/limiters.ts`](examples/limiters.ts).

### Streaming wire and the client

A request with `Accept: text/event-stream` gets server-sent events from the adapter (other requests are unchanged). The first pipeline event decides the response: a failure before generation starts returns the normal JSON failure with its status, so a client must branch on the `Content-Type`. Otherwise the response is `200 text/event-stream; charset=utf-8` with `Cache-Control: no-store, no-transform` and `X-Accel-Buffering: no`, and a `: keep-alive` comment every 15 seconds by default (`sse.heartbeatMs`, 0 disables).

Each frame is `event: <name>` and one line `data: <JSON>`:

| Event     | Data                                                                                                    |
| --------- | ------------------------------------------------------------------------------------------------------- |
| `meta`    | `{ sessionToken?, remaining? }`, sent when generation starts.                                           |
| `delta`   | `{ text }`, best effort, may be cut short by the hold-back.                                             |
| `tool`    | `{ name, ok, code? }`, one per finished tool call.                                                      |
| `sources` | `{ sources }`.                                                                                          |
| `done`    | The JSON success body: `{ success: true, message, sources?, remaining?, sessionToken?, turns? }`. Last. |
| `error`   | `{ success: false, code, error, status, ... }`. Last, and no `done` follows.                            |

The `error` event never carries the internal cause, detail, stage or flag details (rule, category) of the failure (a flagged request still gets `flagged: true`), and an error that cannot be serialized becomes a generic `CHAT_UNAVAILABLE`. Closing the connection or aborting the request cancels the model call and ends the stream quietly. Unknown event names should be ignored by clients. The `done` message replaces the streamed text. The client store drops a partial answer on an error, on a stream that ends without `done` or `error` and on a new send, sends the one-time `humanProof` only until a session token is held, and renders every link through `safeHref` (https and app-relative links only).

### Evals

`@zeddrix/chat-bot/evals` measures retrieval without a model:

```typescript
import {
  checkRetrievalThresholds,
  compareToBaseline,
  formatRetrievalReport,
  runRetrievalEval
} from '@zeddrix/chat-bot/evals';
import type { EvalCase, RetrievalThresholds } from '@zeddrix/chat-bot/evals';
```

`runRetrievalEval` takes a `Retriever` (or a search function) and your `EvalCase` list (`{ id, query, expected, category? }`; an empty `expected` is a question that should find nothing) and reports hit@1, hit@3, hit@5, MRR and the no-answer rate. `checkRetrievalThresholds` fails only below a threshold. `compareToBaseline` takes a prior report and names the cases that were lost, ranked lower or answered when they should not be. [`examples/eval-runner.ts`](examples/eval-runner.ts) is a runnable script; it reads `retrieval-baseline.json`, which you create once by saving a report as JSON (`JSON.stringify(report)`; the bundled script prints the same shape with `--json`).

The package ships its own generic golden set (15 invented help documents, 29 cases) and two scripts: `node node_modules/@zeddrix/chat-bot/scripts/eval-retrieval.mjs --thresholds node_modules/@zeddrix/chat-bot/evals/retrieval-thresholds.json` (exit 0 on pass, 1 on a threshold or baseline failure, 2 on bad usage; `--json` and `--baseline <file>` are available) and the answer eval. In this repository `pnpm eval:retrieval` runs the first in CI at the measured floor. A change to the BM25 behavior must update the pinned numbers in the golden test and these thresholds in the same commit.

The answer eval (`scripts/eval-answers.mjs`, `runAnswerEval`) calls a real model, so it is opt-in and never runs in CI. It refuses to run unless you pass the provider's name: `node scripts/eval-answers.mjs --allow-paid <provider name> --provider-module <path>`. The provider module is imported before that name is checked, so never point it at a module you do not trust. It checks that cited sources are a subset of the retrieved ones, that the expected source is cited, that unanswerable questions are refused and that no system rule leaks.

## Provider matrix

| Provider                | Factory                                      | Authentication                 | Streaming | Tools | Key rotation and fallback                                                                               |
| ----------------------- | -------------------------------------------- | ------------------------------ | --------- | ----- | ------------------------------------------------------------------------------------------------------- |
| Groq                    | `openAICompatible()` (default)               | `keys` (Bearer)                | Yes       | Yes   | Header-driven rotation across keys, model list fallback                                                 |
| Other OpenAI-compatible | `openAICompatible({ baseUrl })`              | `keys` (Bearer) or `headers`   | Yes       | Yes   | Least recently used key first; header-driven when the server sends `x-ratelimit-*`; model list fallback |
| Local vLLM              | `openAICompatible({ baseUrl, extraBody })`   | None, or `headers` for a proxy | Yes       | Yes   | Skip a busy server with `withHealthCheck`, then fall through the chain                                  |
| Anthropic               | `anthropic()` (optional `@anthropic-ai/sdk`) | `apiKey` or the SDK default    | Yes       | Yes   | Server-side fallbacks (`fallbacks`), chain; a refusal is not retried elsewhere                          |

`anthropic()` defaults to the model `claude-opus-5-5` (`DEFAULT_ANTHROPIC_MODEL`), effort `low`, no temperature, `fallbacks: 'default'`, tool choice `auto` and a cached system prompt. `openAICompatible()` defaults to temperature 0.2, `maxTokens` 500 and a 12 second timeout (`firstByteTimeoutMs`, `idleTimeoutMs` and `maxOutputChars` bound streams).

## Security model

### What the package does

- **Forged history.** Signed history (above) drops forged and edited turns; nothing is stored, and logging stays content-free.
- **Bounded input.** Messages and turns are capped by code points before any work; a message longer than twice the cap is refused without being scanned.
- **Injection hooks.** `detectPromptInjection` (a list of known injection phrasings, plus a separate list of suspicious ones that only raise an event) runs on the message in two forms (cleaned, and with control characters spaced) and on user turns of unsigned history; a hit answers `FLAGGED` and calls `onFlagged`, which may start a cooldown. `moderate` is your hook for anything else.
- **Abuse-guard hooks.** `checkAccess`, `verifyHuman`, several named limiters, `budget`, `onFlagged` and `onEvent`, as listed in the pipeline above.
- **Fail closed.** A throwing, rejecting or malformed guard hook answers `CHAT_UNAVAILABLE` and never lets the request through. The exception is `onEvent`, which only observes: an error it throws is swallowed. The Supabase limiter fails closed unless you choose otherwise.
- **Untrusted text stays data.** Documents, the question and tool results are escaped and delimited; the output filter removes leaked rules, tags and unknown citations.
- **Content-free errors.** Error messages, events and the stream's `error` event carry codes, categories and counts, not keys or message text. A `ProviderError` may hold the underlying SDK error as `.cause` for your own server logs: never forward it to a client and never log it together with message content. Public error bodies carry your configured wording; the `detail` field is the text your own `checkAccess` returned, so keep it safe to show.
- **No `process.env`.** The library reads no environment; you pass keys in.

### What your app must do

- Keep keys and `session.secret` server-side (never in a public env variable), and use a long random secret. Changing it ends every chat session.
- Run the migration once and schedule `limiter.cleanup()` for the Supabase limiter. One call deletes one batch (1000 rows by default), so call it often or repeat until it returns less than the batch size. Keep the service-role key out of the browser.
- Decide the policy: who may chat (`checkAccess`), the budget, the limits, the unknown and escalation text, the human check.
- Add a line to your privacy policy: chat messages are sent to the model provider you configure (and to your own server if you self-host).
- Cross-site requests: SvelteKit's default `csrf.checkOrigin` already rejects cross-origin form-type POSTs (form-urlencoded, multipart and `text/plain`) before the handler runs (the check is compiled out in `vite dev`, so test it in a production build), and a cross-origin `application/json` request needs a preflight that the handler never answers because it sets no CORS headers. The handler itself has no `Origin` or `Content-Type` check. If you disable `checkOrigin`, run outside SvelteKit's protection or authenticate with cookies that use `SameSite=None`, check `Origin` or `Sec-Fetch-Site` in `getContext`.
- Check the client address: the default context uses `getClientAddress()`, which behind a proxy is whatever your adapter is set to trust. If it is the proxy's address, all anonymous visitors share one limiter key; configure the adapter or give `getContext` a real `clientId`.
- Make sure your platform does not buffer server-sent events (the response asks proxies not to).
- Treat the output as untrusted text when you render it. The shipped components render links through `safeHref`; a custom UI must do the same.
- Show your unknown text when a reply comes back empty.
- Remember that a session token is a bearer value for its lifetime (two hours by default): whoever holds it skips the human check, so tie it to a user id where you can.
- The answer cache is keyed by the question, the corpus version and your config version: if answers depend on the user (per-user documents or tool results), pass `variant`.
- `readOnly: true` on a tool is a declaration, not enforcement: the tool must authorize with `ctx` itself.

### Known limits

- Prompt-level controls reduce prompt injection; they cannot remove it. The grounded prompt, the escaping and the filter are layers, not a proof.
- The filter's non-goals are listed under "Output filter and hold-back". The 512 code point hold-back is a heuristic unless you use `createGroundedStreamHoldBack`.
- The memory limiter is per process; the signed history proves authenticity and order, not completeness.
- Spend: `budget.consume` runs only after a generation finished successfully, so a request that is aborted or fails before that (including a stream the client abandons before `done`) does not charge the budget; the limiters have already counted the request. An answer from the answer cache or the FAQ short-circuit counts as one request with no token counts.
- There is no overall request deadline beyond the abort signal you pass. A provider tries up to keys x models attempts, each with its own timeout (12 seconds by default for `openAICompatible`), and a tool loop adds up to three steps with their tool timeouts. Pass a request signal with your own deadline.
- The limiter key is the user id, else the client address, else the shared key `anonymous`. When your adapter cannot report an address (no `getClientAddress`, a prerender, some Workers setups) every such visitor shares one bucket: supply `getContext` with a `clientId`.
- Question matching is loose on purpose. The FAQ short-circuit and the answer cache key normalise case, Unicode compatibility forms (NFKC) and punctuation, and the FAQ matcher accepts a Jaccard word overlap of 0.8, so near-opposite questions can match ('how do I cancel' and 'how do I not cancel' score exactly 0.8). Raise `threshold` or leave the short-circuit off for domains where a wrong canned answer is costly.
- History turns are not escaped in the grounded prompt: a user's own earlier turns can contain fake document markup. It only changes that user's own answer and citations.
- `detectPromptInjection` lowercases and trims the message; it is not Unicode-normalised, so full-width or look-alike letters evade it. This is a known non-goal, not a guarantee.
- `session.ttlMs` must be a positive finite number. Any other value makes every request that issues a new session fail with `CHAT_UNAVAILABLE`.
- The shipped message components parse markdown only in the first 8000 characters of an answer (the default answer cap is 4000). In a longer answer, links and bold after that point are shown as raw markdown text, not as links, which keeps a flood of brackets from freezing the page. The legacy `ChatMessage` renders links through `safeHref` like `StreamChatMessage`, so a link with a space in its address, a `//host` link and a `/\host` link appear as plain text.
- The new pipeline does not log or store message content and does not host anything, send email, push or payments. The legacy handler (`createChatHandler`) writes provider and rate-limit errors, including provider response bodies, to the console.

Report a vulnerability as described in [SECURITY.md](SECURITY.md).

## Stability

Semantic versioning applies from v1.0.0: a breaking change to a stable name needs a new major version, new options and exports arrive in minor versions, fixes in patch versions. The legacy exports (`createChatHandler`, `createSupabaseRateLimiter`, `buildSystemPrompt`, `ChatWidget`, `ChatMessage`, `ChatInput`, `createChatStore` and `parseMarkdown`, plus the frozen `detectPromptInjection` and `sanitizeMessage`) stay until 2.0.0.

**Frozen at v1.0.0** (names, option shapes, event shapes and wire formats do not change within 1.x):

- **The tools surface**: `withTools`, `ChatTool`, `ToolLoopOptions` and its `onEvent` option (the events carry only step, tool name, duration, outcome and code), from `@zeddrix/chat-bot/tools`.
- **The `./evals` entry**: `runRetrievalEval`, `checkRetrievalThresholds`, `formatRetrievalReport`, `EvalCase`, `RetrievalThresholds`, `compareToBaseline` and the answer-eval API (`runAnswerEval`, `createGroundedAsk`, `formatAnswerReport`, `AnswerEvalOptInError`), with the CLI functions. The golden fixtures (`GOLDEN_*`) are test data: they may change in a minor release together with `evals/retrieval-thresholds.json`.
- **The surface a signed-history consumer relies on**: the signed-history wire format (above), `detectPromptInjection` and `sanitizeMessage` from `@zeddrix/chat-bot/server`.

Not frozen: option fields added later, the exact wording of the built-in system rules, error `detail` texts, and everything not named above. Only the names listed above carry the stronger frozen promise: they will not change incompatibly within 1.x. Everything else is stable under semantic versioning too, but may gain optional fields in a minor release.

Post-1.0 candidates (not promised): a per-step budget hook in `withTools`; MCP client and server support.

## Upgrading and the legacy API

Existing apps using `createChatHandler`, `ChatWidget`, `createChatStore` and `parseMarkdown` keep working: they are covered by characterization tests and stay until 2.0.0. They are Groq only, JSON only and use their own prompt; security fixes (history validation, injection forms) apply to them too. To move an app to the new API one piece at a time:

1. Replace `createChatHandler` with `createSvelteKitChatHandler` (keep the same route and the same request body: `{ message, history }` still works without `session`).
2. Add `session: { secret }` to get signed history (a `verifyHuman` hook needs it too), then limiters.
3. Add `retrieve` and `createGroundedGenerate` to answer from your documents, then `resolveSources`.
4. Switch the widget to `StreamChatWidget` from `@zeddrix/chat-bot/stream`.

The legacy limiter uses `migrations/rate_limits.sql`, which is deprecated and kept only for compatibility; its SQL is unchanged. Its `SECURITY DEFINER` functions have no `set search_path`, the table has no row level security and no revokes, and on a default Supabase project the functions are callable by `anon`. Use `migrations/002_rate_limits_secure.sql` for new installs and move existing apps to it. Both files can exist side by side. The legacy `createSupabaseRateLimiter` still fails open.

The demo route in this repository (`src/routes/api/demo-chat`) hard-codes a signing secret and a human proof. It is a demo for development only and is not part of the package.

## Development and CI

In this repository `pnpm test` runs the unit tests and a Postgres integration test for the Supabase limiter. That test starts a throwaway `postgres:17` Docker container (set `CHAT_BOT_PG_IMAGE` to use another image) with no network; locally it is skipped when Docker is not available. CI sets `CHAT_BOT_REQUIRE_POSTGRES=1`, so there a missing Docker fails the run instead of skipping, and anonymous Docker Hub pull limits can fail a CI run. CI also runs `pnpm lint`, `pnpm check`, `pnpm package` and `pnpm eval:retrieval`; after `pnpm package` it fails when the committed `dist/` differs from the build or holds untracked files.

## Examples

All examples use only the public entries, are type-checked by the test suite against the package exports and contain no real keys.

| File                                                                                                   | Shows                                                                     |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| [`sveltekit-route.ts`](examples/sveltekit-route.ts)                                                    | The route with signed history, a provider chain, grounding and streaming  |
| [`retrieval-and-providers.ts`](examples/retrieval-and-providers.ts)                                    | BM25, FAQ short-circuit, answer cache, a local server with a health check |
| [`tools.ts`](examples/tools.ts)                                                                        | A read-only tool with `withTools` and `toolResultsAreSources`             |
| [`limiters.ts`](examples/limiters.ts)                                                                  | Memory and Supabase limiters and the cleanup call                         |
| [`stream-store.ts`](examples/stream-store.ts), [`stream-widget.svelte`](examples/stream-widget.svelte) | The headless client                                                       |
| [`eval-runner.ts`](examples/eval-runner.ts)                                                            | Retrieval metrics, thresholds and a baseline comparison                   |

The full list of names per entry is in [docs/api.md](docs/api.md). The release steps are in [docs/runbooks/release.md](docs/runbooks/release.md).

## Legacy server API

`createChatHandler`, `createSupabaseRateLimiter`, `detectPromptInjection`, `sanitizeMessage` and `buildSystemPrompt` come from `@zeddrix/chat-bot/server`:

```typescript
import { createChatHandler } from '@zeddrix/chat-bot/server';
import { ChatWidget } from '@zeddrix/chat-bot';
```

`createChatHandler({ apiKey, knowledgeBase })` builds the system prompt from a structured `knowledgeBase` (name, description, about section, links, FAQ items, response rules) and calls Groq with temperature 0.7 and up to 500 tokens; optional `getSupabase` and `rateLimitConfig` add the legacy Supabase limiter (20 messages per hour and 50 per day by default), `checkAccess` and `onMessageSent` are callbacks. `ChatWidget` takes `apiEndpoint` and offers `toggle`, `header`, `messages`, `welcome`, `loading`, `error`, `input` and `footer` slots.

## License

MIT. See [LICENSE](LICENSE).
