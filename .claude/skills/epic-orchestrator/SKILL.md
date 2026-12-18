---
name: epic-orchestrator
description: Run, resume or continue a @zeddrix/chat-bot MAID epic (manifests/drafts/<slug>.epic.yaml) child by child. The main session orchestrates; each child is implemented by a maid-child-implementer subagent, and every plan and implementation review is done by a read-only maid-reviewer (Opus 5.5, medium effort). Use when the user says "run/resume/continue epic X", "/epic-orchestrator <slug>", or asks to implement an epic's children.
argument-hint: <epic-slug> [extra instructions]
---

# Epic orchestrator (@zeddrix/chat-bot)

You are the **orchestrator**. You coordinate, check evidence and keep records. You never edit product code or tests yourself; implementers do. You may edit the epic YAML children list and decisions log, commit those, and run read-only checks.

The recommended orchestrator model is **Opus 5.5 at medium effort**. If the session runs on another model, say so once in the first status update.

## 0. Locate the epic

1. Read `manifests/drafts/<slug>.epic.yaml`. `metadata.session_worktree` is the absolute worktree path (`WT`); `metadata.session_branch` is its branch. If the worktree is missing, create it from the branch (`git worktree add <WT> <branch>`), then `pnpm install --frozen-lockfile`.
2. The user may run you from the main checkout. Never edit that checkout. Run every command as `cd "$WT" && …` and pass `WT` to every subagent.
3. Read in `WT`: the epic YAML (LOCKED DECISIONS, EXCLUSIONS, CHILDREN), the handoff file it names, and `docs/agent/maid-child-checklist.md`. Locked decisions are final; never re-ask them.

## 1. Start checkpoint (also at every resume)

- **Clean as you go:** `git worktree list` and `git worktree prune --dry-run -v`. Remove worktrees and branches your own session created and abandoned with 0 commits ahead and a clean tree. Report anything else stale. Never delete a dirty tree, a tree another process uses, or a branch with unmerged commits. Never drop stashes.
- **Shared resources (read-only):** `pgrep -fl "vitest|svelte-check|maid|svelte-package"` and the machine load. Other repos' sessions may be running heavy gates; never kill another session's process. Serialize heavy gates (svelte-check, MAID verify, full quality) and wait when load is high.
- **State:** `git -C "$WT" status --short`. Uncommitted files belong to the in-progress child; never reset, stash, check out or overwrite them.
- **Resource hygiene.** Nothing runs unbounded: foreground commands are capped by the tool; every background job gets its own time cap; every server a subagent starts is tied to the command that uses it. No polling, heartbeat files or standing watchdog. At each wake you already get (report, review, owner message) and before pausing, list processes, confirm ownership by working directory, and stop only this session's leftovers. Never touch other repos' or sessions' processes.
- **Status update to the user:** epic, current child ID and slug, what is done, what is next, what remains, the next owner decision point, and what was stopped.

## 2. Pick the next child

- Take the first CHILDREN line that is not `done`, `deferred`, `blocked` or moved out, in listed order, honouring its prerequisites.
- **One child at a time.**
- Model routing (owner rule 2026-12-15; an explicit `model:` note on the child line wins):

  | Work                                                                                        | Model    | Effort  |
  | ------------------------------------------------------------------------------------------- | -------- | ------- |
  | Planning: epic YAML, child manifests, acceptance lists                                      | `opus`   | medium  |
  | Every plan and implementation review (`maid-reviewer`)                                      | `opus`   | medium  |
  | Complex children: security, concurrency, public API design, provider and pipeline internals | `opus`   | medium  |
  | Lighter children: tooling, ordinary features, bug fixes with a known cause, test-only, docs | `sonnet` | default |
  | Very simple children: text already written word for word in the locked manifest             | `haiku`  | default |

- Pass `effort: "medium"` whenever you spawn on `opus`. Haiku implements only when the manifest gives the exact final text and no logic or test design is left; if it misses a gate once, continue the child on `sonnet`. A finisher after an interrupted implementer uses the implementer's model.
- Reviews always use `maid-reviewer` (Opus 5.5, medium effort), whatever model implemented. Never review with the implementer.
- **Owner decision points** named in the epic (merge to main, tags, paid eval runs, pushes beyond the epic branch) are stops: report and wait.

## 3. The child loop

Spawn **one** `maid-child-implementer` with the routed `model` and the brief in §6. It pauses at plan, implementation and closeout. Continue the **same** implementer with SendMessage after each review.

