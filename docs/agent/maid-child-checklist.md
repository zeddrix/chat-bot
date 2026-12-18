# MAID child checklist (definition of done)

Use this for **every** MAID child, whichever model runs it. Tick each line with its evidence (a command and its result, a file path, or a commit sha). A child with an unticked line is not done. Extra gates are not extra safety, they are lost time. Background: [`maid-workflow.md`](maid-workflow.md), `CLAUDE.md`.

Commands use `./scripts/maid` (never bare `maid`). Baseline: `maid-baseline-2026-12`.

## A. Before you touch a draft

- [ ] Work on the epic branch and worktree (`maid-workflow.md` §2a). Note the start sha (`git rev-parse --short HEAD`).
- [ ] Read the epic's locked decisions and this child's line in the children list. Read the child's draft. Nothing else from the epic's history.
- [ ] `./scripts/maid recall --for-manifest <draft> --plan-packet` when Outcomes exist. Write 2 to 4 lines: lessons applied, lessons rejected (with a reason).
- [ ] Machine load and running gates checked read-only before heavy commands.

## B. Harden the draft (tests first)

- [ ] The description has: EVIDENCE (file:line, date), LOCKED DESIGN (no "A or B" left), EDGE CASES (each with a test or N/A and a reason). **Keep it under about 40 lines.** A longer description means the child is too big.
- [ ] `files.create` and `files.edit` list every production and test file with typed artifacts. `files.scope` covers wiring (config, Svelte components, docs) with a `reason` each.
- [ ] Tests are written **before** production code and prove **behavior** at the lowest level that proves it: pure logic with many cases including boundaries and negatives; handlers called with real-shaped requests, asserting status, body and calls to fakes; fake providers and recorded fixtures, never live paid calls.
- [ ] Prettier on the draft and tests.
- [ ] **Red run** of the new tests on unfixed code. It must fail for the intended reason, not a typo, missing fixture or timeout. Bugs: mandatory. Net-new features: `red run skipped: feature absent`.
- [ ] `./scripts/maid validate <draft> --mode behavioral` passes.

## C. Plan review

- [ ] A fresh reviewer (subagent) runs the `maid-plan-review` skill with only the draft, tests and facts.
- [ ] Blocking findings fixed; non-blocking findings recorded for the Outcome.

## D. Lock, promote, implement

- [ ] `./scripts/maid plan lock <draft>` writes a lock file with red evidence.
- [ ] `./scripts/maid manifest promote <draft>`.
- [ ] `./scripts/maid task start manifests/<slug>.manifest.yaml`.
- [ ] Implement only declared files. Need another file? `./scripts/maid plan revise <manifest> --reason "…" --preserve-red-evidence` (scope or metadata only), or a new draft for new work.
- [ ] Svelte 4 syntax, SSR-safe imports, existing exports unchanged unless the manifest says otherwise.
- [ ] Docs: update the sentences the change makes wrong, not only append.

## E. Scoped gates (after the LAST edit and before review, in the foreground)

- [ ] Every `validate` command passes.
- [ ] Every `acceptance.tests` command passes; every manifest-declared and affected test file passes whole; never the full suite per child.
- [ ] You edited a behavioral test file another manifest pins? Run `./scripts/maid plan dependents <test>`. For every other active owner: run its tests green, check no assertion was removed or weakened, then `./scripts/maid plan revise <owner manifest> --preserve-red-evidence --reason "<child and test file>"` and declare that owner's lock file in your manifest's `files.scope`.
- [ ] `pnpm quality:changed` passes (changed-file formatting complete and scoped lint clean).
- [ ] Mutation check for gate, approval, limiter or scheduling logic: break one branch per key function, confirm red, restore, confirm green. Record it.
- [ ] Nothing in the diff is on the "Workarounds that are not fixes" list below.

## F. Implementation review

- [ ] A fresh reviewer runs the `maid-implementation-review` skill with the manifest, the diff and the gate results. Verdict-neutral packet: no prior findings, no "final review" framing.
- [ ] Blocking findings fixed; affected gates re-run; any locked-test change went through `plan revise`.
- [ ] `pnpm check` passes (Svelte files, public or shared types, build or configuration changes) after review is otherwise Ready and before commit.
- [ ] `./scripts/maid verify --profile handoff --since maid-baseline-2026-12 --file-tracking-scope task --plan-lock-scope task` passes. Failures owned by other manifests are named in the Outcome, not fixed here.
- [ ] If either final gate causes an edit, rerun affected gates and obtain delta review before Outcome capture.

## G. Close

- [ ] `outcome:` block: status, summary, completed_at, agent (model and client), review_notes, validation entries with the real command and a one-line result for each gate in E.
- [ ] `./scripts/maid learn`, `./scripts/maid task stop`.
- [ ] Commit only this child's files (`git add <paths>`, never `-A`). Conventional message, with the attribution line from `CLAUDE.md`.
- [ ] Epic children list: one line, `done <date> (<sha>)` plus any owner step. No paragraphs in trackers.
- [ ] Report in at most 6 lines: child, what changed for users, tests run and passed, commit sha, next child.

## Review scope fence, evidence and honesty

- **Scope fence.** A review finding blocks only when it is a missed locked acceptance item, a regression this diff introduced, a security or data-loss risk, or a direct repository-rule violation. Everything else is an advisory recorded for the backlog; it never enlarges the child.
- **Red evidence** comes from an acceptance test failing for the intended reason. `readFileSync` + `toContain` source checks are never red or acceptance evidence for behavior.
- **Mechanical defects are not design blockers.** A type, compile or format error in the child's own locked test is fixed with `plan revise` and does not consume a stop budget.
- **No auto-split.** Repeated same-class blockers trigger one design reassessment. Split only for a genuinely independent ownership, testing or release boundary.
- **Honest Outcomes.** `status: completed` only when the goal is met. `agent` names the real model and client for implementation and review. The handoff result is stated exactly, naming any foreign blocker.
- **Format early.** Format changed files before the final gates so no final gate edits files.
- **Process cost guard.** If a wave's workflow and manifest lines exceed its product lines, stop and reassess with the owner.

## Budgets and stop rules

A child that hits one of these stops and asks the owner a short question (what blocks it, 2 options, your recommendation). It does not keep hardening, and it never auto-splits.

| Signal                                                           | Limit                                                |
| ---------------------------------------------------------------- | ---------------------------------------------------- |
| Plan revisions (`plan revise`) after the first lock              | 2                                                    |
| Implementation review rounds that still return blocking findings | 3                                                    |
| Retries of the same flaky failure (timeout, port, startup)       | 1, then record it and move on                        |
| A test command over MAID's 300 s limit                           | Split by file once; if still over, ask               |
| Time on one child                                                | About half a day; then report progress and remaining |
| New test infrastructure                                          | Never inside a product child; its own child          |

## Workarounds that are not fixes

| Workaround (banned)                                              | Do this instead                                                                                           |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Raising a timeout because a step is slow.                        | Measure it alone. Fast alone: split the file. Slow alone: fix the slow code.                              |
| Refreshing plan-lock hashes to make `verify` pass.               | `plan revise` with fresh red evidence for the owning manifest, or name the failure in the Outcome.        |
| Closing a failing test as "passes now" with no cause.            | Run it alone and in its file; record where it last failed and passed. No cause found: keep it as "watch". |
| Fixing a product bug inside a tooling or infrastructure child.   | New draft, red run and commit for that bug.                                                               |
| Silencing a lint or type error with a disable or ignore comment. | Fix the code or the type.                                                                                 |
