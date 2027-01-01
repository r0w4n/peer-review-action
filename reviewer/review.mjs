#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig } from './lib/config.mjs';
import { GitHub } from './lib/github.mjs';
import { LIMITS, callProvider, deriveSessionId } from './lib/provider.mjs';
import { buildMessages, findLinkedIssueReferences } from './lib/prompt.mjs';
import { parseModelResponse } from './lib/schema.mjs';
import {
  extractFingerprint,
  extractSeverity,
  findThreadForFinding,
  fingerprintFinding,
  titleFromComment,
} from './lib/fingerprint.mjs';
import {
  classifyFile,
  isProtectedPath,
  parseNewLineNumbers,
} from './lib/paths.mjs';
import {
  evaluateAutoMergePreconditions,
  evaluateAutoMergeVerdict,
  evaluateRequiredProtection,
  forkManualExceptionOutcome,
  isReviewerLogin,
  supersededConclusion,
} from './lib/policy.mjs';
import {
  REVIEW_MARKER,
  buildInlineComments,
  parseReviewMeta,
  renderCheckText,
  renderReviewBody,
} from './lib/render.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const RUBRIC_PATH = path.join(here, 'rubric.md');
const CHECK_NAME = 'peer-review';
const MAX_FILES = 3000;
const MAX_LINKED_ISSUES = 10;

const state = { checks: null, finished: false };

function log(message) {
  console.log(`[peer-review] ${message}`);
}

function fail(message) {
  console.error(`[peer-review] ${message}`);
}

class Checks {
  constructor(gh, { owner, repo, headSha }) {
    this.gh = gh;
    this.owner = owner;
    this.repo = repo;
    this.headSha = headSha;
    this.id = null;
    this.started = false;
    this.error = null;
  }

  async start() {
    if (this.started) return;
    this.started = true;
    try {
      const run = await this.gh.createCheckRun(this.owner, this.repo, {
        name: CHECK_NAME,
        head_sha: this.headSha,
        status: 'in_progress',
        started_at: new Date().toISOString(),
        output: {
          title: 'Peer review in progress',
          summary: `Peer review is running for ${this.headSha.slice(0, 12)}.`,
        },
      });
      this.id = run?.id ?? null;
    } catch (error) {
      this.error = error;
      fail(`Could not create check run "${CHECK_NAME}": ${error.message}`);
    }
  }

  async complete(conclusion, title, summary, text) {
    if (!this.started) await this.start();
    if (!this.id) return false;
    try {
      await this.gh.updateCheckRun(this.owner, this.repo, this.id, {
        status: 'completed',
        conclusion,
        completed_at: new Date().toISOString(),
        output: { title, summary: summary.slice(0, 65000), text: text.slice(0, 65000) },
      });
      return true;
    } catch (error) {
      fail(`Could not update check run "${CHECK_NAME}": ${error.message}`);
      return false;
    }
  }
}

function isBotLogin(login) {
  return typeof login === 'string' && login.endsWith('[bot]');
}

function isReviewerOwnedReview(review, viewerLogin) {
  if (!review || !String(review.body ?? '').includes(REVIEW_MARKER)) return false;
  const login = review.user?.login ?? '';
  const isBot = review.user?.type === 'Bot' || isBotLogin(login);
  if (!isBot) return false;
  return isReviewerLogin(login, viewerLogin);
}

function isReviewerOwnedThread(thread, viewerLogin) {
  const comment = thread.firstComment;
  const author = comment?.author;
  if (!comment || !author) return false;
  if (!String(comment.body ?? '').includes(REVIEW_MARKER)) return false;
  const isBot = author.__typename === 'Bot' || isBotLogin(author.login);
  if (!isBot) return false;
  return isReviewerLogin(author.login, viewerLogin);
}

function describeThread(thread) {
  const body = thread.firstComment?.body ?? '';
  return {
    id: thread.id,
    path: thread.path,
    line: thread.line ?? thread.originalLine ?? null,
    title: titleFromComment(body),
    body,
    fingerprint: extractFingerprint(body),
    severity: extractSeverity(body),
  };
}

async function loadOutstandingBlockingThreads(gh, owner, repo, number, viewerLogin) {
  const threads = await gh.getReviewThreads(owner, repo, number);
  return threads
    .filter((thread) => !thread.isResolved)
    .filter((thread) => isReviewerOwnedThread(thread, viewerLogin))
    .map(describeThread)
    .filter((thread) => thread.severity === 'blocking' && thread.fingerprint)
    .map((thread) => ({ ...thread, status: 'indeterminate' }));
}

function matchRequiredCheck(item, reviewerAppId) {
  const context = typeof item === 'string' ? item : item?.context;
  if (context !== CHECK_NAME) return { relevant: false };
  if (typeof item === 'string') return { relevant: true, ok: true };
  const source = item.integration_id ?? item.app_id;
  // Classic branch protection uses app_id -1 to mean any app may satisfy the check.
  if (source === undefined || source === null || source === '' || String(source) === '-1') {
    return { relevant: true, ok: true };
  }
  if (reviewerAppId && String(source) === String(reviewerAppId)) return { relevant: true, ok: true };
  return {
    relevant: true,
    ok: false,
    reason: reviewerAppId
      ? `required check "${CHECK_NAME}" is pinned to app id ${source}, not the reviewer app; re-bind the required check to the reviewer app or remove the source pin`
      : `required check "${CHECK_NAME}" is pinned to app id ${source}, but PEER_REVIEW_APP_ID is unavailable to verify the reviewer app source`,
  };
}

