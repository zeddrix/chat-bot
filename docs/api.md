# API reference

One section per package entry. Every runtime name an entry exports is listed here, grouped by purpose, and every listed name resolves through that entry (a test imports each one). Types are listed where they matter for the groups. For the story around these names read the [README](../README.md).

Entries marked server-only must never be imported into browser code. `@zeddrix/chat-bot/server` re-exports every name of `./core`, `./providers`, `./retrieval`, `./grounding`, `./tools`, `./limiters` and `./sveltekit`, so an app can import everything server-side from one place; the names below that only `./server` has are listed in its section.

## `@zeddrix/chat-bot`

The client entry (Svelte 4 syntax components and the legacy store). Importing it in server code is safe but pointless.

- `ChatWidget`, `ChatMessage`, `ChatInput`: the legacy headless components; they keep working and talk to the legacy JSON endpoint.
- `createChatStore`: the legacy chat store (JSON only, no streaming).
- `parseMarkdown`: the small markdown to segments parser the legacy message component uses.
- `ChatStoreInstance`, `ChatMessageType`, `ChatApiRequest`, `ChatApiResponse`, `ChatStoreConfig`, `KnowledgeBase`, `ContentSegment`: types of that surface.

## `@zeddrix/chat-bot/stream`

The streaming client: a headless store, headless components and small helpers. Browser side.

- `StreamChatWidget`, `StreamChatMessage`, `StreamChatInput`, `StreamChatSources`, `StreamChatToolCards`: the headless components (no default styles; every region is a slot).
- `createStreamChatStore`: the store behind them; consumes the streaming wire and the JSON failure bodies.
- `DEFAULT_STREAM_CHAT_LABELS`, `resolveLabels`: every user-visible string of the components, overridable per key.
- `submitIntent`, `isDismissKey`, `focusWhen`: keyboard and focus helpers the components use, exported so a custom input behaves the same.
- `safeHref`: the link filter (https and app-relative links only) used for every rendered link.
- `StreamChatConfig`, `StreamChatState`, `StreamChatStore`, `StreamChatActions`, `StreamChatMessageType`, `StreamChatError`, `StreamChatErrorCode`, `StreamChatGate`, `StreamChatGateKind`, `StreamChatPhase`, `StreamChatTool`, `StreamChatLabels`: the store and component types.

## `@zeddrix/chat-bot/core`

The framework-free pipeline and the signed-history primitives. Server-only.

- `createChatPipeline`: builds `{ handle, stream }` from a `ChatPipelineConfig`; the request guards run in a fixed order.
- `DEFAULT_MAX_MESSAGE_CHARS`: the default message cap in code points.
- `createSignedHistory`, `CHAT_HISTORY_MAX_TURNS`: sign and verify a chain of turns for one chat session.
- `issueChatSession`, `readChatSession`, `CHAT_SESSION_TTL_MS`: issue and read the signed chat-session token.
- `validateClientHistory`, `checkInjectionForms`: the guards for plain (unsigned) client history and the dual-form injection check.
- `ChatPipeline`, `ChatPipelineConfig`, `ChatPipelineRequest`, `ChatPipelineResult`, `ChatPipelineSuccess`, `ChatPipelineFailure`, `ChatContext`, `ChatErrorCode`, `ChatEvent`, `ChatStreamEvent`, `GenerateInput`, `GenerateResult`, `Limiter`, `ChatBudget`, `AccessDecision`, `SignedTurn`, `SignedHistory`, `RetrievedDocument`, `ChatSource`: the types an app implements or reads.

## `@zeddrix/chat-bot/providers`

Model providers, key rotation, chains and health checks. Server-only.

- `openAICompatible`: any OpenAI-compatible chat completions API (Groq by default), with key rotation, a model fallback list, streaming and tools.
- `GROQ_BASE_URL`, `DEFAULT_OPENAI_COMPATIBLE_TEMPERATURE`: its defaults.
- `anthropic`, `DEFAULT_ANTHROPIC_MODEL`: the native Anthropic provider (needs the optional `@anthropic-ai/sdk` peer).
- `createKeyring`, `createMemoryKeyStateStore`, `parseRateLimitHeaders`: the header-driven key rotation parts, usable on their own.
- `chainProviders`: try providers in order; stops on a bad request, a refusal or an abort.
- `createMetricsHealth`, `withHealthCheck`, `parsePrometheusMetric`: skip a busy or unreachable local server before sending it a request.
- `generateWithProvider`, `generateWithProviderStream`: turn a provider into the `generate` and `generateStream` functions the pipeline takes.
- `createSseParser`, `parseSse`, `SseLimitError`: the bounded server-sent-events parser the streaming providers use.
- `ProviderError`: the one typed error every provider throws, with a `code` and a content-free `category`.
- `ChatProvider`, `ProviderRequest`, `ProviderResult`, `ProviderStreamEvent`, `ProviderEvent`, `ProviderErrorCode`, `OpenAICompatibleOptions`, `AnthropicOptions`, `KeyringOptions`, `ProviderKey`, `MetricsHealthOptions`: the provider types.

