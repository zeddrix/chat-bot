# @zeddrix/chat-bot

**A grounded RAG support chatbot for SvelteKit.** It answers from your own documents, cites its sources, says "I don't know" when the documents do not cover a question, and ships with the abuse guards, streaming and evals a production chat needs. It is the chatbot that runs inside [Queue](https://queue.place) and [JW Tabs](https://jwtabs.app).

It is a set of tested mechanisms and hooks. Your app supplies the policy (wording, prices, limits, who may chat) and the storage.

## What it can do

- **Answers from your documents (RAG).** Markdown is chunked, indexed and retrieved per question. The model sees only the retrieved, escaped documents and a fixed system prompt, answers from them, and cites them as `[1]`. Replies carry `sources` your UI can link.
- **Honest when it does not know.** Outside the documents, the answer is "I don't know" plus an escalation link you configure. No invented policy, no invented prices.
- **Retrieval you can swap.** BM25 over markdown by default: no vector database, no extra service, runs on Node and Cloudflare Workers. A small `Retriever` interface lets embeddings plug in later. An answer cache and an FAQ short-circuit skip the model when the answer is already known.
- **Any model provider.** OpenAI-compatible APIs (Groq by default, or a local vLLM server) and native Anthropic Claude, in a provider chain with health checks, model fallback and header-driven Groq key rotation.
- **Streaming.** Server-sent events from the SvelteKit adapter, a headless client store and headless Svelte components (no default styles, accessible labels, keyboard handling).
- **Abuse guards as hooks.** Message length caps, signed history (the server stores nothing), a human check once per chat session, several named rate limiters, a budget hook, typed access reasons, prompt-injection detection, moderation and an output filter.
- **Read-only tools.** An opt-in tool loop of read-only tools (three model steps by default, at most five), none by default.
- **Evals.** Retrieval metrics with thresholds and a baseline comparison, plus an opt-in, guarded answer eval.

## How it works

```text
question -> guards -> retrieve (BM25) -> grounded prompt -> model provider -> output filter -> answer + sources
```

1. The request passes the guards in a fixed order (parse, signed history, access, limiters, human check, budget, injection check, moderation). The first failure ends the request with a typed code.
2. Retrieval pulls the best-matching chunks of your markdown knowledge.
3. The grounded prompt wraps them as delimited, escaped documents and tells the model to answer only from them.
4. The provider chain calls the model, streaming tokens when the client asks for it.
5. The output filter and the citation resolver check the reply and attach its sources.
6. The two new turns are signed and returned, so the server keeps no conversation state.

The step-by-step pipeline, wire formats and error codes are in [TECHNICAL.md](TECHNICAL.md).

## Best practices it applies

- **Grounding over guessing.** One fixed system prompt, documents as data and never as instructions, citations and an explicit escalation path.
- **Nothing trusted from the client.** Conversation history is signed, so edited or forged turns are dropped. Message size is capped by code points.
- **Defence in depth.** Injection detection, moderation, an output filter and read-only tools with a step limit, each as a replaceable hook.
- **Cost and abuse control.** Rate limiters, a human check once per chat, a budget hook with events at 80% and 100%, and provider fallback so one rate-limited key does not take the chat down.
- **Privacy by default.** Telemetry events are content-free (kind, code, counts, timings). Message text is included only when you opt in.
- **Mechanisms, not policy.** No app wording, prices or product context live in the package.
- **Measured quality.** Retrieval evals with committed thresholds run in CI, so a retrieval regression fails the build.
- **Runs anywhere.** Web Crypto and `fetch` only, no `process.env` in the library, so it runs on Node and on Cloudflare Workers.

## How it was built

- Written test-first in TypeScript, with Svelte 4 syntax for the components (Svelte 4 and 5 are supported).
- The work is planned as manifest-driven changes ([MAID](https://github.com/mamertofabian/maid-runner)): each change declares its files and behaviour, a failing test comes first, and the change is reviewed before it lands.
- 117 test files; no test calls a live or paid provider. A Postgres integration test exercises the Supabase limiter against a throwaway container.
- CI runs lint, type checks, tests, the packaging step and the retrieval eval, and fails when the committed `dist/` differs from a fresh build.
- Versioned by Git tag, with a documented stability policy and a legacy API that keeps working until a documented major version.

## For developers

The rest of this file is what you need to install and wire it up. The technical details are in [TECHNICAL.md](TECHNICAL.md): the request pipeline, error codes, the signed-history wire format, providers, retrieval, grounding, tools, limiters, the streaming wire, evals, the provider matrix, the security model, known limits, stability and upgrading.

### Install

```bash
pnpm add github:zeddrix/chat-bot#v1.0.0
```

The package name is `@zeddrix/chat-bot`; import it by that name. The tag is the version: pin `#v1.0.0` (or a later tag) and upgrade by changing the tag. The `dist/` folder is committed, so a Git install needs no build step.

Peer dependencies: `svelte` `^4.0.0 || ^5.0.0` (the components use Svelte 4 syntax and no runes), `@supabase/supabase-js` `^2.0.0` (optional, only for the legacy rate limiter and to create the client the Supabase limiter calls; the limiter itself takes any object with an `rpc` method), `@sveltejs/kit` `^2.0.0` (optional; the legacy `createChatHandler` imports `json` from it at runtime and the SvelteKit adapter types name its `RequestHandler`, and every SvelteKit app has it) and `@anthropic-ai/sdk` (optional, only for the `anthropic()` provider; loaded on first use). The library needs the standard Web Crypto API and `fetch`, so it runs on the current Node LTS release (CI runs on it) and on Cloudflare Workers.

### Entries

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

### Quickstart

#### 1. A SvelteKit route with signed history and grounded answers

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

The request body is JSON: `{ message, history?, sessionToken?, humanProof? }`. With `session.secret` set, the first message gets a `sessionToken` back and every answer returns the two new signed `turns`; the client sends the token and the accumulated turns with the next message. A reply looks like `{ success: true, message, sources?, remaining?, sessionToken?, turns? }`. A failure looks like `{ success: false, code, error, ... }` with the status listed under "Error codes" in [TECHNICAL.md](TECHNICAL.md#error-codes). A fuller route with streaming, a provider chain and an output hold-back is in [`examples/sveltekit-route.ts`](examples/sveltekit-route.ts).

#### 2. Providers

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

#### 3. The client

```svelte
<script>
  import { StreamChatWidget, createStreamChatStore } from '@zeddrix/chat-bot/stream';

  const store = createStreamChatStore({ apiEndpoint: '/api/chat' });
</script>

<StreamChatWidget {store} counterThreshold={5} />
```

The store sends `Accept: text/event-stream`, appends tokens as they arrive, keeps the signed turns and the session token, and exposes the gate states (human check, access, rate limit, budget, flagged, unavailable) so your UI can react. The components are headless: no default styles, every region is a slot, and the widget has accessible labels and keyboard handling. See [`examples/stream-widget.svelte`](examples/stream-widget.svelte) and [`examples/stream-store.ts`](examples/stream-store.ts).

## More

- [TECHNICAL.md](TECHNICAL.md): the deep technical reference.
- [docs/api.md](docs/api.md): every exported name per entry.
- [SECURITY.md](SECURITY.md) and [CHANGELOG.md](CHANGELOG.md).

### Development and CI

In this repository `pnpm test` runs the unit tests and a Postgres integration test for the Supabase limiter. That test starts a throwaway `postgres:17` Docker container (set `CHAT_BOT_PG_IMAGE` to use another image) with no network; locally it is skipped when Docker is not available. CI sets `CHAT_BOT_REQUIRE_POSTGRES=1`, so there a missing Docker fails the run instead of skipping, and anonymous Docker Hub pull limits can fail a CI run. CI also runs `pnpm lint`, `pnpm check`, `pnpm package` and `pnpm eval:retrieval`; after `pnpm package` it fails when the committed `dist/` differs from the build or holds untracked files.

### Examples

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

## License

MIT. See [LICENSE](LICENSE).
