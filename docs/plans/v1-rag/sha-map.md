# v1-rag commit sha map (C9b repo scrub)

The 50 unpushed commits of `epic/v1-rag` were rewritten on 2026-12-20 to remove a private file from the history. Shas written before that date in manifests, locks and test names that quote a sha of this range refer to the old column; this table maps them to the new ones. Commits whose two columns are equal were not changed. Commit order is oldest first.

| Old | New | Subject |
|-----|-----|---------|
| fdc66f0 | fdc66f0 | docs(maid): add the v1-rag epic and decisions log |
| 4f44eb1 | 4f44eb1 | chore(maid): bootstrap MAID, vitest, ESLint, Prettier, CI and agent... |
| c8bd913 | c8bd913 | docs(maid): mark F1 done and record the C6 lint follow-up |
| 9ffc4e0 | 9ffc4e0 | docs(maid): record F2 review decisions and the V0 guard note |
| a410dce | a410dce | docs(maid): record the F2 test-only-green lock decision |
| dbc0e05 | dbc0e05 | test: characterize v0.1.0 public behavior and add the MAID baseline... |
| 54fcad7 | 54fcad7 | docs(maid): mark F2 done |
| ae94d7e | ae94d7e | feat: add the framework-free chat pipeline, signed history and Svel... |
| cca3828 | cca3828 | docs(maid): mark C1 done and hand its advisories to C2 and C7 |
| ebcd3a6 | ebcd3a6 | feat: providers + header-driven keyring + C1-review fixes (C2) |
| 0c6a84e | 0c6a84e | docs(maid): C2 sha and hand its review advisories to C2b and C6 |
| b17f399 | fa91958 | feat: provider health busy-skip, chain, first-byte timeout, extraBo... |
| c944069 | 10b0203 | docs(maid): C2b sha |
| dd3a777 | abc5fa2 | feat: retrieval ./retrieval entry with chunker, BM25, budgets, corp... |
| 083c408 | 1601eae | docs(maid): C3 sha; add C3b retrieval-hardening from C3 review |
| 627fb50 | a0d37a0 | feat: grounded prompting with escaped documents, sources, citation ... |
| 26d4d30 | fdb6f73 | docs(maid): C4 sha |
| 105afe9 | 50ace8e | feat: read-only tool calling with a bounded loop via ./tools, wired... |
| cb7dfca | 632c51e | docs(maid): C5 sha; split C6 into server streaming and headless UI;... |
| ad321d4 | 9592f10 | docs(maid): split C6 into C6-1..C6-5 (abort, provider streams, pipe... |
| e1a51cb | c083935 | feat: end-to-end abort signal through the pipeline, retrieve hook, ... |
| 1c61f13 | 37cd557 | docs(maid): C6-1 sha; run C3b before C6-2 to remove the C4 timing f... |
| baa2d30 | ca17b20 | fix: retrieval hardening - linear chunker heading scan, bm25 versio... |
| d77d76c | 7006e15 | docs(maid): C3b sha |
| 0ef87e5 | 9e59855 | feat: provider streaming - optional ChatProvider.stream with typed ... |
| fde96f3 | 47690b3 | docs(maid): C6-2 sha |
| 588e501 | a324526 | feat: anthropic streaming and streamed tool loops - anthropic().str... |
| ee5bb49 | 3f410f8 | docs(maid): C6-3 sha |
| 487bae1 | 37f5111 | docs(maid): C6-4 line carries the C6-3 tool-event and usage notes |
| 4d0de48 | 3754a4d | docs(maid): add C6-4b stream cache/FAQ and C3c filter hardening to ... |
| 376cef9 | 71d51f7 | feat: pipeline stream - ChatPipeline.stream with typed meta, delta,... |
| 22def1b | 5f61ba4 | docs(maid): C6-4 sha |
| 18a8be3 | d974822 | feat: stream aware answer cache and FAQ short circuit - withAnswerC... |
| 639d47e | deaf3bb | docs(maid): C6-4b sha |
| d09e4ac | e65503d | feat: sveltekit sse - Accept text/event-stream selects Server-Sent ... |
| 5aed067 | e5a0f2c | docs(maid): C6-5 sha |
| e4722ad | 9b4b9e1 | fix: grounding filter - a leaked system rule split by a delimiter t... |
| fde0204 | 147ebff | docs(maid): C3c sha |
| 2ea2fef | 0ab366c | feat: headless ui - createStreamChatStore consumes the SSE wire (me... |
| ba1f946 | 9f99977 | docs(maid): C6-6 sha |
| 97826d0 | 289b864 | feat: rate limiters - createMemoryLimiter and createSupabaseLimiter... |
| 3bc1ef5 | 57c06c1 | docs(maid): C7 sha; queue C5b loop-test deflake and C7b scratch sel... |
| 4f9392c | c780e26 | test: deflake the two real-timer tool-loop interleave tests with pr... |
| 81a73c7 | 82bf428 | docs(maid): C5b sha; widen C7b to batch the C7 concurrency workers |
| e75b4f0 | 037f5d2 | feat: evals - new ./evals entry with runRetrievalEval (hit@1/3/5, M... |
| 737bb95 | 1ea502b | docs(maid): C8 sha; queue C6-7 tool-results-sources before C9; defe... |
| 328b464 | c4bebb3 | feat: grounding option toolResultsAreSources so tool results count ... |
| 6a99a79 | 9c25d6d | docs(maid): C6-7 sha; C9 docs list additions |
| f6313bb | 3a50d5a | docs: v1.0.0 release docs and packaging (README rewrite, API refere... |
| a428e18 | 4647c41 | docs(maid): C9 sha; queue C9b repo scrub and promote C7b before V0 |
