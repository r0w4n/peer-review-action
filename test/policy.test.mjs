import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluateAutoMergePreconditions,
  evaluateAutoMergeVerdict,
  evaluateRequiredProtection,
  forkManualExceptionOutcome,
  isReviewerLogin,
  supersededConclusion,
} from '../reviewer/lib/policy.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

test('fork PR check fails closed with manual review required', () => {
  const outcome = forkManualExceptionOutcome();
  assert.equal(outcome.conclusion, 'failure');
  assert.notEqual(outcome.conclusion, 'neutral');
  assert.notEqual(outcome.conclusion, 'success');
  assert.notEqual(outcome.conclusion, 'skipped');
  assert.match(outcome.title, /manual review required/i);
  assert.match(outcome.summary, /manual review required/i);
  assert.equal(outcome.extra.auto_merge_armed, false);
});

test('reviewer login accepts REST and GraphQL Actions bot logins', () => {
  assert.equal(isReviewerLogin('github-actions[bot]', 'github-actions'), true);
  assert.equal(isReviewerLogin('github-actions', 'github-actions'), true);
  assert.equal(isReviewerLogin('github-actions[bot]', 'github-actions[bot]'), true);
  assert.equal(isReviewerLogin('some-user', 'github-actions'), false);
  assert.equal(isReviewerLogin('', 'github-actions'), false);
});

test('reviewer login recognises its own GitHub App bot under REST and GraphQL identity forms', () => {
  assert.equal(isReviewerLogin('r0w4n-peer-review[bot]', 'r0w4n-peer-review'), true);
  assert.equal(isReviewerLogin('r0w4n-peer-review', 'r0w4n-peer-review[bot]'), true);
  assert.equal(isReviewerLogin('R0W4N-Peer-Review[bot]', 'r0w4n-peer-review[bot]'), true);
  assert.equal(isReviewerLogin('r0w4n-peer-review[bot]', 'github-actions'), false);
  assert.equal(isReviewerLogin('r0w4n-peer-review', 'github-actions'), false);
  assert.equal(isReviewerLogin('some-human', 'r0w4n-peer-review[bot]'), false);
  assert.equal(isReviewerLogin('r0w4n-peer-review[bot]', ''), false);
});

test('superseded runs fail closed even when the head SHA moved', () => {
  assert.equal(supersededConclusion(), 'failure');
});

test('auto-merge preconditions block forks, non-ready PRs, and existing merge methods', () => {
  const basePr = () => ({
    state: 'open',
    draft: false,
    node_id: 'PR_1',
    head: { repo: { full_name: 'owner/repo' } },
    base: { repo: { full_name: 'owner/repo' }, ref: 'main' },
    auto_merge: null,
  });
  assert.equal(evaluateAutoMergePreconditions(basePr()).ok, true);

  const fork = basePr();
  fork.head.repo.full_name = 'someone/repo';
  const forkDecision = evaluateAutoMergePreconditions(fork);
  assert.equal(forkDecision.ok, false);
  assert.match(forkDecision.reason, /fork PR/);

  const draft = basePr();
  draft.draft = true;
  assert.equal(evaluateAutoMergePreconditions(draft).ok, false);

  const mergeMethod = basePr();
  mergeMethod.auto_merge = { merge_method: 'merge' };
  const mergeDecision = evaluateAutoMergePreconditions(mergeMethod);
  assert.equal(mergeDecision.ok, false);
  assert.match(mergeDecision.reason, /not replacing an existing merge method/);

  const alreadySquash = basePr();
  alreadySquash.auto_merge = { merge_method: 'squash' };
  const squashDecision = evaluateAutoMergePreconditions(alreadySquash);
  assert.equal(squashDecision.ok, false);
  assert.equal(squashDecision.armed, true);
  assert.equal(squashDecision.status, 'already_armed');
});

test('auto-merge verdict check allows only a clean verdict with no outstanding blocking threads', () => {
  assert.equal(evaluateAutoMergeVerdict({ verdict: 'clean', outstandingThreads: 0 }).ok, true);
  assert.equal(evaluateAutoMergeVerdict({ verdict: 'clean', outstandingThreads: 0, protectedPaths: [] }).ok, true);

  const blocking = evaluateAutoMergeVerdict({ verdict: 'blocking', outstandingThreads: 0 });
  assert.equal(blocking.ok, false);
  assert.equal(blocking.armed, false);
  assert.match(blocking.reason, /clean verdict/);

  const outstanding = evaluateAutoMergeVerdict({ verdict: 'clean', outstandingThreads: 1 });
  assert.equal(outstanding.ok, false);
  assert.equal(outstanding.armed, false);
  assert.match(outstanding.reason, /outstanding blocking thread/);
});

test('auto-merge verdict check refuses to arm when any protected path changed', () => {
  const protectedDecision = evaluateAutoMergeVerdict({
    verdict: 'clean',
    outstandingThreads: 0,
    protectedPaths: ['.github/workflows/peer-review.yml'],
  });
  assert.equal(protectedDecision.ok, false);
  assert.equal(protectedDecision.armed, false);
  assert.equal(protectedDecision.status, 'not_armed');
  assert.match(protectedDecision.reason, /protected path\(s\) changed/);
  assert.match(protectedDecision.reason, /\.github\/workflows\/peer-review\.yml/);
  assert.match(protectedDecision.reason, /owner review and merge required/);

  for (const malformed of [null, '.github/workflows/peer-review.yml']) {
    const malformedDecision = evaluateAutoMergeVerdict({
      verdict: 'clean',
      outstandingThreads: 0,
      protectedPaths: malformed,
    });
    assert.equal(malformedDecision.ok, false);
    assert.equal(malformedDecision.armed, false);
    assert.equal(malformedDecision.status, 'not_armed');
    assert.match(malformedDecision.reason, /protected-path state is unavailable/);
  }
});

test('stacked child on an unprotected parent branch is not armed', () => {
  const blocked = evaluateRequiredProtection({ baseBranch: 'feat/parent-branch', protectionVerified: false });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.armed, false);
  assert.match(blocked.reason, /protected branch/);
  const allowed = evaluateRequiredProtection({ baseBranch: 'main', protectionVerified: true });
  assert.equal(allowed.ok, true);
});

test('per-PR daily review budget is removed', () => {
  const driver = fs.readFileSync(path.join(root, 'reviewer', 'review.mjs'), 'utf8');
  assert.doesNotMatch(driver, /MAX_REVIEWS_PER_DAY/);
  assert.doesNotMatch(driver, /reviewsToday/);
  assert.doesNotMatch(driver, /budget exhausted/i);
  assert.doesNotMatch(driver, /reviews per PR per day/i);
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.doesNotMatch(readme, /reviews per PR per (UTC )?day/i);
  assert.doesNotMatch(readme, /Per-PR budget/i);
});
