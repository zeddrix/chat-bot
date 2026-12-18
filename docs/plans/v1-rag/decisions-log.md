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