## `@zeddrix/chat-bot/retrieval`

Chunking, BM25 retrieval, the answer cache and the FAQ short-circuit. Server-only.

- `chunkMarkdown`, `chunkDocuments`: split documents into heading-aware chunks.
- `createBm25Retriever`, `tokenize`, `DEFAULT_BM25_K1`, `DEFAULT_BM25_B`: the BM25 retriever over chunks, with synonyms, stopwords and field boosts.
- `createKnowledgeRetriever`, `loadKnowledgeChunks`, `memorySource`, `markdownSource`, `markdownFilesSource`: build a retriever from documents or markdown files.
- `computeCorpusVersion`: a stable hash of the chunks, used to invalidate cached answers.
- `fitHitsToBudget`, `DEFAULT_CONTEXT_MAX_CHARS`, `DEFAULT_CONTEXT_MAX_CHUNKS`: fit hits into a prompt budget.
- `createRetrieveHook`, `hitsToDocuments`: turn a retriever into the pipeline's `retrieve` hook.
- `withAnswerCache`, `buildAnswerCacheKey`, `normalizeQuestion`, `createMemoryAnswerCache`, `createCloudflareAnswerCache`: the answer cache with single-flight and its two stores.
- `createFaqMatcher`, `withFaqShortCircuit`: answer known questions without calling a model.
- `Retriever`, `RetrievalHit`, `KnowledgeDocument`, `KnowledgeSource`, `Chunk`, `Bm25Options`, `AnswerCache`, `AnswerCacheOptions`, `FaqEntry`, `FaqMatcher`, `GenerateFunction`: the retrieval types.

## `@zeddrix/chat-bot/grounding`

The grounded prompt, citations and the output filter. Server-only.

- `createGroundedGenerate`: a `generate` function that sends the fixed system prompt plus the delimited documents to a provider.
- `createGroundedOutputFilter`: the final filter (leaked rules, delimiter tags, unknown citations, blocked phrases, length cap).
- `createGroundedSourceResolver`, `extractCitedSources`, `removeUnknownCitations`: turn `[n]` markers into `sources`.
- `buildGroundedSystemPrompt`, `buildGroundedPrompt`, `selectGroundedDocuments`: the prompt parts, for apps that call a provider themselves.
- `DEFAULT_GROUNDING_ASSISTANT_NAME`, `DEFAULT_GROUNDING_UNKNOWN_TEXT`, `DEFAULT_GROUNDING_MAX_DOCUMENTS`, `DEFAULT_GROUNDING_MAX_DOCUMENT_CHARS`, `DEFAULT_GROUNDING_MAX_CONTEXT_CHARS`, `DEFAULT_GROUNDING_MAX_ANSWER_CHARS`: the defaults.
- `GroundingOptions`, `GroundingEvent`, `GroundedDocument`, `GroundedPrompt`, `GroundedPromptInput`: the grounding types.

## `@zeddrix/chat-bot/tools`

The read-only tool loop. Frozen at v1.0.0. Server-only.

- `withTools`: wrap a provider so the model can call read-only tools, at most three steps by default.
- `runToolLoop`: the loop without the wrapper, for one request.
- `ToolLoopError`: thrown when the model still wants a tool on the last allowed step.
- `validateToolSchema`, `validateToolArguments`, `parseBoundedJson`: the strict schema subset and the bounded JSON parser the loop uses.
- `TOOL_SYSTEM_RULES`: the fixed rules text appended to the system prompt when tools are present.
- `DEFAULT_MAX_TOOL_STEPS`, `MAX_TOOL_STEPS_CEILING`, `DEFAULT_MAX_TOOL_CALLS`, `MAX_TOOL_CALLS_CEILING`, `DEFAULT_MAX_ARGUMENT_CHARS`, `DEFAULT_TOOL_TIMEOUT_MS`, `DEFAULT_TOOL_RESULT_CHARS`: the loop limits.
- `ChatTool`, `ToolLoopOptions`, `ToolEvent`, `ToolContext`, `ToolObjectSchema`, `ToolSchema`, `ToolErrorCode`: the tool types.

## `@zeddrix/chat-bot/limiters`

Rate limiters for the pipeline's `limiters` list. Server-only.

- `createMemoryLimiter`, `DEFAULT_MEMORY_LIMITER_MAX_KEYS`: a bounded, fixed-window limiter in process memory.
- `createSupabaseLimiter`, `DEFAULT_LIMITER_TIMEOUT_MS`, `MAX_LIMITER_TIMEOUT_MS`, `MAX_CLEANUP_BATCH`: a shared limiter over the `consume_rate_limit` function of `migrations/002_rate_limits_secure.sql`.
- `LimiterUnavailableError`: the content-free error a limiter throws when it cannot decide (the pipeline answers 503).
- `hashLimiterKey`: the keyed hash the Supabase limiter stores instead of the raw key.
- `LIMITER_NAME_PATTERN`, `MAX_LIMITER_KEY_CHARS`, `MAX_LIMITER_LIMIT`, `MAX_LIMITER_WINDOW_MS`, `MIN_LIMITER_SECRET_CHARS`: the validation limits.
- `MemoryLimiter`, `MemoryLimiterOptions`, `SupabaseLimiter`, `SupabaseLimiterOptions`, `RpcClient`, `LimiterWindowOptions`: the limiter types.