async function verifyRequiredProtection(gh, owner, repo, branch, reviewerAppId) {
  let matched = false;
  let mismatchReason = null;
  const check = (item) => {
    const match = matchRequiredCheck(item, reviewerAppId);
    if (!match.relevant) return;
    if (match.ok) matched = true;
    else mismatchReason = match.reason;
  };
  const rules = await gh.getAppliedRules(owner, repo, branch);
  if (Array.isArray(rules)) {
    for (const rule of rules) {
      if (rule?.type !== 'required_status_checks') continue;
      const required = rule?.parameters?.required_status_checks ?? [];
      for (const item of required) check(item);
    }
  }
  const classic = await gh.getRequiredStatusChecks(owner, repo, branch);
  if (classic && typeof classic === 'object') {
    for (const item of Array.isArray(classic.contexts) ? classic.contexts : []) check(item);
    for (const item of Array.isArray(classic.checks) ? classic.checks : []) check(item);
  }
  if (mismatchReason) return { verified: false, reason: mismatchReason };
  return { verified: matched, reason: null };
}

async function armAutoMerge({ gh, owner, repo, pr, reviewerAppId }) {
  const preconditions = evaluateAutoMergePreconditions(pr);
  if (!preconditions.ok) return preconditions;
  const branch = pr.base?.ref;
  let protectionResult;
  try {
    protectionResult = await verifyRequiredProtection(gh, owner, repo, branch, reviewerAppId);
  } catch (error) {
    return { armed: false, status: 'not_armed', reason: `could not verify required protections: ${error.message}` };
  }
  if (!protectionResult.verified && protectionResult.reason) {
    return { armed: false, status: 'not_armed', reason: protectionResult.reason };
  }
  const protection = evaluateRequiredProtection({
    baseBranch: branch,
    protectionVerified: protectionResult.verified,
  });
  if (!protection.ok) return protection;
  try {
    await gh.enableAutoMerge(pr.node_id);
    return { armed: true, status: 'armed', reason: 'squash auto-merge armed' };
  } catch (error) {
    const message = String(error?.message ?? '');
    if (/already enabled|already been enabled/i.test(message)) {
      return { armed: true, status: 'already_armed', reason: 'squash auto-merge already armed' };
    }
    return { armed: false, status: 'not_armed', reason: `could not arm auto-merge: ${message}` };
  }
}

async function settleAutoMerge({ gh, owner, repo, pr, allowed, reason, reviewerAppId }) {
  if (allowed) return armAutoMerge({ gh, owner, repo, pr, reviewerAppId });
  const method = String(pr?.auto_merge?.merge_method ?? '').toUpperCase();
  if (pr?.auto_merge && method === 'SQUASH') {
    if (!pr.node_id) {
      return {
        armed: true,
        status: 'disarm_failed',
        reason: `auto-merge remains armed but ${reason}; could not disarm: PR node id is missing`,
      };
    }
    try {
      await gh.disableAutoMerge(pr.node_id);
      return { armed: false, status: 'disarmed', reason: `squash auto-merge disarmed: ${reason}` };
    } catch (error) {
      return {
        armed: true,
        status: 'disarm_failed',
        reason: `auto-merge remains armed but ${reason}; could not disarm: ${error.message}`,
      };
    }
  }
  if (pr?.auto_merge) {
    return {
      armed: false,
      status: 'not_armed',
      reason: `auto-merge is already armed with merge method ${method || 'unknown'}; not replacing an existing merge method`,
    };
  }
  return { armed: false, status: 'not_armed', reason };
}

