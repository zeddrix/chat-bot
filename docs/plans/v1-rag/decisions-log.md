# v1-rag decisions log

Owner decisions and orchestrator choices for the `v1-rag` epic. Newest last.

| # | Date | Decision | Why |
|---|------|----------|-----|
| 1 | 2026-12-18 | BM25 retrieval by default, pluggable retrievers. | Small corpora, no new paid service, runs on Cloudflare. |
| 2 | 2026-12-18 | Semver git tags; apps pin `#vX.Y.Z`. | No registry setup. |
| 3 | 2026-12-18 | OpenAI-compatible providers (Groq default, local vLLM) plus native Anthropic. | Owner asked for Anthropic support and the Zorin box option. |
| 4 | 2026-12-18 | Groq rotation driven by response rate-limit headers and retry-after; no shared ledger between apps. | Queue and JW Tabs share Groq accounts and cannot see each other's usage; Groq's headers can. |
| 5 | 2026-12-18 | Signed history (HMAC), nothing stored. | Stops forged assistant turns while keeping logging content-free. |
| 6 | 2026-12-18 | Read-only tools allowed, none by default. | JW Tabs song lookup. |
| 7 | 2026-12-18 | Zorin box: package ready (C2b + runbook), activation needs owner go. | Owner chose Groq now, Zorin later. |
| 8 | 2026-12-18 | MCP (C11) deferred until after v0.2.0. | Neither app's support chat needs it. |
| 9 | 2026-12-18 | Legacy `createChatHandler` keeps temperature 0.7, top_p 1, stream false (F2 pins stay); new providers' 0.2 and streaming belong to the new API. Security fixes (history validation, injection forms) apply to the legacy handler too. | Backward compatibility for consumers; F2 plan review advisory. |
| 10 | 2026-12-18 | F2 also characterizes `createChatStore` and `parseMarkdown` (root entry). | Queue's SupportChatWidget imports them; C6 rewrites the store. |
| 11 | 2026-12-18 | F2 lock: `plan lock --no-run` only to create the lock, then `plan revise --test-only-green` so the lock holds honest `test_only_green` evidence; mutation checks substitute for red. | maid-runner 2.29.1 has `--test-only-green` only on `plan revise`; F2 writes only test files and changes no implementation (src/lib, dist guarded). Matches jw-tabs `analytics-cleanup-test-asserts` precedent. |
