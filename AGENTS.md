# peer-review-action agent instructions

Local agents only. No central/workflow agent ever works in this repository: it is the standalone peer-review gate, deliberately ignorant of admission, WIP and delivery state. Do not add delivery knowledge, opt-in switches, or consumer-specific logic here.

## What this repo is

A reusable GitHub workflow plus a bounded, non-agentic reviewer (`reviewer/review.mjs`, `reviewer/lib/`, `reviewer/rubric.md`). Issue #1 is the authoritative spec; the README is the consumer contract. Behaviour changes must update both if the contract moves.

## Hard contract (do not weaken)

- Required check succeeds only after a completed valid review with no blocking findings. Missing credentials, forks, drafts and incomplete reviews fail closed: never success, skipped or neutral.
- Blocking findings are native inline threads on a COMMENT review; advisory findings live in the summary only; clean reviews may APPROVE best-effort; never REQUEST_CHANGES; never APPROVE a protected-path PR (`.github/**`, `rulesets/**`, `*.ruleset.json|yaml`) and never arm auto-merge on one.
- The reviewer judges against the originating/linked issue and acceptance criteria, not the diff alone, and states the linked issue or none.
- Bounded inference: normally one model request, hard maximum three, five minutes, 8k output, zero tools. No PR code execution, no tools, schema-validate model output. No default model, no fallback, no `secrets: inherit`; caller passes model, provider secret, and `PEER_REVIEW_APP_ID` / `PEER_REVIEW_APP_PRIVATE_KEY` explicitly. The workflow validates app credentials before minting a short-lived installation token with GitHub's `actions/create-github-app-token` and passes that app token to the reviewer instead of `github.token`; missing or invalid app credentials fail closed legibly with zero model calls and no silent `GITHUB_TOKEN` fallback. Reviewer identity is the `r0w4n-peer-review` app bot; thread ownership/resolution recognises its own threads (REST/GraphQL `[bot]` suffix variants) and never touches human threads.
- Thread resolution only for positively verified fixes; never human threads. Review identity binds repo, PR, head, base and merge-base; a stale verdict never satisfies a moved head.
- Auto-merge is armed only on a clean verdict with no outstanding blocking threads and no protected-path changes, for eligible trusted ready PRs targeting protected branches, after verifying the required-check protection exists and is not pinned to another app. On blocking, incomplete or protected-path verdicts it is not armed, and squash auto-merge armed from an earlier clean head is disarmed on blocking, incomplete, infrastructure, configuration failures or a later head that introduces a protected path, or reported as failed to disarm. GitHub merges; this action never merges directly. Stacked children wait for retargeting. Forks never auto-merge and never satisfy the gate.
- Only owner/automation pushes to same-repo branches are trusted with secrets; everything else is a fork/manual exception.

## Local lifecycle

You are already in the working directory. Create a git worktree on a new branch from `main`; pull first. Work only in that worktree. One branch, commits per step; grouped work is a single branch, never individual PRs, never stacked PRs or merges.

Run `npm test` (Node >= 20) after meaningful changes. Every bug fix needs a regression test that fails before and passes after, including runner-level tests for gate behaviour: a unit pass that never exercises the workflow exit path is not evidence. Canary evidence on central-integration is the acceptance test for gate changes; link it in the PR.

Run your own code-review function on the diff before pushing. Do not merely highlight the issues it finds: fix them, then re-run the review, and repeat until clean. Know your gate: once the PR is open, Savant 1.5 peer-reviews it as a required check against the linked issue. Do not push code that will not pass that review.

When local review passes and tests are green, push to origin and open one PR against `main` linking the issue, with check results in the PR body. Never push to `main`, never force-push, never bypass hooks or protections.

## Merge authority (standing)

Implementing agents may merge their own ordinary PRs once peer review on the exact current head says mergeable, required CI is green on that head, and no unresolved threads remain. A reviewer agent may merge or arm auto-merge on PRs it reviewed to completion on the exact head, never its own work. Protected `.github/` and trust-boundary changes always come to the owner. Report each merge with PR title and link.

## Cleanup and report

Once the PR is open and the branch pushed, delete the worktree; leave no stray branches, worktrees or uncommitted changes. Report summary, files changed, checks actually run including failures, branch, PR URL, and state explicitly that `main` was not pushed directly. Report honestly what you could not verify; distinguish merged from visibly working on the canary.

Every PR that fully completes an issue must carry a closing keyword in its body — Fixes #<n> (or Closes/Resolves) — so GitHub auto-closes the issue on merge. A PR completing several issues lists a keyword per issue. Partial or preparatory work uses a non-closing reference instead, so the issue stays open until its acceptance criteria are met. Linking without a keyword leaves implemented issues open.
