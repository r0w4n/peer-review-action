# peer-review-action

Standalone reusable workflow that peer-reviews every ready pull request with a bounded,
non-agentic model call. It uses native GitHub reviews, inline threads, conversation resolution,
required status checks and auto-merge. It knows nothing about admission, WIP or delivery state.

Issue: <https://github.com/r0w4n/peer-review-action/issues/1>

## Responsibility table

| Requirement | Authority |
| --- | --- |
| Admission, WIP reservations, delivery state | Central (or the human/local agent) |
| AI review gate and review feedback | This action |
| Owner / human approval, protected paths | GitHub rulesets / CODEOWNERS |
| When the PR lands | GitHub auto-merge (armed by this action on eligible PRs) |

One authority per merge requirement. The reviewer never participates in delivery.

## Consumer setup

### 1. Repository variable and secrets

Set these in the consumer repository (never in this action repo; its secrets are unavailable to
caller runs):

- Variable `PEER_REVIEW_MODEL`: a model reference such as `opencode-go/subq-savant-1.5`,
  `openrouter/anthropic/claude-sonnet-4` or `openai/gpt-4o`. There is no default model.
  If the variable is unset or empty, the gate fails legibly and names
  `vars.PEER_REVIEW_MODEL`. Zero model calls are made.
- One provider secret matching the model prefix:
  - `opencode-go/...` needs `OPENCODE_GO_API_KEY`
  - `openrouter/...` needs `OPENROUTER_API_KEY`
  - `openai/...` needs `OPENAI_API_KEY`
  A missing secret fails immediately and names the secret. There is no silent fallback.
- Optional variable `PEER_IMPLEMENTER_MODEL`: the implementer model, if trusted automation
  knows it. It is compared through documented mappings (`openrouter/openai/<id>` equals
  `openai/<id>`, `opencode-go/subq-savant-1.5` equals `openrouter/subquadratic/subq-savant-1.5`).
  Confirmed equality fails the gate with zero model calls. Unset means "unverified", not a
  failure.

Do not use `secrets: inherit`. `GITHUB_TOKEN` is inherited automatically and is not declared
as a passed secret.

### 2. Caller workflow

```yaml
name: Peer Review

on:
  pull_request:
    types: [opened, ready_for_review, synchronize, reopened, edited]

permissions:
  contents: write
  pull-requests: write
  checks: write
  issues: read

jobs:
  peer-review:
    # Caller job names are stable API. Renaming un-requires the gate unless migrated.
    name: peer-review
    uses: r0w4n/peer-review-action/.github/workflows/peer-review.yml@main
    with:
      review_model: ${{ vars.PEER_REVIEW_MODEL }}
      # Optional:
      # implementer_model: ${{ vars.PEER_IMPLEMENTER_MODEL }}
    secrets:
      OPENCODE_GO_API_KEY: ${{ secrets.OPENCODE_GO_API_KEY }}
```

Notes:

- Callers reference `@main` while validating. Production consumers use the protected stable
  channel `@v1`, promoted only after the self-test and canary pass. Rollback is a tag move on
  `v1` with no caller edits.
- The workflow checks out its own implementation from
  `${{ job.workflow_repository }}` at `${{ job.workflow_sha }}` (the exact reusable workflow
  revision), never the consumer PR checkout.
- Minimum permissions are `contents: write` (required to arm auto-merge with the workflow
  token), `pull-requests: write`, `checks: write` (required to emit the `peer-review` check
  run) and `issues: read` when linked issues are fetched. The called workflow cannot elevate
  caller permissions.
- Merge queues are unsupported in v1 (`merge_group` is not handled). Dependabot PRs need
  explicit canary checks because their credential restrictions differ.
- Conflicting PRs may not receive `synchronize` runs until conflicts resolve; this is
  documented, not worked around.

## Emitted check context

