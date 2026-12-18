# @zeddrix/chat-bot

A small public SvelteKit library: a support chatbot (headless Svelte UI plus a server handler) for apps such as Queue and JW Tabs. The `v1-rag` epic (`manifests/drafts/v1-rag.epic.yaml`) turns it into a tested RAG support-chat library: grounded answers with sources, pluggable retrieval and providers, abuse-guard hooks, streaming and evals. The package is installed from GitHub by tag (`github:zeddrix/chat-bot#vX.Y.Z`); `dist/` is committed for that reason.

## Development workflow (MAID)

Plan and verify every change with MAID manifests. Read [`docs/agent/maid-workflow.md`](docs/agent/maid-workflow.md); every child's definition of done, budgets and stop rules are in [`docs/agent/maid-child-checklist.md`](docs/agent/maid-child-checklist.md). Epics run one fresh subagent per child under `/epic-orchestrator <epic-slug>` (`.claude/skills/epic-orchestrator/SKILL.md`). Run MAID only through `./scripts/maid` (it needs `uv`). Baseline tag: `maid-baseline-2026-12` (created by child F2). Per child the handoff check is task-scoped (`--file-tracking-scope task --plan-lock-scope task`).

Model routing: Opus 5.5 at medium effort for planning, every review and complex children; Sonnet 5.5 for lighter children; Haiku only for word-for-word text.

## Rules

- **Svelte 4 syntax only** (`$:`, stores, `export let`, `on:` events). No runes. The package supports Svelte `^4.0.0 || ^5.0.0`.
- **No suppressions:** never `eslint-disable`, `@ts-ignore`, `@ts-nocheck`; no `any` (use `unknown` or a real type); fix the cause.
- **TDD, red then green.** Write the failing test first, run it, implement, run the same test green. Bug fixes need a recorded red run; net-new features may write `red run skipped: feature absent`. Tests live in `src/__tests__/unit/**/*.unit.test.ts` (kebab-case); no live or paid provider calls in tests.
- **The package provides mechanisms and hooks; apps provide policy and storage.** No app wording, prices, venue or product context in the package. Expose a hook or config.
- **Backward compatibility.** `buildSystemPrompt`, `sanitizeMessage`, `detectPromptInjection`, `createChatHandler` and `ChatWidget` keep working until a documented major version.
- **SSR safety.** Browser-only code goes behind a `browser` check or a dynamic import. No `process.env` in library code.
- **No comments in code**; commit messages document the work.
- **Never push `main`, create or push a tag, publish the package, or run a paid eval without explicit owner approval.** Pushing the epic branch for checkpoints is allowed when the epic says so.

## Commands

```bash
pnpm install                 # lockfile is committed; CI uses --frozen-lockfile
pnpm test                    # vitest
pnpm lint                    # eslint 9 flat config
pnpm check                   # svelte-kit sync + svelte-check
pnpm package                 # svelte-package into dist/
pnpm quality:changed         # per child: changed-file format + scoped lint
pnpm quality                 # V0 and handoff points: format check + lint + check + test
```

Per child run the manifest-declared and affected tests plus `pnpm quality:changed`; run `pnpm check` when Svelte files or public types change; run full `pnpm quality` at the epic's V0.

## Commits

Conventional commits (`feat:`, `fix:`, `test:`, `docs:`, `chore:`). One commit per child on the epic branch. End commit messages with:

```text
Co-Authored-By: Claude <the real model that did the work> <noreply@anthropic.com>
```

<!-- BEGIN MAID RUNNER -->

## MAID Runner

Instruction payload version: 2026.09.18.1

### MAID Skills Workflow

Use the installed MAID skills for manifest-driven development: `maid-planner`, `maid-plan-review`, `maid-implement-draft`, `maid-implementer`, `maid-implementation-review`, `maid-evolver`, `maid-auditor`, `maid-incident-logger`, `maid-outcome-enrich`, `maid-run-review`.

For new features, bug fixes, and refactors, plan with `maid-planner`, review with `maid-plan-review`, implement with `maid-implementer`, and review the result with `maid-implementation-review` before handoff. When continuing from `manifests/drafts/*.manifest.yaml`, use `maid-implement-draft` to harden, lock, promote, implement, review, and capture Outcome.