## `@zeddrix/chat-bot/sveltekit`

The thin SvelteKit adapter over the pipeline. Server-only.

- `createSvelteKitChatHandler`: a `RequestHandler` for the chat route; JSON by default, server-sent events when the request asks for them.
- `chatErrorStatus`: the HTTP status of an error code.
- `DEFAULT_CHAT_ERROR_MESSAGES`: the default public message of every error code (overridable with `errorMessages`).
- `SvelteKitChatHandlerConfig`, `SvelteKitSseOptions`, `SseTimers`: the adapter types.

## `@zeddrix/chat-bot/evals`

Retrieval and answer evaluation. Frozen at v1.0.0. Server and CI side.

- `runRetrievalEval`: hit@1/3/5, MRR and no-answer rate over a retriever or a search function and your cases.
- `checkRetrievalThresholds`: compare a report to thresholds.
- `compareToBaseline`: name the cases that got worse against a stored report.
- `formatRetrievalReport`, `formatAnswerReport`: plain-text reports.
- `runAnswerEval`, `createGroundedAsk`: the opt-in answer evaluation that calls a real model.
- `AnswerEvalOptInError`, `ANSWER_EVAL_COST_WARNING`, `ANSWER_EVAL_ALLOW_ENV`: the paid-run guard.
- `runRetrievalEvalCli`, `runAnswerEvalCli`: the logic behind the two scripts that ship with the package.
- `DEFAULT_RETRIEVAL_KS`: the default cut-offs `[1, 3, 5]`.
- `GOLDEN_DOCUMENTS`, `GOLDEN_CASES`, `GOLDEN_SYNONYMS`, `GOLDEN_STOPWORDS`, `createGoldenRetriever`: the package's own generic golden set.
- `EvalCase`, `EvalHit`, `RetrievalEvalReport`, `RetrievalThresholds`, `RetrievalBaseline`, `BaselineComparison`, `AnswerEvalReport`, `AnswerEvalOptions`: the eval types.

## `@zeddrix/chat-bot/server`

Everything above that is server-only, plus the names only this entry has.

- `createChatHandler`, `createSupabaseRateLimiter`, `buildSystemPrompt`: the legacy server API (Groq only), kept for compatibility.
- `detectPromptInjection`, `sanitizeMessage`: the injection patterns and the message sanitizer. Frozen at v1.0.0.
- `createGroundedGenerateStream`, `createGroundedStreamHoldBack`: the streaming grounded generate and the precise hold-back helper.
- `withAnswerCacheStream`, `withFaqShortCircuitStream`: the answer cache and FAQ short-circuit for `generateStream`.

## Defaults

The values below are checked against the code by a test.

| Name                                    | Value                            |
| --------------------------------------- | -------------------------------- |
| `DEFAULT_MAX_MESSAGE_CHARS`             | `1000`                           |
| `CHAT_HISTORY_MAX_TURNS`                | `10`                             |
| `CHAT_SESSION_TTL_MS`                   | `7200000`                        |
| `GROQ_BASE_URL`                         | `https://api.groq.com/openai/v1` |
| `DEFAULT_OPENAI_COMPATIBLE_TEMPERATURE` | `0.2`                            |
| `DEFAULT_ANTHROPIC_MODEL`               | `claude-opus-5-5`                |
| `DEFAULT_MAX_TOOL_STEPS`                | `3`                              |
| `MAX_TOOL_STEPS_CEILING`                | `5`                              |
| `DEFAULT_MAX_TOOL_CALLS`                | `4`                              |
| `MAX_TOOL_CALLS_CEILING`                | `12`                             |
| `DEFAULT_TOOL_TIMEOUT_MS`               | `5000`                           |
| `DEFAULT_TOOL_RESULT_CHARS`             | `4000`                           |
| `DEFAULT_GROUNDING_MAX_DOCUMENTS`       | `8`                              |
| `DEFAULT_GROUNDING_MAX_ANSWER_CHARS`    | `4000`                           |
| `DEFAULT_GROUNDING_UNKNOWN_TEXT`        | `I don't know.`                  |
| `DEFAULT_MEMORY_LIMITER_MAX_KEYS`       | `10000`                          |
| `DEFAULT_LIMITER_TIMEOUT_MS`            | `3000`                           |
| `MIN_LIMITER_SECRET_CHARS`              | `16`                             |
| `DEFAULT_RETRIEVAL_KS`                  | `1,3,5`                          |