async function run() {
  log(`Starting peer review: event=${process.env.GITHUB_EVENT_NAME ?? '?'} repo=${process.env.GITHUB_REPOSITORY ?? '?'} model=${process.env.REVIEW_MODEL ?? '(unset)'}`);
  const token = (process.env.GITHUB_TOKEN ?? '').trim();
  if (!token) {
    fail(
      'GITHUB_TOKEN is not available. The reusable workflow must mint and pass the GitHub App installation token. ' +
        'There is no fallback to the workflow token. Zero model calls made.',
    );
    return 1;
  }
  const [owner, repo] = String(process.env.GITHUB_REPOSITORY ?? '').split('/');
  if (!owner || !repo) {
    fail('GITHUB_REPOSITORY is not set to owner/repo.');
    return 1;
  }
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath || !fs.existsSync(eventPath)) {
    fail('GITHUB_EVENT_PATH is not readable; this reusable workflow only supports pull_request events.');
    return 1;
  }
  const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  const eventPr = event.pull_request;
  if (!eventPr || !eventPr.number) {
    fail('This reusable workflow only supports pull_request events. Merge queues (merge_group) are not supported in v1.');
    return 1;
  }
  const readyForReview = event.action === 'ready_for_review';
  const number = eventPr.number;
  const reviewerAppId = String(process.env.PEER_REVIEW_APP_ID ?? '').trim();
  const gh = new GitHub({ token });

  let pr = eventPr;
  let prFetchError = null;
  try {
    pr = await gh.getPull(owner, repo, number);
    state.latestPr = pr;
  } catch (error) {
    prFetchError = error;
  }

  // A ready_for_review event declares the PR ready. If the (API) metadata still
  // reports draft, treat that flag as stale for this run so the review publishes.
  // Only a draft flag present at the start of a ready_for_review run is stale;
  // a draft flag appearing later (pre-publish re-read) is a real conversion.
  const staleDraftOverride = readyForReview && pr.draft === true;
  const headSha = pr.head?.sha ?? eventPr.head?.sha;
  if (!headSha) {
    fail('Could not determine the PR head SHA.');
    return 1;
  }
  const baseBranch = pr.base?.ref ?? eventPr.base?.ref;
  const checks = new Checks(gh, { owner, repo, headSha });
  state.checks = checks;

  const finish = async ({ conclusion, title, summary, category, infrastructure = false, extra = {} }) => {
    if (state.finished) return conclusion === 'failure' ? 1 : 0;
    state.finished = true;
    if (
      conclusion === 'failure' &&
      ['blocking', 'incomplete', 'infrastructure', 'config'].includes(category) &&
      extra.auto_merge === undefined
    ) {
      const candidate = state.latestPr ?? pr;
      const candidateIsFork =
        !candidate?.head?.repo?.full_name || candidate.head.repo.full_name !== candidate?.base?.repo?.full_name;
      if (candidate?.state === 'open' && !candidate.draft && !candidateIsFork) {
        extra.auto_merge = await settleAutoMerge({
          gh,
          owner,
          repo,
          pr: candidate,
          allowed: false,
          reason: `review outcome is ${category}; auto-merge is armed only on a clean verdict`,
          reviewerAppId,
        });
      }
    }
    log(`Outcome: ${conclusion} (${category}) — ${title}`);
    log(`Summary: ${summary}`);
    if (extra.auto_merge) {
      log(`Auto-merge: ${extra.auto_merge.status} (armed=${Boolean(extra.auto_merge.armed)}) — ${extra.auto_merge.reason ?? 'no reason'}`);
    }
    const text = renderCheckText({ category, infrastructure, ...extra });
    const updated = await checks.complete(conclusion, title, summary, text);
    if (!updated) {
      fail(
        `Could not emit required check "${CHECK_NAME}". Check that the reviewer GitHub App installation grants ` +
          '"checks: write" and "pull-requests: write" permissions and that the installation token is valid.',
      );
      return 1;
    }
    return conclusion === 'failure' ? 1 : 0;
  };

  if (prFetchError) {
    return finish({
      conclusion: 'failure',
      title: 'Peer review failed: could not read PR metadata',
      summary: `GitHub API error while reading the PR: ${prFetchError.message}`,
      category: 'infrastructure',
      infrastructure: true,
      extra: { root_cause: prFetchError.message },
    });
  }

  // Every invoked run must fail closed when it cannot review. The caller's reusable
  // workflow job is itself a status check: returning 0 here would satisfy the gate
  // even if we never create the dedicated peer-review check.
  // `pr` here is the API response (getPull); if getPull failed we already returned
  // above, so the event payload's draft flag is never consulted on this path.
  // A ready_for_review event always runs a real review of the current head, even
  // when the API still reports a stale draft flag: marking ready must overwrite
  // any draft-era failing result rather than stand forever.
  if (pr.draft && !readyForReview) {
    return finish({
      conclusion: 'failure',
      title: 'Peer review pending: draft PR',
      summary: 'Draft PRs are not reviewed. Mark this PR ready for review to trigger a review of this head.',
      category: 'draft',
      extra: { head_sha: headSha, base_branch: baseBranch, auto_merge_armed: false },
    });
  }

  // Closed or merged PRs are not reviewed.
  if (pr.state && pr.state !== 'open') {
    return finish({
      conclusion: 'failure',
      title: 'Peer review unavailable: PR is not open',
      summary: `PR state is "${pr.state}". No review was performed.`,
      category: 'closed',
      extra: { head_sha: headSha, base_branch: baseBranch, auto_merge_armed: false },
    });
  }

  // Even metadata-only edits must run: a no-op would produce a successful
  // workflow job for an unreviewed head. Completed reviews are reused below.
  if (event.action === 'edited') {
    const from = event.changes?.base?.ref?.from;
    if (from && from !== baseBranch) {
      log(`Base branch retargeted from "${from}" to "${baseBranch}". Re-reviewing against the new base.`);
    }
  }

  await checks.start();

  // Fork PRs: explicit trusted manual exception. API data only, never checkout or execute PR code.
  const headRepo = pr.head?.repo?.full_name ?? null;
  const baseRepo = pr.base?.repo?.full_name ?? null;
  const isFork = !headRepo || headRepo !== baseRepo;
  if (isFork) {
    log('Fork PR: manual review required; check fails closed and auto-merge is not armed.');
    const outcome = forkManualExceptionOutcome();
    return finish({ ...outcome, extra: { ...outcome.extra, head_repo: headRepo, base_repo: baseRepo } });
  }

  // Configuration validation: explicit model, explicit endpoint, explicit key, no fallback.
  const config = validateConfig({
    reviewModel: process.env.REVIEW_MODEL ?? '',
    reviewEndpoint: process.env.REVIEW_ENDPOINT ?? '',
    implementerModel: process.env.IMPLEMENTER_MODEL ?? '',
    env: process.env,
  });
  if (!config.ok) {
    return finish({
      conclusion: 'failure',
      title: `Peer review configuration error${config.code ? ` (${config.code})` : ''}`,
      summary: config.message,
      category: 'config',
      infrastructure: false,
      extra: { root_cause: config.message, config_code: config.code },
    });
  }
  log(`Reviewer endpoint: ${config.endpoint} (model id verbatim: ${config.modelId})`);

  const viewerLogin = await gh.getViewerLogin();
  if (!viewerLogin) {
    return finish({
      conclusion: 'failure',
      title: 'Peer review failed: could not determine reviewer identity',
      summary:
        'GitHub GraphQL viewer login is unavailable. Reviewer-owned reviews and threads cannot be ' +
        'identified safely, so the check fails closed instead of ignoring outstanding blocking threads.',
      category: 'infrastructure',
      infrastructure: true,
      extra: { root_cause: 'viewer login unavailable', head_sha: headSha, base_branch: baseBranch },
    });
  }
  log(`Reviewer identity: ${viewerLogin}`);
  const reviews = await gh.listReviews(owner, repo, number);

  // Identity: repository, PR number, head SHA, target branch, effective merge-base SHA.
  let mergeBaseSha = null;
  try {
    mergeBaseSha = await gh.getMergeBase(owner, repo, pr.base.sha, headSha);
  } catch (error) {
    return finish({
      conclusion: 'failure',
      title: 'Peer review failed: could not determine merge-base',
      summary: `GitHub API error while computing the merge-base: ${error.message}. No review was published.`,
      category: 'infrastructure',
      infrastructure: true,
      extra: { root_cause: error.message, head_sha: headSha, base_branch: baseBranch },
    });
  }
  if (!mergeBaseSha) {
    return finish({
      conclusion: 'failure',
      title: 'Peer review failed: incomplete review (merge-base unavailable)',
      summary: 'GitHub compare API returned no merge-base commit. Review identity is incomplete, so the check fails closed.',
      category: 'incomplete',
      infrastructure: false,
      extra: { root_cause: 'merge-base unavailable', head_sha: headSha, base_branch: baseBranch },
    });
  }

  // Changed files and policy classification (needed before reuse so protected
  // paths still block/disarm auto-merge on an already-reviewed head).
  let rawFiles;
  try {
    rawFiles = await gh.listPullFiles(owner, repo, number);
  } catch (error) {
    return finish({
      conclusion: 'failure',
      title: 'Peer review failed: could not list changed files',
      summary: `GitHub API error while listing changed files: ${error.message}. No review was published.`,
      category: 'infrastructure',
      infrastructure: true,
      extra: { root_cause: error.message, head_sha: headSha, base_branch: baseBranch },
    });
  }
  if (rawFiles.length >= MAX_FILES) {
    return finish({
      conclusion: 'failure',
      title: 'Peer review failed: incomplete review (too many changed files)',
      summary:
        `The PR has at least ${MAX_FILES} changed files. The GitHub files API cannot provide a complete diff, ` +
        'so this is an incomplete-review failure, not a clean verdict.',
      category: 'incomplete',
      infrastructure: false,
      extra: { root_cause: 'changed file count reached API pagination cap', max_files: MAX_FILES },
    });
  }
  const classified = rawFiles.map(classifyFile);
  const truncated = classified.filter((file) => file.missingPatch);
  if (truncated.length > 0) {
    const names = truncated.map((file) => file.path).join(', ');
    return finish({
      conclusion: 'failure',
      title: 'Peer review failed: incomplete review (diff patch unavailable or truncated)',
      summary:
        `The diff for these eligible files could not be fetched in full: ${names}. ` +
        'Missing or truncated eligible changes fail closed; they are never disclosed as clean.',
      category: 'incomplete',
      infrastructure: false,
      extra: { root_cause: `missing patch for: ${names}`, truncated_files: truncated.map((file) => file.path) },
    });
  }

  const eligibleFiles = classified.filter((file) => !file.excluded);
  const excludedFiles = classified.filter((file) => file.excluded);
  const protectedPaths = classified
    .filter((file) => file.protected)
    .map((file) => {
      if (isProtectedPath(file.path)) return file.path;
      return file.previousPath ? `${file.previousPath} -> ${file.path}` : file.path;
    });
  const renameMap = new Map(
    classified.filter((file) => file.previousPath).map((file) => [file.previousPath, file.path]),
  );
  const eligibleByPath = new Map(eligibleFiles.map((file) => [file.path, file]));

  // Identical completed identities are reused with zero additional inference.
  const existingReview = reviews.find((review) => {
    if (review.commit_id !== headSha) return false;
    if (review.state === 'DISMISSED' || review.state === 'PENDING') return false;
    if (!isReviewerOwnedReview(review, viewerLogin)) return false;
    const meta = parseReviewMeta(review.body);
    return (
      meta.baseBranch === baseBranch &&
      meta.mergeBaseSha === mergeBaseSha &&
      (meta.verdict === 'clean' || meta.verdict === 'blocking')
    );
  });
  if (existingReview) {
    const meta = parseReviewMeta(existingReview.body);
    const clean = meta.verdict === 'clean';
    let outstanding = [];
    if (clean) {
      try {
        outstanding = await loadOutstandingBlockingThreads(gh, owner, repo, number, viewerLogin);
      } catch (error) {
        return finish({
          conclusion: 'failure',
          title: 'Peer review failed: could not verify outstanding threads before reusing a clean review',
          summary: `GitHub API error while reading review threads: ${error.message}. No check is marked clean.`,
          category: 'infrastructure',
          infrastructure: true,
          extra: { root_cause: error.message, head_sha: headSha, base_branch: baseBranch, merge_base_sha: mergeBaseSha },
        });
      }
    }
    log(`Existing completed review for head ${headSha.slice(0, 12)} on base "${baseBranch}" reused; zero model calls.`);
    const autoMergeDecision = evaluateAutoMergeVerdict({
      verdict: clean ? 'clean' : 'blocking',
      outstandingThreads: outstanding.length,
      protectedPaths,
    });
    const autoMerge = await settleAutoMerge({
      gh,
      owner,
      repo,
      pr,
      allowed: autoMergeDecision.ok,
      reason: autoMergeDecision.reason,
      reviewerAppId,
    });
    if (clean && outstanding.length > 0) {
      return finish({
        conclusion: 'failure',
        title: `Peer review incomplete: ${outstanding.length} unresolved blocking thread(s) remain`,
        summary:
          'A clean completed review exists for this head, but reviewer-owned blocking threads are still unresolved. ' +
          'Resolve them or push a new head so remediation can be verified.',
        category: 'blocking',
        infrastructure: false,
        extra: {
          reused_review: true,
          review_url: existingReview.html_url ?? null,
          head_sha: headSha,
          base_branch: baseBranch,
          merge_base_sha: mergeBaseSha,
          unresolved_threads: outstanding.map((thread) => ({
            fingerprint: thread.fingerprint,
            path: thread.path,
            line: thread.line,
          })),
          auto_merge: autoMerge,
        },
      });
    }
    return finish({
      conclusion: clean ? 'success' : 'failure',
      title: clean
        ? 'Peer review passed (existing review reused for this head)'
        : 'Peer review failed: existing blocking findings for this head',
      summary: clean
        ? `Reused the completed clean review for ${headSha.slice(0, 12)} on base "${baseBranch}". ` +
          `Auto-merge: ${autoMerge.status}${autoMerge.reason ? ` — ${autoMerge.reason}` : ''}.`
        : `Reused the completed blocking review for ${headSha.slice(0, 12)} on base "${baseBranch}". Fix findings or push a new head.`,
      category: clean ? 'clean' : 'blocking',
      infrastructure: false,
      extra: {
        reused_review: true,
        review_url: existingReview.html_url ?? null,
        head_sha: headSha,
        base_branch: baseBranch,
        merge_base_sha: mergeBaseSha,
        auto_merge: autoMerge,
      },
    });
  }

  // Reviewer-owned unresolved blocking threads (never human-authored threads).
  const outstandingThreads = await loadOutstandingBlockingThreads(gh, owner, repo, number, viewerLogin);

  const noReviewable = eligibleFiles.length === 0 && outstandingThreads.length === 0;
  const startedAtMs = Date.now();
  const deadline = startedAtMs + LIMITS.maxWallMs;

  let parsedResponse = null;
  let modelCall = { attempts: 0, retries: 0, durationMs: 0, usage: null, estimatedCostUsd: null };
  let inputChars = 0;
  const warnings = [];
  const reviewedLinkedIssues = [];

  if (noReviewable) {
    parsedResponse = {
      ok: true,
      value: {
        summary: 'No reviewable files changed. Only policy-excluded generated files changed.',
        findings: [],
        coverage: [],
        outstanding: [],
      },
    };
  } else {
    // Linked issues (untrusted context, fetched via API; unfetchable explicit link = incomplete review).
    const issueRefs = findLinkedIssueReferences(pr.body ?? '', owner, repo);
    if (issueRefs.length > MAX_LINKED_ISSUES) {
      return finish({
        conclusion: 'failure',
        title: 'Peer review failed: incomplete review (too many linked issues)',
        summary:
          `The PR references ${issueRefs.length} issues, above the limit of ${MAX_LINKED_ISSUES}. ` +
          'Context was not silently truncated.',
        category: 'incomplete',
        infrastructure: false,
        extra: { root_cause: 'linked issue count over limit' },
      });
    }
    const linkedIssues = [];
    for (const ref of issueRefs) {
      try {
        const issue = await gh.getIssue(owner, repo, ref.number);
        linkedIssues.push({
          number: ref.number,
          title: issue.title ?? '',
          state: issue.state ?? 'unknown',
          body: issue.body ?? '',
        });
        reviewedLinkedIssues.push({ number: ref.number, title: issue.title ?? '' });
      } catch (error) {
        if (!ref.explicit && error.status === 404) {
          warnings.push(`Ignored loose reference #${ref.number}: it is not an issue or pull request in this repository.`);
          continue;
        }
        const message = `Linked issue #${ref.number} could not be fetched: ${error.message}`;
        return finish({
          conclusion: 'failure',
          title: 'Peer review failed: incomplete review (linked issue unavailable)',
          summary: `${message} Context is incomplete, so the review fails closed.`,
          category: 'incomplete',
          infrastructure: false,
          extra: { root_cause: message },
        });
      }
    }

    // Consumer AGENTS.md from the trusted base revision. Never from the PR checkout.
    let agentsMd = null;
    try {
      agentsMd = await gh.getContentText(owner, repo, 'AGENTS.md', pr.base.sha);
    } catch (error) {
      const message = `AGENTS.md could not be fetched from trusted revision ${pr.base.sha}: ${error.message}`;
      return finish({
        conclusion: 'failure',
        title: 'Peer review failed: incomplete review (AGENTS.md unavailable)',
        summary: `${message} The review fails closed.`,
        category: 'incomplete',
        infrastructure: false,
        extra: { root_cause: message },
      });
    }

    const rubric = fs.readFileSync(RUBRIC_PATH, 'utf8');
    const built = buildMessages({
      rubric,
      pr: {
        repository: `${owner}/${repo}`,
        number,
        title: pr.title ?? '',
        body: pr.body ?? '',
        author: pr.user?.login ?? 'unknown',
        baseBranch,
        baseSha: pr.base.sha,
        headSha,
        mergeBaseSha,
      },
      linkedIssues,
      agentsMd,
      eligibleFiles,
      exclusions: excludedFiles.map((file) => ({
        path: file.path,
        status: file.status,
        reason: file.excludedReason,
      })),
      outstanding: outstandingThreads.map((thread) => ({
        fingerprint: thread.fingerprint,
        path: thread.path,
        line: thread.line,
        title: thread.title,
        body: thread.body,
      })),
      implementer: config.implementer,
      noReviewable: false,
    });
    if (!built.ok) {
      return finish({
        conclusion: 'failure',
        title: 'Peer review failed: incomplete review (input over size limit)',
        summary: built.error,
        category: 'incomplete',
        infrastructure: false,
        extra: { root_cause: built.error, input_chars: built.chars, max_input_chars: built.limit },
      });
    }
    inputChars = built.chars;

    const sessionSeed = `${process.env.GITHUB_RUN_ID ?? 'run'}:${owner}/${repo}#${number}:${headSha}`;
    const result = await callProvider({
      model: config.model.raw,
      modelId: config.modelId,
      endpoint: config.endpoint,
      apiKey: config.apiKey,
      legacy: config.legacy,
      messages: built.messages,
      deadline,
      session: deriveSessionId(sessionSeed),
    });
    modelCall = {
      attempts: result.attempts,
      retries: result.retries,
      durationMs: result.durationMs,
      usage: result.usage,
      estimatedCostUsd: result.estimatedCostUsd,
    };
    const runExtra = {
      model: config.model.raw,
      provider: config.providerName,
      attempts: result.attempts,
      retries: result.retries,
      duration_ms: result.durationMs,
      usage: result.usage,
      estimated_cost_usd: result.estimatedCostUsd,
      input_chars: inputChars,
      max_input_chars: LIMITS.maxInputChars,
      implementer: config.implementer,
    };
    if (!result.ok) {
      const infrastructure = Boolean(result.infrastructure);
      return finish({
        conclusion: 'failure',
        title: infrastructure
          ? `Peer review failed: infrastructure error (${result.kind}${result.status ? ` HTTP ${result.status}` : ''})`
          : `Peer review failed: incomplete review (${result.kind})`,
        summary:
          `${result.message} ` +
          (infrastructure
            ? 'This is an infrastructure/provider failure, not a code finding: do not spend implementation effort on it.'
            : 'The review fails closed; no clean verdict is published.'),
        category: infrastructure ? 'infrastructure' : 'incomplete',
        infrastructure,
        extra: { ...runExtra, root_cause: result.message, provider_error_kind: result.kind },
      });
    }

    const parsed = parseModelResponse(result.text, {
      eligibleFiles: eligibleFiles.map((file) => file.path),
      outstandingFingerprints: outstandingThreads.map((thread) => thread.fingerprint),
    });
    if (!parsed.ok) {
      return finish({
        conclusion: 'failure',
        title: 'Peer review failed: incomplete review (model output failed schema validation)',
        summary: `${parsed.error}. No GitHub review was published.`,
        category: 'incomplete',
        infrastructure: false,
        extra: { ...runExtra, root_cause: parsed.error },
      });
    }
    parsedResponse = parsed;
  }

  // Build findings. Any severity other than blocking is already rejected by schema validation.
  const blockingFindings = [];
  const advisoryFindings = [];
  for (const finding of parsedResponse.value.findings) {
    const fingerprint = fingerprintFinding(finding.file, finding.title);
    const info = eligibleByPath.get(finding.file);
    let anchorable = false;
    if (info && finding.line && info.patch) {
      anchorable = parseNewLineNumbers(info.patch).has(finding.line);
    }
    const enriched = { ...finding, fingerprint, anchorable };
    if (finding.severity === 'blocking') blockingFindings.push(enriched);
    else advisoryFindings.push(enriched);
  }

  // Reconcile outstanding threads: classify, reuse threads for equivalent findings, resolve only fixed.
  const statusByFingerprint = new Map(
    parsedResponse.value.outstanding.map((entry) => [entry.fingerprint, entry.status]),
  );
  for (const thread of outstandingThreads) {
    thread.status = statusByFingerprint.get(thread.fingerprint) ?? 'indeterminate';
  }
  for (const finding of blockingFindings) {
    const match = findThreadForFinding(finding, outstandingThreads, renameMap);
    if (match) {
      finding.reusedThread = match;
      // A finding that is still reported is never treated as fixed.
      match.status = 'still_present';
    }
  }
  const toResolve = outstandingThreads.filter((thread) => thread.status === 'fixed');

  // Immediately before publishing or resolving threads, verify the PR identity again.
  let current;
  try {
    current = await gh.getPull(owner, repo, number);
  } catch (error) {
    return finish({
      conclusion: 'failure',
      title: 'Peer review failed: could not verify PR identity before publishing',
      summary: `GitHub API error while re-reading the PR: ${error.message}. No review was published.`,
      category: 'infrastructure',
      infrastructure: true,
      extra: {
        model: config.model.raw,
        provider: config.providerName,
        attempts: modelCall.attempts,
        retries: modelCall.retries,
        duration_ms: modelCall.durationMs,
        usage: modelCall.usage,
        estimated_cost_usd: modelCall.estimatedCostUsd,
        root_cause: error.message,
      },
    });
  }
  state.latestPr = current;
  const headMoved = current.head?.sha !== headSha;
  const prChanged =
    current.state !== 'open' ||
    (current.draft && !staleDraftOverride) ||
    headMoved ||
    current.base?.ref !== baseBranch;
  let currentMergeBase = null;
  let mergeBaseChanged = false;
  if (!prChanged) {
    try {
      currentMergeBase = await gh.getMergeBase(owner, repo, current.base.sha, headSha);
    } catch (error) {
      return finish({
        conclusion: 'failure',
        title: 'Peer review failed: could not verify merge-base before publishing',
        summary: `GitHub API error while re-computing the merge-base: ${error.message}. No review was published.`,
        category: 'infrastructure',
        infrastructure: true,
        extra: {
          model: config.model.raw,
          provider: config.providerName,
          attempts: modelCall.attempts,
          retries: modelCall.retries,
          duration_ms: modelCall.durationMs,
          usage: modelCall.usage,
          estimated_cost_usd: modelCall.estimatedCostUsd,
          root_cause: error.message,
        },
      });
    }
    mergeBaseChanged = !currentMergeBase || currentMergeBase !== mergeBaseSha;
  }
  if (prChanged || mergeBaseChanged) {
    // The workflow job is also a check on the old head; never let an unreviewed
    // run finish successfully, even when its dedicated check belongs to an old SHA.
    const conclusion = supersededConclusion();
    log(`PR changed during review (head, base, merge-base, draft or open state). Publishing nothing; check is ${conclusion}.`);
    return finish({
      conclusion,
      title: headMoved ? 'Peer review superseded' : 'Peer review superseded: review must run again',
      summary:
        'The PR head SHA, target branch, merge-base, draft state or open state changed during review. ' +
        'No review was published and no threads were resolved. The current revision needs its own run.',
      category: 'superseded',
      infrastructure: false,
      extra: {
        reviewed_head_sha: headSha,
        current_head_sha: current.head?.sha ?? null,
        reviewed_base_branch: baseBranch,
        current_base_branch: current.base?.ref ?? null,
        reviewed_merge_base_sha: mergeBaseSha,
        current_merge_base_sha: currentMergeBase,
        model: config.model.raw,
        provider: config.providerName,
        attempts: modelCall.attempts,
        retries: modelCall.retries,
        duration_ms: modelCall.durationMs,
      },
    });
  }

  // Resolve only positively verified fixed threads. Never resolve human-authored threads.
  const resolvedThreads = [];
  const failedResolveThreads = [];
  for (const thread of toResolve) {
    try {
      await gh.resolveReviewThread(thread.id);
      resolvedThreads.push(thread);
    } catch (error) {
      failedResolveThreads.push({ ...thread, status: 'unresolved (resolve failed)' });
      warnings.push(`Could not resolve verified-fixed thread ${thread.fingerprint}: ${error.message}`);
    }
  }
  const resolveFailed = failedResolveThreads.length > 0;
  const retainedThreads = outstandingThreads.filter((thread) => thread.status !== 'fixed');
  retainedThreads.push(...failedResolveThreads);
  const hasBlocking = blockingFindings.length > 0 || retainedThreads.length > 0;
  const verdict = hasBlocking ? 'blocking' : 'clean';

  const meta = {
    model: config.model.raw,
    provider: config.providerName,
    durationMs: modelCall.durationMs,
    attempts: modelCall.attempts,
    retries: modelCall.retries,
    usage: modelCall.usage,
    estimatedCostUsd: modelCall.estimatedCostUsd,
    inputChars,
    maxInputChars: LIMITS.maxInputChars,
    implementer: config.implementer,
  };
  const reviewBody = renderReviewBody({
    headSha,
    mergeBaseSha,
    baseBranch,
    verdict,
    summary: parsedResponse.value.summary,
    blockingFindings,
    advisoryFindings,
    coverage: eligibleFiles.map((file) => file.path),
    exclusions: excludedFiles.map((file) => ({
      path: file.path,
      status: file.status,
      reason: file.excludedReason,
    })),
    retainedThreads,
    resolvedThreads,
    protectedPaths,
    linkedIssues: reviewedLinkedIssues,
    meta,
    warnings,
    noReviewable,
  });
  const inlineComments = buildInlineComments(blockingFindings);

  const canApprove = verdict === 'clean' && protectedPaths.length === 0;
  const shouldAttemptApprove =
    canApprove &&
    !(current.user?.login && isReviewerLogin(current.user.login, viewerLogin));
  const reviewPayload = {
    commit_id: headSha,
    body: reviewBody,
    event: shouldAttemptApprove ? 'APPROVE' : 'COMMENT',
    comments: inlineComments,
  };

  const findPublishedReview = async () => {
    try {
      const latest = await gh.listReviews(owner, repo, number);
      return latest.find(
        (review) =>
          review.commit_id === headSha &&
          review.state !== 'DISMISSED' &&
          review.state !== 'PENDING' &&
          isReviewerOwnedReview(review, viewerLogin) &&
          parseReviewMeta(review.body).baseBranch === baseBranch &&
          parseReviewMeta(review.body).mergeBaseSha === mergeBaseSha &&
          parseReviewMeta(review.body).verdict === verdict,
      );
    } catch {
      return null;
    }
  };

  let publishedReview = null;
  try {
    publishedReview = await gh.createReview(owner, repo, number, reviewPayload);
  } catch (error) {
    // Reconcile partial publication before retrying: never publish duplicate findings.
    publishedReview = await findPublishedReview();
    if (!publishedReview) {
      if (reviewPayload.event === 'APPROVE') {
        try {
          publishedReview = await gh.createReview(owner, repo, number, { ...reviewPayload, event: 'COMMENT' });
        } catch (error2) {
          return finish({
            conclusion: 'failure',
            title: 'Peer review failed: could not publish native review',
            summary: `The first publish (${reviewPayload.event}) failed (${error.message}) and the COMMENT fallback failed (${error2.message}).`,
            category: 'infrastructure',
            infrastructure: true,
            extra: {
              model: config.model.raw,
              provider: config.providerName,
              attempts: modelCall.attempts,
              retries: modelCall.retries,
              duration_ms: modelCall.durationMs,
              usage: modelCall.usage,
              estimated_cost_usd: modelCall.estimatedCostUsd,
              root_cause: error2.message,
            },
          });
        }
      } else {
        return finish({
          conclusion: 'failure',
          title: 'Peer review failed: could not publish native review',
          summary: `GitHub API error while publishing the review: ${error.message}. No review or thread resolution is recorded.`,
          category: 'infrastructure',
          infrastructure: true,
          extra: {
            model: config.model.raw,
            provider: config.providerName,
            ...modelCall,
            root_cause: error.message,
          },
        });
      }
    }
  }

  // Auto-merge is armed only on a clean verdict with no outstanding blocking threads and no protected-path changes.
  const autoMergeDecision = evaluateAutoMergeVerdict({
    verdict,
    outstandingThreads: retainedThreads.length,
    protectedPaths,
  });
  const autoMerge = await settleAutoMerge({
    gh,
    owner,
    repo,
    pr: current,
    allowed: autoMergeDecision.ok,
    reason: autoMergeDecision.reason,
    reviewerAppId,
  });

  const reviewUrl = publishedReview?.html_url ?? null;
  const finalExtra = {
    model: config.model.raw,
    provider: config.providerName,
    attempts: modelCall.attempts,
    retries: modelCall.retries,
    duration_ms: modelCall.durationMs,
    usage: modelCall.usage,
    estimated_cost_usd: modelCall.estimatedCostUsd,
    input_chars: inputChars,
    max_input_chars: LIMITS.maxInputChars,
    implementer: config.implementer,
    head_sha: headSha,
    base_branch: baseBranch,
    merge_base_sha: mergeBaseSha,
    review_url: reviewUrl,
    protected_paths: protectedPaths,
    linked_issues: reviewedLinkedIssues,
    excluded_files: excludedFiles.map((file) => file.path),
    advisory_count: advisoryFindings.length,
    blocking_count: blockingFindings.length,
    recovered_threads: retainedThreads.map((thread) => ({
      fingerprint: thread.fingerprint,
      path: thread.path,
      line: thread.line,
      status: thread.status,
    })),
    resolved_threads: resolvedThreads.map((thread) => thread.fingerprint),
    auto_merge: autoMerge,
  };

  if (resolveFailed) {
    return finish({
      conclusion: 'failure',
      title: 'Peer review failed: could not resolve verified-fixed threads',
      summary: warnings.join(' '),
      category: 'infrastructure',
      infrastructure: true,
      extra: { ...finalExtra, root_cause: warnings.join(' ') },
    });
  }

  if (verdict === 'clean') {
    return finish({
      conclusion: 'success',
      title: 'Peer review passed',
      summary:
        `Clean review of ${headSha.slice(0, 12)} on base "${baseBranch}" with \`${config.model.raw}\`. ` +
        `${advisoryFindings.length} advisory finding(s), 0 blocking findings. ` +
        `Implementer check: ${config.implementer.status}. ` +
        `Auto-merge: ${autoMerge.status}${autoMerge.reason ? ` — ${autoMerge.reason}` : ''}.`,
      category: 'clean',
      infrastructure: false,
      extra: finalExtra,
    });
  }

  const blockingTitle = `Peer review failed: ${blockingFindings.length} blocking finding(s)`;
  return finish({
    conclusion: 'failure',
    title: blockingTitle,
    summary:
      `Review of ${headSha.slice(0, 12)} on base "${baseBranch}" with \`${config.model.raw}\` has blocking findings. ` +
      `${retainedThreads.length} outstanding blocking thread(s) remain unresolved. ` +
      'Fix the blocking findings and push a new head. The new revision gets a fresh review; resolving native threads alone does not clear a blocking verdict.',
    category: 'blocking',
    infrastructure: false,
    extra: finalExtra,
  });
}

run()
  .then((code) => process.exit(code))
  .catch(async (error) => {
    fail(`Unexpected error: ${error?.stack ?? error}`);
    try {
      if (state.checks && !state.finished) {
        state.finished = true;
        await state.checks.complete(
          'failure',
          'Peer review failed: unexpected infrastructure error',
          String(error?.message ?? error),
          renderCheckText({
            category: 'infrastructure',
            infrastructure: true,
            root_cause: String(error?.message ?? error),
          }),
        );
      }
    } catch (secondary) {
      fail(`Could not update check run after error: ${secondary.message}`);
    }
    process.exit(1);
  });