The required status check context is **`peer-review`**, emitted through the Checks API by the
GitHub Actions app (`GITHUB_TOKEN`). Keep this name stable. No other workflow may emit the same
context. Renaming it requires a documented migration.

Check conclusions:

- `success`: only after a completed, schema-valid review of the exact current head, base and
  merge-base, with every eligible file covered and no blocking findings and no unresolved
  reviewer blocking threads.
- `failure`: draft or closed PRs, blocking findings, incomplete review (missing/truncated
  diff, unaccounted file, invalid/empty/truncated model output, over input limit,
  unavailable linked issue/AGENTS.md), infrastructure/provider failure, configuration
  error, fork PRs (manual review required), superseded runs, or inability to resolve
  verified-fixed threads.

`success`/`skipped`/`neutral` satisfy required checks, so configuration errors, missing
secrets, incomplete reviews, provider errors, fork PRs and superseded runs always
produce `failure`. The reusable workflow job is also a status check, so every invoked
unreviewed run exits nonzero; a missing dedicated check cannot mask a successful job.
The check output text is line-oriented metadata (`category`, `infrastructure`, `review_url`,
`model`, `provider`, `attempts`, `retries`, `duration_ms`, `usage`, `estimated_cost_usd`,
`implementer`, `auto_merge`, ...) so central can distinguish code findings from infrastructure
failures such as a provider 429 and never spend implementation effort on them.

## Ruleset / CODEOWNERS configuration

- Make `peer-review` a required status check on protected branches (ruleset or classic
  protection). Auto-merge is armed only when this protection is verified through the
  `rules/branches/{branch}` rules endpoint or classic required-status-checks endpoint.
- Require owner review via rulesets / CODEOWNERS. The reviewer never grants owner approval.
- Protected paths are `.github/**`, `rulesets/**` and `*.ruleset.json|yaml` (including the
  caller workflow under `.github/workflows/**`). Their changes are reviewed normally:
  - a clean review may satisfy the `peer-review` check, but the bot never APPROVEs a
    protected-path PR
  - owner approval is enforced independently by GitHub-native rulesets/CODEOWNERS; the
    reviewer neither grants nor tracks that exemption
  - owner-authored protected-path PRs use the documented owner ruleset bypass; using the
    bypass is not a defect (MVP decision 2026-12-29; revisit if it becomes routine).

## Gate and review behavior

- Triggers: the caller declares `opened`, `ready_for_review`, `synchronize`, `reopened`,
  `edited`, without a job-level draft skip. A PR opened ready is reviewed. Drafts are
  not reviewed and emit a failing check and job; marking ready triggers a fresh run.
- `edited` with no base-branch retarget reuses a completed review for the same identity
  (or reviews an unreviewed head). A base retarget re-reviews against the new base.
- Review identity: repository, PR number, head SHA, target branch, effective merge-base SHA.
  Identical completed reviews are reused with zero inference. Before publishing or resolving
  threads, the PR is re-read and the merge-base is re-computed. If the head SHA moved, nothing
  is published and the old head's check fails. If the same head is no longer ready for
  its new base or merge-base, nothing is published and the check fails closed so it cannot
  satisfy the current gate. A reused clean review still fails if reviewer-owned blocking
  threads remain unresolved.
- Idempotent per head: an existing completed review for the exact identity is reused; no
  second review is published for the same head and base. Partial publication is reconciled
  before retrying.
- Native review carries blocking findings as inline threads on a `COMMENT` review (or
  `APPROVE` on a clean head, best-effort, falling back to `COMMENT`). `REQUEST_CHANGES` is
  never used. Advisory findings appear in the review summary with file/line references and
  never create unresolved conversations. Unanchorable blocking findings stay in the summary
  and keep failing the gate.
- Findings carry a hidden fingerprint (`<!-- peer-review-fingerprint: ... -->`, file +
  normalised title). Re-review matches threads by fingerprint and by title similarity with
  rename mapping, so line movement, rewording and renames reuse existing threads.
