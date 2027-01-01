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

### 1. GitHub App, repository variable and secrets

Set these in the consumer repository (never in this action repo; its secrets are unavailable to
caller runs):

- Dedicated GitHub App `r0w4n-peer-review`: register/create the app owned by the repository
  owner and install it on every consumer repository (or on the owner account for all
  repositories). Grant the installation these repository permissions:
  - `Contents`: read and write (arm auto-merge and let GitHub perform the merge as the app)
  - `Pull requests`: read and write (publish reviews, resolve reviewer threads, arm/disarm
    auto-merge)
  - `Checks`: read and write (emit the `peer-review` check run)
  - `Issues`: read (fetch linked issue context)

  Store its numeric App ID as secret `PEER_REVIEW_APP_ID` and its downloaded PEM private key as
  secret `PEER_REVIEW_APP_PRIVATE_KEY` in the consumer repository. The reusable workflow
  validates both credentials, mints a short-lived installation token with GitHub's
  `actions/create-github-app-token`, and passes that token to the reviewer instead of
  `github.token`. Missing or invalid app credentials fail closed with a legible job-log error,
  zero model calls, a failed job (never success, skipped or neutral), and no fallback to
  `GITHUB_TOKEN`.
- Variable `PEER_REVIEW_ENDPOINT`: the `https://` base URL of an OpenAI-compatible chat
  completions endpoint, for example `https://api.subq.ai/v1`. The endpoint must be https
  and must not embed credentials or a query string. There is no default endpoint. If the
  variable is unset or empty, the gate fails legibly and names `vars.PEER_REVIEW_ENDPOINT`.
  Zero model calls are made.
- Variable `PEER_REVIEW_MODEL`: the plain model id exactly as the endpoint expects it, for
  example `subq-savant-1.5` (or `subquadratic/subq-savant-1.5` on a gateway using
  vendor-prefixed ids). There is no default model. If the variable is unset or empty, the
  gate fails legibly and names `vars.PEER_REVIEW_MODEL`. Zero model calls are made.
- Secret `PEER_REVIEW_API_KEY`: a dedicated peer-review key for the endpoint. Never reuse
  another integration's key (for example `OPENCODE_GO_API_KEY`). A missing or empty secret
  fails immediately and names it. There is no silent fallback to any other key or provider.
- Optional variable `PEER_IMPLEMENTER_MODEL`: the implementer model, if trusted automation
  knows it. It is compared through documented identity mappings that strip gateway prefixes
  and known vendor aliases, so `subq-savant-1.5`, `subquadratic/subq-savant-1.5`,
  `opencode-go/subq-savant-1.5` and `openrouter/subquadratic/subq-savant-1.5` are one
  effective model. Confirmed equality fails the gate with zero model calls. Unset means
  "unverified", not a failure.

Do not use `secrets: inherit`. Pass the two app secrets and `PEER_REVIEW_API_KEY`
explicitly. `GITHUB_TOKEN` is inherited automatically and is not declared as a passed secret;
the reviewer uses the minted app installation token instead.

### 2a. Legacy provider references (temporary)

While consumers migrate to the generic three-value configuration, `PEER_REVIEW_MODEL` may
still carry a legacy provider prefix: `opencode-go/...`, `openrouter/...` or `openai/...`.
A legacy reference routes to that provider's built-in endpoint and uses that provider's
secret (`OPENCODE_GO_API_KEY`, `OPENROUTER_API_KEY` or `OPENAI_API_KEY`) instead of
`PEER_REVIEW_API_KEY`. A model reference with a legacy prefix must not also set
`PEER_REVIEW_ENDPOINT`; configuring both fails legibly instead of guessing. Legacy support
is removed in a separate PR once both consumers are migrated and evidenced on the canary.

### 3. Caller workflow