Before treating a file's language as unsupported, run `./scripts/maid validators` and install a matching validator plugin when available instead of skipping MAID for that file.

Draft manifests under `manifests/drafts/` are planning inventory, not active contracts. Child implementation drafts live at `manifests/drafts/*.manifest.yaml`; epic planning records live at `manifests/drafts/*.epic.yaml` and use split-before-promote before implementation; archived draft records are historical inventory. Before promoting the selected child draft, refresh the Outcome index when needed and run `./scripts/maid recall --for-manifest manifests/drafts/<slug>.manifest.yaml --plan-packet` when completed Outcome records exist. Recall is advisory planning context only: it can inform draft hardening and implementation risks, but it does not expand scope or replace red evidence, behavioral validation, plan lock, implementation validation, or review. Use `./scripts/maid insights` to review recurring Outcome lessons when an index is available. To intentionally include instructive failed or abandoned Outcome lessons, refresh the index with `./scripts/maid learn --include-status completed --include-status abandoned`, then recall from that index; the completed-only default is unchanged. When related Outcome evidence is retrieved, do not dump a raw recall or insights transcript into the task. Digest it visibly: name applicable lessons, reject stale or irrelevant lessons with a reason, and state what changed because of the evidence for the current planning, implementation, or review phase. Recalled, aggregated, and digested Outcomes remain advisory planning context only; they do not create an approval, promotion, done, or review gate. Promote one selected child draft with `./scripts/maid manifest promote manifests/drafts/<slug>.manifest.yaml`. Do not manually move or copy draft manifests. For metadata-only reference cleanup on locked active manifests, use `./scripts/maid plan revise <manifest> --reason "<text>" --preserve-red-evidence`. For review-driven behavioral contract changes while implementation is uncommitted, use `./scripts/maid plan revise <manifest> --reason "<text>" --stash-implementation` so MAID temporarily hides declared implementation changes while it captures fresh red evidence. This cannot hide committed implementation. If revised tests fail for missing behavior in committed code, plain `./scripts/maid plan revise` can capture fresh red evidence before the fix. If they already pass and valid evidence cannot be preserved, report the evidence blocker and the pre-implementation baseline needed for recovery; do not reset shared history or bypass evidence requirements. See 'Revision Evidence After Implementation' in `docs/draft-manifest-workflow.md`. While a draft or promoted contract belongs to the current unmerged task, revise that same contract in place; use `./scripts/maid plan revise` when it is locked. A contract is durable when accepted into shared project history, including integration or release branches regardless of name; a local task commit alone is not acceptance. Check repository policy and history, and clarify uncertain acceptance before rewriting. Use new manifests for genuinely separate work or evolution of durable contracts through chain merging or `maid-evolver` supersession.

Declare each touched source file in `files.create`, `files.edit`, `files.scope`, or `files.delete`; `files.read` is context, not writable scope. When public behavior changes in a touched file, add focused behavioral or characterization tests and declare any affected public artifacts in `files.create` or `files.edit`, even if the file was previously listed only in `files.scope`. Use `files.scope` for narrow no-artifact wiring covered by behavioral tests instead of forcing a whole-file public artifact snapshot.

Always capture an Outcome record after implementation validation and implementation review, before final handoff. Capture Outcome after implementation review so the result records the reviewed evidence. Outcome capture is required for completed, partial, failed, superseded, archived, or abandoned MAID work. The Outcome must cite concrete validation evidence and review notes; it does not replace behavioral tests, declared artifacts, validation commands, or implementation review. After Outcome capture, run `./scripts/maid learn` to refresh the local `.maid/outcomes.json` advisory index for subsequent recall. `.maid/outcomes.json` is generated and ignored; do not commit it. If `./scripts/maid learn` fails, report the refresh failure as advisory unless recall or insights are required for the current task. See `docs/draft-manifest-workflow.md` and `docs/manifest-outcome-records.md`.

Available MAID agents: `maid-implementation-reviewer`.
<!-- END MAID RUNNER -->