- Outstanding reviewer-owned blocking threads are sent to the model on re-review. Only
  `fixed` classifications are resolved. Missing or `indeterminate` classifications keep the
  thread unresolved and keep the gate failed. Human-authored threads are never resolved.
- Severity bar (versioned in `reviewer/rubric.md`): blocking = correctness, security, data
  loss, broken acceptance criteria. Everything else is advisory.

## Context, coverage and limits

- Context: PR title/body, linked issue bodies (`#N`, closing keywords and issue URLs; code
  blocks are ignored; an unfetchable explicit link fails closed, an unfetchable loose `#N`
  mention such as a colour value is skipped with a warning), API diff, consumer `AGENTS.md`
  fetched from the trusted base revision, and outstanding blocking threads. PR-controlled text
  is wrapped as untrusted data and never executed. PR code is never checked out, installed or
  run. The review verdict states which linked issues were reviewed, or that none were linked.
- Every eligible changed file must be covered by the model. Missing coverage is an
  incomplete-review failure, not a disclosed-but-clean verdict.
- Generated paths (`dist/**`, `build/**`, `out/**`, `coverage/**`, `vendor/**`,
  `node_modules/**`, `*.min.js|css`, `*.map`, `*.snap`) are policy exclusions, reported
  separately in the review. Lockfiles (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`,
  `Cargo.lock`, `go.sum`, `poetry.lock`, `uv.lock`, ...) are NOT excluded: they are
  supply-chain relevant and must be covered.
- Binary files (by extension or binary patch marker) are covered at metadata level with no
  textual diff. Empty file changes, deleted files, renamed files (old path given) and
  submodule pointer changes are noted. An eligible non-binary file with a missing patch is a
  truncated diff and fails closed.
- No reviewable files (only policy-excluded generated files and no outstanding threads):
  zero model call, clean review noting the exclusions. If outstanding blocking threads exist,
  the model still runs to classify them.
- Bounded inference: normally 1 provider request, max 3 including transient retries (429,
  408, 5xx, network/timeout), wall-clock limit 5 minutes across retries, max output 8,000
  tokens, explicit input limit 200,000 characters. Zero model tools. Oversized input fails
  closed; it is never silently truncated to a clean verdict. Usage, model verbatim, provider,
  duration, retries and estimated cost (or "unknown" when no price table entry exists) are
  recorded in the check output and review body. There is no daily per-PR review counter in
  v1; provider-side spend limits are the backstop.
- An empty or truncated provider response fails closed as an incomplete review. A rate-limited
  provider is bounded-retried and then reported as an infrastructure failure.

## Auto-merge

The workflow arms **squash** auto-merge itself through the GraphQL API, idempotently, only on a
clean verdict with no outstanding blocking threads, on ready non-fork PRs whose target branch has
verified required protection for `peer-review`. Arming never counts as approval; blocking findings
still hold the required check. On a blocking or incomplete verdict, auto-merge is not armed. If
squash auto-merge was already armed from an earlier clean head, the workflow disarms it on blocking,
incomplete, infrastructure or configuration failures and reports
`status: disarmed`, or reports `status: disarm_failed` with the reason if it cannot be disarmed. If the initial PR metadata
fetch fails with an infrastructure error, the event payload's auto-merge data is used to disarm.
If the pre-publish metadata re-read fails, the PR data from the initial successful fetch is used.
The workflow never direct-merges, never bypasses checks, never replaces an existing merge method
and never arms fork PRs. If auto-merge is already armed with another merge method, it is left
unchanged and reported as not armed. Inability to arm (unprotected parent branch, stacked child
waiting for retargeting to a protected branch, missing protection read access, API error) is
reported separately from the verdict in the check output.

Stacked child PRs target an unprotected parent branch: protection verification fails, so
auto-merge is not armed until the child is retargeted to a protected branch. Eligibility is
re-verified after reopening and base retargeting because auto-merge is only armed after the
fresh PR re-read.

## Fork and protected-path exceptions

- **Fork PRs**: explicit trusted manual exception in v1. The workflow uses API data only,
  never checks out or executes PR code and never arms auto-merge. The check fails closed with
  a legible "manual review required" message, because `neutral` and `skipped` would satisfy
  a required check. An owner must review and approve manually.
- **Protected paths**: reviewed normally. A clean review may satisfy the `peer-review` check
  but never APPROVEs. Owner approval is left to GitHub-native rulesets/CODEOWNERS (or the
  documented owner bypass); the reviewer does not add a blocking thread or track the exemption.

## Trust boundary

- Reviewer implementation, dependencies, rubric and privileged instructions come from trusted
  revisions of this repository, never the consumer PR checkout.
- PR description, issue bodies, diff and `AGENTS.md` are untrusted data in delimiters; model
  output is schema-validated before any GitHub mutation; model calls have no tools and no
  access to credentials; provider credentials never appear in prompts or logs.
- Trust assumption: only the owner and the owner's automation may push same-repository
  branches, and they are trusted with Actions secrets. Everyone else contributes via forks.
  A check name alone does not prove which workflow produced it.

## Approval identity and canary matrix

Canary (`central-integration`) references `@main`. The canary matrix exercises real GitHub
merge state: human PR, actual central-created PR, central revision push, bot-authored PR,
stacked PR with unprotected parent, fork PR, protected-path PR + owner approval, owner-authored
protected-path PR, advisory-only finding, same SHA retargeted, failed review + title edit,
failed review + fix, head moves mid-review, old rerun, API timeout after publication, model
omits existing issue, empty/truncated response, oversized diff, missing credential, invalid
model, rate-limited provider, five simultaneous manual PRs and stable-channel rollback.

Approval-identity result (does the Actions bot APPROVE review count for the ruleset, and how
does self-approval behave on bot-authored PRs): **not yet recorded**. This must be recorded
from the canary before consumer rollout. Until then the `peer-review` check is the gate and
APPROVE is cosmetic/best-effort.

## Distribution and cutover

- Canary: `central-integration` references `@main`.
- Production consumers reference the protected stable channel `@v1`. Promote `v1` after the
  self-test and canary pass. Rollback moves `v1` back to the previous known-good revision with
  no caller edits.
- Per-consumer cutover: inventory existing review mechanisms, required contexts, open PRs and
  legacy threads; install and exercise on a controlled PR; verify the emitted check context,
  identity and permissions via API; configure protections and prove they block an unreviewed
  PR; remove the superseded reviewer and obsolete contexts; reconcile open PRs and legacy
  blocking reviews; verify manual and central-owned delivery independently; document rollback.
- Automated PR creators/updaters must use an identity demonstrated to trigger downstream
  review without human approval (`GITHUB_TOKEN`-created or updated PRs may not trigger
  `opened`/`synchronize`/`reopened` runs or may need approval). The canary must exercise the
  real central creation, ready-for-review and revision paths with production-equivalent
  credentials; this is a central integration prerequisite, not reviewer logic.
- Adding the peer-review caller and removing central's advisory caller happen in the same
  consumer PR. A repository never has two reviewers or zero reviewers. Central's owned-chain
  review remains until central delivery consumes native verdicts.
- Acceptance wording: manual PR volume does not change logical AI admission/WIP capacity.
  Actions runners, provider rate limits and shared spend are still shared resources.

## Self-test

`.github/workflows/self-test.yml` runs `node --test test/*.test.mjs` on every push and pull
request. Unit tests cover configuration validation, provider retries and limits, prompt input
limits, schema validation, fingerprints and thread matching, path policy and diff line parsing,
inline review payload shape, fork fail-closed policy, reviewer login matching, auto-merge
preconditions and the removal of the daily review budget.

## Local checks

```bash
node --test test/*.test.mjs
node --check reviewer/review.mjs
```
