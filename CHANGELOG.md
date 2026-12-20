# Changelog

All notable changes to `@zeddrix/chat-bot` are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-20

The first stable release. The package grows from a Groq-only chat handler into a tested support-chat library with grounded answers, retrieval, several providers, abuse-guard hooks, streaming and evals. Every existing export keeps working.

### Added

- A framework-free pipeline (`@zeddrix/chat-bot/core`) with a fixed guard order: message cap, signed history, access check, limiters, human check, budget, injection and moderation hooks, retrieval, generation, output filter and source resolution. Failures are typed error codes with a content-free event for each request.
- Signed history: an HMAC-signed chat-session token and signed turns, so forged or edited turns are dropped and the server stores nothing. The wire format is frozen for 1.x.
- A thin SvelteKit adapter (`@zeddrix/chat-bot/sveltekit`) with JSON responses and server-sent events, selected by the `Accept` header, with heartbeats, cancellation and redacted error events.
- Providers (`@zeddrix/chat-bot/providers`): `openAICompatible` for Groq and other OpenAI-compatible APIs including a local vLLM server, with header-driven key rotation, a model fallback list, timeouts, streaming and tool calls; `anthropic` for native Anthropic through the optional `@anthropic-ai/sdk` peer; `chainProviders`, `createMetricsHealth` and `withHealthCheck` to skip a busy or unreachable local server.
- Retrieval (`@zeddrix/chat-bot/retrieval`): a heading-aware markdown chunker, a BM25 retriever with synonyms, stopwords and field boosts behind a `Retriever` interface, knowledge sources, a context budget, a corpus version hash, an answer cache with single-flight (memory and Cloudflare Cache stores) and a FAQ short-circuit, with stream-aware variants for `generateStream`.
- Grounded prompting (`@zeddrix/chat-bot/grounding`): a fixed system prompt, delimited and escaped documents, a citation grammar, `sources` in every reply, an output filter that removes leaked rules, delimiter tags, unknown citations and blocked phrases, and a precise stream hold-back helper. The option `toolResultsAreSources` lets tool results count as sources next to the documents.
- Streaming: `ChatPipeline.stream`, provider streams for both provider families, and a hold-back that withholds the unsafe tail of the text (a 512 code point heuristic by default, a precise helper for the grounding filter).
- Read-only tools (`@zeddrix/chat-bot/tools`): `withTools` with strict argument schemas, at most three steps by default, sequential calls, bounded results and no tools unless you pass them. The tools surface is frozen for 1.x.
- Limiters (`@zeddrix/chat-bot/limiters`): a bounded in-memory limiter and a Supabase limiter backed by `migrations/002_rate_limits_secure.sql` (atomic, row-level security on, keys stored as keyed hashes, fail closed by default).
- A headless streaming client (`@zeddrix/chat-bot/stream`): `createStreamChatStore` and five headless Svelte 4 components with labels, accessibility helpers and safe link rendering.
- Evals (`@zeddrix/chat-bot/evals`): retrieval metrics (hit@1/3/5, MRR, no-answer rate), thresholds, a baseline comparison, a generic golden set, the `eval:retrieval` script and an opt-in, guarded answer eval. The entry is frozen for 1.x.
- Documentation: a rewritten README, an API reference, this changelog, a security policy, runnable-by-reading examples that the test suite type-checks, and a release runbook.

### Changed

- The package version is `1.0.0`; the package now ships its documentation, migrations, the eval thresholds and the two eval scripts.
- The legacy `createChatHandler` reports a remaining-message count only when the limiter returns a finite number, so an allowed request is no longer answered with a 503 because the count is unknown.
- `@sveltejs/kit` `^2.0.0` is now declared as an optional peer dependency: the legacy server handler imports `json` from it at runtime.
- The legacy `ChatMessage` (and so `ChatWidget`) renders links through `safeHref`, like `StreamChatMessage`: a protocol-relative link (`//host`), a backslash link and a link with a space in its address now appear as plain text. A link whose address has a space is a visible change from earlier builds.
- The shipped message components parse markdown only in the first 8000 characters of an answer; links and bold after that point are shown as raw markdown text. Answers up to the default 4000 character cap are unaffected.
- CI fails when the committed `dist/` differs from a fresh build or holds untracked files.

### Security

- History validation and the dual-form injection check apply to the legacy handler too.
- Error messages, events and streaming error frames are content-free: codes, categories and counts only. A `ProviderError` may hold the underlying SDK error as `.cause` for your own server logs; do not forward it to clients.
- Model output can no longer turn a `//host` link into a clickable external link in the legacy message component, and a flood of brackets can no longer stall rendering of a streamed answer.
- The new pipeline reads no environment variables, stores no message content and logs none; the legacy handler still logs provider errors to the console.

[1.0.0]: https://github.com/zeddrix/chat-bot/releases/tag/v1.0.0