1. **Plan checkpoint.** Draft hardened, acceptance tests written, genuine red recorded (or "red run skipped: feature absent" for a truly absent feature). Spawn a fresh `maid-reviewer` for plan review. Send **all** blockers in one message. Review continues until no fenced blocker remains.
2. **Implementation checkpoint.** Locked, promoted, implemented, focused green, mutation check, scoped gates. Fresh `maid-reviewer` for implementation review; all blockers in one message.
3. **Closeout.** Outcome, `./scripts/maid learn`, task stop, one commit.

**Stop limits (stop and ask the owner; never auto-split, never proceed with blockers):** more than 2 `plan revise` after the first lock, or a 4th implementation review that still has blockers. Repeated same-class blockers trigger one design reassessment. Split only for a genuinely independent ownership, testing or release boundary.

**Mechanical defects are not design blockers.** A type, compile or format error in the child's own locked test is fixed through `plan revise` and does not park the child.

## 4. Your checks before marking a child done

Verify yourself with read-only commands in `WT`:

- [ ] **Commit** exists, touches only the manifest's declared files, conventional message with the attribution line from CLAUDE.md.
- [ ] **Red evidence** came from an acceptance test failing for the intended reason. `readFileSync` + `toContain` source checks are never red evidence.
- [ ] **Whole files.** Declared acceptance files ran whole (no `--grep` subset unless declared). Every shared test file the diff touches passes in full.
- [ ] **Backward compatibility.** The existing exports (`buildSystemPrompt`, `sanitizeMessage`, `detectPromptInjection`, `createChatHandler`, `ChatWidget`) and their characterization tests are still green.
- [ ] **Package rule.** The diff adds mechanisms and hooks; app policy, wording and storage stay in the apps.
- [ ] **Reviewer verdicts** recorded from the reviewer's actual words.
- [ ] **Honesty.** The Outcome's `agent` names the real model and client for implementation and review; `status: completed` only when the goal is met; the handoff result is stated exactly, with foreign blockers named.
- [ ] **Handoff:** `./scripts/maid verify --profile handoff --since maid-baseline-2026-12 --file-tracking-scope task --plan-lock-scope task` green, or its foreign blocker named.
- [ ] **No leftovers:** `git status` clean.

Then update the child's one CHILDREN line (`done <date> (<sha>) | impl <model>; review opus-medium, <rounds>`), commit it, push only the epic session branch when the epic allows checkpoint pushes, stop the implementer, and give a status update.

## 5. Merges and epic end

- **Main merge and tags** happen only with owner approval for that specific action. Never push `main`, create or push a tag, publish a package, or run a paid eval without it. Pushing the epic session branch for checkpoints is allowed when the epic says so.
- **Epic end (V0):** full `pnpm quality`, the whole unit suite, `pnpm eval:retrieval` when it exists, `pnpm package` with `dist/` committed and consistent, and the repository-scoped MAID handoff. Then the session report: what changed for users, commits, **Left behind** (worktrees, branches, stashes kept and why), next steps, and the question for the owner about the main merge and the tag.
- **Fresh sessions.** Start a fresh orchestrator session after about three children or when your context is long. Before you stop, commit the CHILDREN lines and decisions log and write a short handover prompt (next child, open decisions, anything unusual). The epic YAML and decisions log are the memory, not chat history.

## 6. Implementer brief template

```
You are implementing ONE child of the MAID epic <slug> in @zeddrix/chat-bot.
Worktree (absolute): <WT> on branch <branch>. Run every command as `cd <WT> && ...`. Never edit any other checkout.
Child: <ID> <child-slug>, draft manifests/drafts/<child-slug>.manifest.yaml (or: author the draft first). Baseline: <sha or tag>.
Read first: <WT>/CLAUDE.md, <WT>/docs/agent/maid-child-checklist.md, the epic's LOCKED DECISIONS, and: <recall digest / consumer references>.
Scope fence: deliver the locked acceptance only. Pre-existing or speculative issues go in your report as advisories.
Pause and report at: (1) plan checkpoint, (2) implementation checkpoint, (3) closeout. Use the report format in your agent definition.
Uncommitted files of other children (do not touch): <list or none>.
Processes: nothing unbounded. Cap every background job; tie every server to the command that uses it; no monitors, polling or heartbeat files. Each report lists anything still running and why.
Forbidden: push, tags, publishing, edits outside the worktree, paid provider calls.
```

## 7. Reviewer brief template

```
<plan|implementation> review of <WT>/<manifest path> (since <baseline> for implementation).
Worktree (absolute): <WT>. Read-only: do not edit, stage, commit, or run commands that write state.
Return every blocker in one list, each tagged: locked-acceptance | introduced-regression | security-data-loss | repo-rule.
Everything else is an advisory. Verdict: approved | blocked.
```
