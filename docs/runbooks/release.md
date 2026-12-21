# Release runbook: v1.0.0

This is the list of steps for the maintainer to publish a release by Git tag. The release branch carries the version, the changelog and the documentation. Pushing the main branch and creating the tag need the maintainer's explicit approval, one step at a time.

Apps install the package from the tag (`pnpm add github:zeddrix/chat-bot#v1.0.0`). The committed `dist/` folder is what they get, so the tag must point at a commit whose `dist/` was built from its `src/`.

## Before you start

1. The release branch holds the final commit, the working tree is clean and the full verification of the branch is green: `pnpm install --frozen-lockfile`, `pnpm quality`, `pnpm test` (it needs Docker for the Postgres integration test, see the README section "Development and CI"), `pnpm package` and `pnpm eval:retrieval`.
2. `package.json` says `1.0.0` and the top entry of `CHANGELOG.md` is `[1.0.0]`. If the tag day is not the date in that entry, change the date and commit it.
3. `pnpm package` leaves `dist/` unchanged: `git diff --exit-code -- dist` prints nothing.
4. The package contents are the intended ones: `npm pack --dry-run --json` lists `dist`, `migrations`, `evals/retrieval-thresholds.json`, `scripts/eval-retrieval.mjs`, `scripts/eval-answers.mjs`, `README.md`, `TECHNICAL.md`, `CHANGELOG.md`, `SECURITY.md`, `LICENSE` and `package.json`, and nothing from `src`, `manifests`, `.maid`, `docs`, `examples` or the tests.

## Steps

Run these in the checkout where `main` is checked out.

```bash
git switch main
git merge --ff-only <release-branch>
git push origin main
git tag -a v1.0.0 -m "v1.0.0"
git push origin v1.0.0
```

If the fast-forward merge is refused, `main` moved: stop and rebase or merge the branch deliberately, then run the checks above again.

## After the tag

1. In a scratch SvelteKit project run `pnpm add github:zeddrix/chat-bot#v1.0.0` and import one name from each entry in the README.
2. Create the GitHub release for `v1.0.0` and paste the `[1.0.0]` section of the changelog.
3. In the repository settings enable private vulnerability reporting, because `SECURITY.md` points reporters to it.
4. Apps change their dependency to the tag and follow the "Upgrading and the legacy API" section of TECHNICAL.md.

## Decisions to confirm before the tag

- The optional peer range of `@anthropic-ai/sdk` is `*`. Decide whether to narrow it to the major version you tested.
- `LICENSE` names the copyright holder found in the repository history. Confirm the name and the year.
- `SECURITY.md` has no contact address: it relies on GitHub private security advisories. Add an address only if you want one.
- The package is not published to a registry. `publishConfig` points at the GitHub Packages registry; publishing is a separate decision.

## If something is wrong after the tag

Do not move or delete a tag an app may already use. Fix forward on the branch and release `v1.0.1`.