```yaml
name: Peer Review

on:
  pull_request:
    types: [opened, ready_for_review, synchronize, reopened, edited]

permissions:
  contents: read

jobs:
  peer-review:
    # Caller job names are stable API. Renaming un-requires the gate unless migrated.
    name: peer-review
    uses: r0w4n/peer-review-action/.github/workflows/peer-review.yml@main
    with:
      review_endpoint: ${{ vars.PEER_REVIEW_ENDPOINT }}
      review_model: ${{ vars.PEER_REVIEW_MODEL }}
      # Optional:
      # implementer_model: ${{ vars.PEER_IMPLEMENTER_MODEL }}
    secrets:
      PEER_REVIEW_APP_ID: ${{ secrets.PEER_REVIEW_APP_ID }}
      PEER_REVIEW_APP_PRIVATE_KEY: ${{ secrets.PEER_REVIEW_APP_PRIVATE_KEY }}
      PEER_REVIEW_API_KEY: ${{ secrets.PEER_REVIEW_API_KEY }}
      # Legacy only (remove after migration):
      # OPENCODE_GO_API_KEY: ${{ secrets.OPENCODE_GO_API_KEY }}
```

Notes:

- Callers reference `@main` while validating. Production consumers use the protected stable
  channel `@v1`, promoted only after the self-test and canary pass. Rollback is a tag move on
  `v1` with no caller edits.
- The workflow checks out its own implementation from
  `${{ job.workflow_repository }}` at `${{ job.workflow_sha }}` (the exact reusable workflow
  revision), never the consumer PR checkout.
- Minimum workflow `GITHUB_TOKEN` permission is `contents: read` for the trusted
  implementation checkout. The reviewer acts with the GitHub App installation token, which is
  independent of the workflow token; the app installation needs `Contents`: read/write,
  `Pull requests`: read/write, `Checks`: read/write and `Issues`: read. The called workflow
  cannot elevate caller permissions. Both app secrets are declared with `required: true` on
  the reusable workflow.
- Merge queues are unsupported in v1 (`merge_group` is not handled). Dependabot PRs need
  explicit canary checks because their credential restrictions differ.
- Conflicting PRs may not receive `synchronize` runs until conflicts resolve; this is
  documented, not worked around.

## Emitted check context

The required status check context is **`peer-review`**, emitted through the Checks API by the
`r0w4n-peer-review` GitHub App bot (`r0w4n-peer-review[bot]`) using the minted installation
token. Keep this name stable. No other workflow may emit the same context. Renaming it requires
a documented migration.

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
Preflight failures that happen before `review.mjs` runs (fork gate, missing/invalid app
credentials or token minting) fail the reusable workflow job itself and emit no dedicated
`peer-review` check run; the job is never success, skipped or neutral and the required
context cannot be satisfied until a valid run emits it.
The check output text is line-oriented metadata (`category`, `infrastructure`, `review_url`,
`model`, `provider`, `attempts`, `retries`, `duration_ms`, `usage`, `estimated_cost_usd`,
`implementer`, `auto_merge`, ...) so central can distinguish code findings from infrastructure
failures such as a provider 429 and never spend implementation effort on them. `model` is the
caller's variable verbatim; `provider` reports the endpoint host for generic configuration
(for example `api.subq.ai`) or the legacy provider prefix on the temporary legacy path.

## Ruleset / CODEOWNERS configuration

- Make `peer-review` a required status check on protected branches (ruleset or classic
  protection). Auto-merge is armed only when this protection is verified through the
  `rules/branches/{branch}` rules endpoint or classic required-status-checks endpoint.
  The check is emitted by the `r0w4n-peer-review` app, so a ruleset/classic requirement that
  pins the check source (`integration_id` / `app_id`) must pin it to that app's numeric ID,
  not the GitHub Actions app (`15368`); an unpinned source and classic `app_id: -1` (any app)
  are also accepted. A requirement pinned to another app is not treated as verified and
  auto-merge is not armed. Reading
  classic-only branch protection may require `Administration`: read, which the documented
  app permissions do not include; prefer a ruleset or grant that read permission explicitly
  for classic-only consumers.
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
  thread unresolved and keep the gate failed. Reviewer ownership is matched against the
  authenticated app bot identity (`r0w4n-peer-review` / `r0w4n-peer-review[bot]`); legacy
  Actions-bot threads remain recognised. Human-authored threads are never resolved.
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
  duration, retries and estimated cost are recorded in the check output and review body.
  Cost is reported only when the model/endpoint pair has a price-table entry; an unknown
  model or endpoint reports unknown cost, never a guess (the same model id can carry
  different pricing on different endpoints). There is no daily per-PR review counter in
  v1; provider-side spend limits are the backstop.
- The request body is minimal-compatible: `model`, `messages`, `max_tokens`, `stream`,
  `stream_options`, `response_format` only. No `temperature` (some endpoints reject 0) and
  no provider-specific headers or parameters on the generic path. If an endpoint rejects
  an unsupported parameter, the rejection fails legibly as an infrastructure error and is
  never retried with different semantics.
- An empty or truncated provider response fails closed as an incomplete review. A rate-limited
  provider is bounded-retried and then reported as an infrastructure failure.

## Auto-merge

The workflow arms **squash** auto-merge itself through the GraphQL API using the GitHub App
installation token, idempotently, only on a clean verdict with no outstanding blocking threads
and no protected-path changes, on ready non-fork PRs whose target branch has verified required
protection for `peer-review` (including a matching app source pin when one is configured).
When any protected path changed (`.github/**`, `rulesets/**`, `*.ruleset.json|yaml`), the
clean review still satisfies the `peer-review` check but auto-merge is not armed: the check
output and job log report `status: not_armed` with a legible reason naming the protected
path(s) and requiring owner review and merge. Because the merge is performed
by the app bot rather than the workflow `GITHUB_TOKEN`, merges
are not GitHub-internal: push-triggered downstream workflows fire and closing keywords in the PR
body close linked issues. Arming never counts as approval; blocking findings
still hold the required check. On a blocking or incomplete verdict, auto-merge is not armed. If
squash auto-merge was already armed from an earlier clean head, the workflow disarms it on blocking,
incomplete, infrastructure or configuration failures, and when a later head introduces a
protected-path change, reporting `status: disarmed`, or `status: disarm_failed` with the reason
if it cannot be disarmed. If the initial PR metadata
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
  never checks out or executes PR code and never arms auto-merge. Because GitHub withholds
  repository secrets from fork `pull_request` runs, a fork gate fails the job closed with a
  legible "manual review required" message before app credential validation, token minting or
  any model call; this is still a failed job, never success, skipped or neutral, and no
  dedicated `peer-review` check run is emitted on that path. An owner must review and approve
  manually.
- **Protected paths**: reviewed normally. A clean review may satisfy the `peer-review` check
  but never APPROVEs and never arms auto-merge; if auto-merge was already armed from an earlier
  clean head, a later head that changes a protected path disarms it. Owner approval and merge
  are left to GitHub-native rulesets/CODEOWNERS (or the documented owner bypass); the reviewer
  does not add a blocking thread or track the exemption.

## Trust boundary

- Reviewer implementation, dependencies, rubric and privileged instructions come from trusted
  revisions of this repository, never the consumer PR checkout.
- PR description, issue bodies, diff and `AGENTS.md` are untrusted data in delimiters; model
  output is schema-validated before any GitHub mutation; model calls have no tools and no
  access to credentials; provider and GitHub App credentials never appear in prompts or logs.
  App credentials are validated before token minting, and the minted installation token is
  passed only to the reviewer process as `GITHUB_TOKEN`; there is no fallback to `github.token`.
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

Approval-identity result (does the `r0w4n-peer-review[bot]` app APPROVE review count for the
ruleset, and how does self-approval behave on app-bot-authored PRs): **not yet recorded**. This
must be recorded from the canary before consumer rollout. Until then the `peer-review` check is
the gate and APPROVE is cosmetic/best-effort.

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
request. Unit tests cover configuration validation (generic endpoint/model/key, endpoint
https/no-credentials/no-query rules, missing values, mixed legacy+generic configuration,
temporary legacy provider prefixes, identity mapping across gateway-specific model strings),
provider retries and limits, the minimal-compatible request body (no temperature, no
provider-specific headers on the generic path), endpoint-aware cost reporting (unknown
model/endpoint means unknown cost), prompt input limits, schema validation, fingerprints
and thread matching, path policy and diff line parsing, inline review payload shape, fork
fail-closed gate and policy, reviewer login matching, GitHub App credential preflight and
workflow token plumbing (app credentials required, `github.token` never passed,
`actions/create-github-app-token` used, generic key plumbed from the caller secret), app-bot
thread ownership, required-check app source binding, auto-merge preconditions including
protected-path arm refusal/disarm and the removal of the daily review budget.

## Local checks

```bash
node --test test/*.test.mjs
node --check reviewer/review.mjs
node --check reviewer/verify-app-credentials.mjs
node --check reviewer/fork-gate.mjs
```
