import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LIMITS } from '../reviewer/lib/provider.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const headSha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);

function pull(overrides = {}) {
  return {
    number: 10,
    state: 'open',
    draft: false,
    head: { sha: headSha, repo: { full_name: 'owner/repo' } },
    base: { sha: baseSha, ref: 'main', repo: { full_name: 'owner/repo' } },
    user: { login: 'author' },
    node_id: 'PR_10',
    ...overrides,
  };
}

async function runCase({
  eventPr = pull(),
  fetchedPr = eventPr,
  action = 'opened',
  changes,
  env = {},
  moveHead = false,
  secondFetchedPr = null,
  prFetchFails = false,
  reviewable = false,
  protectedPath = false,
  protectedRename = false,
  existingReview = false,
  existingReviewVerdict = 'clean',
  existingReviewUser = { login: 'github-actions[bot]', type: 'Bot' },
  viewerLogin = 'github-actions',
  findings = [],
  modelResponse = null,
  incompleteStream = false,
  protectionVerified = false,
  protectionIntegrationId = undefined,
  classicChecks = null,
  disableAutoMergeFails = false,
  mergeBaseFails = false,
  reviewThreads = [],
}) {
  const changedPath = protectedRename
    ? 'docs/renamed.md'
    : protectedPath
      ? '.github/workflows/ci.yml'
      : 'src/a.js';
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-review-gate-'));
  const eventPath = path.join(temp, 'event.json');
  fs.writeFileSync(eventPath, JSON.stringify({ action, changes, pull_request: eventPr }));
  const checks = [];
  const reviews = [];
  const providerCalls = [];
  let providerHeaders = null;
  const autoMergeCalls = [];
  const resolveCalls = [];
  const authHeaders = [];
  let pullReads = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    let response;
    const url = req.url;
    if (req.headers.authorization && url !== '/chat/completions') authHeaders.push(req.headers.authorization);
    if (url === '/repos/owner/repo/pulls/10') {
      pullReads += 1;
      if (prFetchFails) {
        res.writeHead(403);
        res.end('PR metadata unavailable');
        return;
      }
      if (pullReads > 1 && secondFetchedPr) {
        response = secondFetchedPr;
      } else if (moveHead && pullReads > 1) {
        response = pull({ head: { ...fetchedPr.head, sha: 'c'.repeat(40) } });
      } else {
        response = fetchedPr;
      }
    } else if (url === '/repos/owner/repo/check-runs' && req.method === 'POST') {
      checks.push({ ...body, id: checks.length + 1 });
      response = { id: checks.length };
    } else if (/\/repos\/owner\/repo\/check-runs\/\d+$/.test(url)) {
      Object.assign(checks[Number(url.split('/').at(-1)) - 1], body);
      response = {};
    } else if (url.startsWith('/repos/owner/repo/compare/')) {
      if (mergeBaseFails) {
        res.writeHead(500);
        res.end('compare unavailable');
        return;
      }
      response = { merge_base_commit: { sha: baseSha } };
    } else if (url.startsWith('/repos/owner/repo/pulls/10/files')) {
      response = reviewable ? [{
        filename: changedPath,
        ...(protectedRename ? { status: 'renamed', previous_filename: 'rulesets/protected.yml' } : { status: 'modified' }),
        patch: '@@ -1 +1 @@\n-old\n+new',
      }] : [];
    } else if (url.startsWith('/repos/owner/repo/pulls/10/reviews')) {
      if (req.method === 'POST') {
        response = { ...body, html_url: 'https://example.test/review/1' };
        reviews.push(response);
      } else response = existingReview ? [{
        commit_id: headSha,
        state: 'COMMENTED',
        user: existingReviewUser,
        body: `<!-- peer-review-action:v1 -->\n<!-- peer-review-base: main -->\n<!-- peer-review-head: ${headSha} -->\n<!-- peer-review-merge-base: ${baseSha} -->\n<!-- peer-review-verdict: ${existingReviewVerdict} -->`,
        html_url: 'https://example.test/review/existing',
      }] : [];
    } else if (url === '/chat/completions') {
      providerCalls.push(body);
      providerHeaders = { ...req.headers };
      const content = modelResponse ?? JSON.stringify({
        summary: 'Reviewed the changed file.',
        findings,
        coverage: [{ file: changedPath, status: 'reviewed' }],
        outstanding: [],
      });
      if (incompleteStream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`);
        return;
      }
      response = {
        choices: [{
          message: { content },
          finish_reason: 'stop',
        }],
      };
    } else if (url.startsWith('/repos/owner/repo/contents/AGENTS.md')) {
      res.writeHead(404);
      res.end('not found');
      return;
    } else if (url === '/graphql') {
      if (body.query.includes('viewer { login }')) response = { data: { viewer: { login: viewerLogin } } };
      else if (body.query.includes('reviewThreads(')) {
        response = { data: { repository: { pullRequest: { reviewThreads: { nodes: reviewThreads, pageInfo: { hasNextPage: false } } } } } };
      } else if (body.query.includes('enablePullRequestAutoMerge')) {
        autoMergeCalls.push({ type: 'enable', prId: body.variables?.prId });
        response = { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: '2026-12-30T00:00:00Z', mergeMethod: 'SQUASH' } } } } };
      } else if (body.query.includes('disablePullRequestAutoMerge')) {
        autoMergeCalls.push({ type: 'disable', prId: body.variables?.prId });
        response = disableAutoMergeFails
          ? { errors: [{ message: 'forbidden' }] }
          : { data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } };
      } else if (body.query.includes('resolveReviewThread')) {
        resolveCalls.push(body.variables?.threadId);
        response = { data: { resolveReviewThread: { thread: { id: body.variables?.threadId, isResolved: true } } } };
      } else response = { data: {} };
    } else if (url.startsWith('/repos/owner/repo/rules/')) {
      response = protectionVerified
        ? [{
            type: 'required_status_checks',
            parameters: {
              required_status_checks: [{
                context: 'peer-review',
                ...(protectionIntegrationId !== undefined ? { integration_id: protectionIntegrationId } : {}),
              }],
            },
          }]
        : [];
    } else if (url.includes('/protection/required_status_checks')) {
      response = classicChecks ?? (protectionVerified ? { contexts: ['peer-review'] } : {});
    } else {
      res.writeHead(404);
      res.end(`unexpected ${req.method} ${url}`);
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const child = spawn(process.execPath, ['reviewer/review.mjs'], {
      cwd: root,
      env: {
        ...process.env,
        GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_TOKEN: 'test-token',
        REVIEW_MODEL: 'openai/test-model',
        OPENAI_API_KEY: 'test-key',
        ...(reviewable ? { NODE_OPTIONS: `--import=${path.join(root, 'test/fixtures/mock-provider-fetch.mjs')}` } : {}),
        ...env,
      },
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    return { code, checks, reviews, providerCalls, providerHeaders, autoMergeCalls, resolveCalls, authHeaders, pullReads, output };
  } finally {
    server.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function assertGateClosed(result, expectedChecks) {
  assert.equal(result.code, 1, result.output);
  assert.equal(result.checks.length, expectedChecks, result.output);
  for (const check of result.checks) {
    assert.equal(check.conclusion, 'failure', result.output);
  }
  assert.equal(result.reviews.length, 0);
}

test('draft fails both dedicated check and workflow job; ready_for_review of same head publishes a review', async () => {
  const draft = await runCase({ eventPr: pull({ draft: true }) });
  assertGateClosed(draft, 1);
  assert.match(draft.checks[0].output.title, /draft/i);

  const ready = await runCase({ eventPr: pull(), action: 'ready_for_review', reviewable: true });
  assert.equal(ready.code, 0, ready.output);
  assert.equal(ready.checks[0].conclusion, 'success');
  assert.equal(ready.reviews.length, 1);
  assert.equal(ready.providerCalls.length, 1);
  assert.equal(ready.reviews[0].commit_id, headSha);
});

test('metadata-only edit reviews an unreviewed head rather than succeeding without a review', async () => {
  const result = await runCase({ action: 'edited' });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.equal(result.reviews.length, 1);
});

test('metadata-only edit reuses a completed review without a second model call or review', async () => {
  const result = await runCase({ action: 'edited', reviewable: true, existingReview: true });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.match(result.checks[0].output.title, /reused/i);
  assert.equal(result.providerCalls.length, 0);
  assert.equal(result.reviews.length, 0);
});

test('unreviewed early exits cannot satisfy the gate', async (t) => {
  const cases = {
    closed: { options: { eventPr: pull({ state: 'closed' }) }, checks: 1 },
    fork: { options: { eventPr: pull({ head: { sha: headSha, repo: { full_name: 'other/repo' } } }) }, checks: 1 },
    'missing model': { options: { env: { REVIEW_MODEL: '' } }, checks: 1 },
    'missing provider key': { options: { env: { OPENAI_API_KEY: '' } }, checks: 1 },
    'superseded head': { options: { moveHead: true }, checks: 1 },
    'missing GitHub token': { options: { env: { GITHUB_TOKEN: '' } }, checks: 0 },
    'missing repository context': { options: { env: { GITHUB_REPOSITORY: '' } }, checks: 0 },
    'missing event file': { options: { env: { GITHUB_EVENT_PATH: '' } }, checks: 0 },
    'unsupported event': { options: { eventPr: null }, checks: 0 },
    'missing head SHA': { options: { eventPr: pull({ head: {} }) }, checks: 0 },
  };
  for (const [name, { options, checks }] of Object.entries(cases)) {
    await t.test(name, async () => {
      const result = await runCase(options);
      assertGateClosed(result, checks);
    });
  }
});

test('generic configuration reviews through the configured endpoint with a minimal request', async () => {
  const result = await runCase({
    reviewable: true,
    protectionVerified: true,
    env: {
      REVIEW_MODEL: 'subq-savant-1.5',
      REVIEW_ENDPOINT: 'https://api.subq.ai/v1',
      PEER_REVIEW_API_KEY: 'test-key',
      OPENAI_API_KEY: '',
      TEST_PROVIDER_URL: 'https://api.subq.ai/v1/chat/completions',
    },
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.equal(result.providerCalls.length, 1);
  assert.equal(result.providerCalls[0].model, 'subq-savant-1.5');
  assert.equal('temperature' in result.providerCalls[0], false);
  assert.equal(result.providerHeaders.authorization, 'Bearer test-key');
  assert.equal(result.providerHeaders['x-opencode-session'], undefined);
  assert.equal(result.providerHeaders['x-title'], undefined);
  assert.match(result.checks[0].output.text, /model: subq-savant-1\.5/);
  assert.match(result.checks[0].output.text, /provider: api\.subq\.ai/);
  assert.deepEqual(result.autoMergeCalls, [{ type: 'enable', prId: 'PR_10' }]);
});

test('generic configuration failures fail closed with zero model calls', async (t) => {
  const cases = {
    'missing endpoint': {
      options: {
        env: { REVIEW_MODEL: 'subq-savant-1.5', REVIEW_ENDPOINT: '', PEER_REVIEW_API_KEY: 'k', OPENAI_API_KEY: '' },
      },
      pattern: /PEER_REVIEW_ENDPOINT/,
    },
    'http endpoint': {
      options: {
        env: { REVIEW_MODEL: 'subq-savant-1.5', REVIEW_ENDPOINT: 'http://api.subq.ai/v1', PEER_REVIEW_API_KEY: 'k', OPENAI_API_KEY: '' },
      },
      pattern: /https/,
    },
    'credentials embedded in endpoint': {
      options: {
        env: { REVIEW_MODEL: 'subq-savant-1.5', REVIEW_ENDPOINT: 'https://user:pass@api.subq.ai/v1', PEER_REVIEW_API_KEY: 'k', OPENAI_API_KEY: '' },
      },
      pattern: /credentials/,
    },
    'query string in endpoint': {
      options: {
        env: { REVIEW_MODEL: 'subq-savant-1.5', REVIEW_ENDPOINT: 'https://api.subq.ai/v1?key=x', PEER_REVIEW_API_KEY: 'k', OPENAI_API_KEY: '' },
      },
      pattern: /query string/,
    },
    'missing dedicated key': {
      options: {
        env: { REVIEW_MODEL: 'subq-savant-1.5', REVIEW_ENDPOINT: 'https://api.subq.ai/v1', PEER_REVIEW_API_KEY: '', OPENAI_API_KEY: 'other-key' },
      },
      pattern: /PEER_REVIEW_API_KEY/,
    },
    'mixed legacy prefix and endpoint': {
      options: {
        env: { REVIEW_MODEL: 'opencode-go/subq-savant-1.5', REVIEW_ENDPOINT: 'https://api.subq.ai/v1', OPENCODE_GO_API_KEY: 'k' },
      },
      pattern: /one, not both/,
    },
    'implementer equal across gateway spellings': {
      options: {
        env: {
          REVIEW_MODEL: 'subq-savant-1.5',
          REVIEW_ENDPOINT: 'https://api.subq.ai/v1',
          PEER_REVIEW_API_KEY: 'k',
          IMPLEMENTER_MODEL: 'openrouter/subquadratic/subq-savant-1.5',
          OPENAI_API_KEY: '',
        },
      },
      pattern: /same effective model/,
    },
  };
  for (const [name, { options, pattern }] of Object.entries(cases)) {
    await t.test(name, async () => {
      const result = await runCase(options);
      assertGateClosed(result, 1);
      assert.equal(result.providerCalls.length, 0);
      assert.match(result.checks[0].output.title, /configuration error/);
      assert.match(result.checks[0].output.text, /category: config/);
      assert.match(result.checks[0].output.text, pattern);
      assert.match(result.checks[0].output.text, /Zero model calls made/);
    });
  }
});

test('PR metadata fetch failure takes precedence over stale draft event data', async () => {
  const result = await runCase({ eventPr: pull({ draft: true }), prFetchFails: true });
  assertGateClosed(result, 1);
  assert.match(result.checks[0].output.title, /could not read PR metadata/i);
  assert.match(result.checks[0].output.text, /category: infrastructure/);
});

test('PR metadata fetch failure still disarms squash auto-merge from event data', async () => {
  const result = await runCase({
    eventPr: pull({ auto_merge: { merge_method: 'squash' } }),
    prFetchFails: true,
  });
  assertGateClosed(result, 1);
  assert.match(result.checks[0].output.title, /could not read PR metadata/i);
  assert.match(result.checks[0].output.text, /category: infrastructure/);
  assert.deepEqual(result.autoMergeCalls, [{ type: 'disable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"disarmed"/);
});

test('ready_for_review with stale draft flag publishes a review', async () => {
  const ready = await runCase({ eventPr: pull(), fetchedPr: pull({ draft: true }), action: 'ready_for_review', reviewable: true });
  assert.equal(ready.code, 0, ready.output);
  assert.equal(ready.checks[0].conclusion, 'success');
  assert.equal(ready.reviews.length, 1);
  assert.equal(ready.providerCalls.length, 1);
  assert.equal(ready.reviews[0].commit_id, headSha);
});

test('ready_for_review with genuine draft conversion during review is superseded', async () => {
  const ready = await runCase({
    eventPr: pull(),
    fetchedPr: pull({ draft: false }),
    secondFetchedPr: pull({ draft: true }),
    action: 'ready_for_review',
    reviewable: true,
  });
  assert.equal(ready.code, 1, ready.output);
  assert.equal(ready.checks[0].conclusion, 'failure');
  assert.match(ready.checks[0].output.title, /superseded/i);
  assert.equal(ready.reviews.length, 0);
  assert.equal(ready.providerCalls.length, 1);
});

test('clean verdict arms squash auto-merge when target branch protection is verified', async () => {
  const result = await runCase({ reviewable: true, protectionVerified: true });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.equal(result.reviews.length, 1);
  assert.equal(result.reviews[0].event, 'APPROVE');
  assert.deepEqual(result.autoMergeCalls, [{ type: 'enable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"armed"/);
  assert.match(result.checks[0].output.text, /protected_paths: \[\]/);
  assert.match(result.checks[0].output.summary, /Auto-merge: armed/);
});

test('clean protected-path PR gets COMMENT and never arms auto-merge, with a legible reason in check output and job log', async () => {
  const result = await runCase({
    reviewable: true,
    protectedPath: true,
    protectionVerified: true,
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.equal(result.reviews.length, 1);
  assert.equal(result.reviews[0].event, 'COMMENT');
  assert.deepEqual(result.autoMergeCalls, []);
  assert.match(result.checks[0].output.text, /\.github\/workflows\/ci\.yml/);
  assert.match(result.checks[0].output.text, /"status":"not_armed"/);
  assert.match(result.checks[0].output.text, /"armed":false/);
  assert.match(result.checks[0].output.text, /protected path\(s\) changed/);
  assert.match(result.checks[0].output.text, /owner review and merge required/);
  assert.match(result.checks[0].output.summary, /Auto-merge: not_armed/);
  assert.match(result.checks[0].output.summary, /protected path\(s\) changed/);
  assert.match(result.output, /Auto-merge: not_armed .*protected path\(s\) changed/);
});

test('protected path renamed to an unprotected destination still refuses auto-merge and names the origin', async () => {
  const result = await runCase({
    reviewable: true,
    protectedRename: true,
    protectionVerified: true,
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.equal(result.reviews[0].event, 'COMMENT');
  assert.deepEqual(result.autoMergeCalls, []);
  assert.match(result.checks[0].output.text, /rulesets\/protected\.yml -> docs\/renamed\.md/);
  assert.match(result.checks[0].output.text, /"status":"not_armed"/);
  assert.match(result.output, /Auto-merge: not_armed .*rulesets\/protected\.yml -> docs\/renamed\.md/);
});

test('clean protected-path PR disarms squash auto-merge armed from an earlier clean head', async () => {
  const result = await runCase({
    fetchedPr: pull({ auto_merge: { merge_method: 'squash' } }),
    reviewable: true,
    protectedPath: true,
    protectionVerified: true,
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.equal(result.reviews.length, 1);
  assert.equal(result.reviews[0].event, 'COMMENT');
  assert.deepEqual(result.autoMergeCalls, [{ type: 'disable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"disarmed"/);
  assert.match(result.checks[0].output.text, /"armed":false/);
  assert.match(result.checks[0].output.text, /protected path\(s\) changed/);
  assert.match(result.output, /Auto-merge: disarmed .*protected path\(s\) changed/);
});

test('reused clean review on a protected-path head never arms and disarms armed auto-merge', async () => {
  const result = await runCase({
    action: 'edited',
    reviewable: true,
    protectedPath: true,
    existingReview: true,
    fetchedPr: pull({ auto_merge: { merge_method: 'squash' } }),
    protectionVerified: true,
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.deepEqual(result.autoMergeCalls, [{ type: 'disable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"disarmed"/);
  assert.match(result.checks[0].output.text, /protected path\(s\) changed/);
  assert.match(result.output, /Auto-merge: disarmed .*protected path\(s\) changed/);
});

test('auto-merge is not armed when the required check is pinned to a different app', async () => {
  const result = await runCase({
    reviewable: true,
    protectionVerified: true,
    protectionIntegrationId: 15368,
    env: { PEER_REVIEW_APP_ID: '999999' },
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.deepEqual(result.autoMergeCalls, []);
  assert.match(result.checks[0].output.text, /"status":"not_armed"/);
  assert.match(result.checks[0].output.text, /pinned to app id 15368/);
});

test('auto-merge is armed when the required check is pinned to the reviewer app', async () => {
  const result = await runCase({
    reviewable: true,
    protectionVerified: true,
    protectionIntegrationId: 999999,
    env: { PEER_REVIEW_APP_ID: '999999' },
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.deepEqual(result.autoMergeCalls, [{ type: 'enable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"armed"/);
});

test('classic required check with app_id -1 (any app) counts as verified', async () => {
  const result = await runCase({
    reviewable: true,
    classicChecks: { checks: [{ context: 'peer-review', app_id: -1 }] },
    env: { PEER_REVIEW_APP_ID: '999999' },
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.deepEqual(result.autoMergeCalls, [{ type: 'enable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"armed"/);
});

test('classic required check pinned to a different app_id is not verified', async () => {
  const result = await runCase({
    reviewable: true,
    classicChecks: { checks: [{ context: 'peer-review', app_id: 15368 }] },
    env: { PEER_REVIEW_APP_ID: '999999' },
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.deepEqual(result.autoMergeCalls, []);
  assert.match(result.checks[0].output.text, /"status":"not_armed"/);
  assert.match(result.checks[0].output.text, /pinned to app id 15368/);
});

test('classic required check pinned to the reviewer app is verified', async () => {
  const result = await runCase({
    reviewable: true,
    classicChecks: { checks: [{ context: 'peer-review', app_id: 999999 }] },
    env: { PEER_REVIEW_APP_ID: '999999' },
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.deepEqual(result.autoMergeCalls, [{ type: 'enable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"armed"/);
});

test('blocking verdict does not arm auto-merge even when target branch protection is verified', async () => {
  const result = await runCase({
    reviewable: true,
    protectionVerified: true,
    findings: [
      { severity: 'blocking', file: 'src/a.js', line: 1, title: 'Bug', body: 'Fix the bug.' },
    ],
  });
  assert.equal(result.code, 1, result.output);
  assert.equal(result.checks[0].conclusion, 'failure');
  assert.deepEqual(result.autoMergeCalls, []);
  assert.match(result.checks[0].output.text, /auto_merge: .*"status":"not_armed"/);
  assert.match(result.checks[0].output.text, /auto_merge: .*"armed":false/);
  assert.match(result.checks[0].output.text, /clean verdict/);
});

test('clean then blocking disarms squash auto-merge armed from an earlier clean head', async () => {
  const result = await runCase({
    fetchedPr: pull({ auto_merge: { merge_method: 'squash' } }),
    reviewable: true,
    protectionVerified: true,
    findings: [
      { severity: 'blocking', file: 'src/a.js', line: 1, title: 'Bug', body: 'Fix the bug.' },
    ],
  });
  assert.equal(result.code, 1, result.output);
  assert.equal(result.checks[0].conclusion, 'failure');
  assert.deepEqual(result.autoMergeCalls, [{ type: 'disable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"disarmed"/);
  assert.match(result.checks[0].output.text, /"armed":false/);
});

test('disarm failure is reported clearly and does not hide the blocking verdict', async () => {
  const result = await runCase({
    fetchedPr: pull({ auto_merge: { merge_method: 'squash' } }),
    reviewable: true,
    disableAutoMergeFails: true,
    findings: [
      { severity: 'blocking', file: 'src/a.js', line: 1, title: 'Bug', body: 'Fix the bug.' },
    ],
  });
  assert.equal(result.code, 1, result.output);
  assert.equal(result.checks[0].conclusion, 'failure');
  assert.deepEqual(result.autoMergeCalls, [{ type: 'disable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"disarm_failed"/);
  assert.match(result.checks[0].output.text, /auto-merge remains armed/);
  assert.match(result.checks[0].output.text, /forbidden/);
});

test('infrastructure failure disarms squash auto-merge armed from an earlier clean head', async () => {
  const result = await runCase({
    fetchedPr: pull({ auto_merge: { merge_method: 'squash' } }),
    mergeBaseFails: true,
  });
  assert.equal(result.code, 1, result.output);
  assert.equal(result.checks[0].conclusion, 'failure');
  assert.match(result.checks[0].output.text, /category: infrastructure/);
  assert.deepEqual(result.autoMergeCalls, [{ type: 'disable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"disarmed"/);
});

test('config failure disarms squash auto-merge armed from an earlier clean head', async () => {
  const result = await runCase({
    fetchedPr: pull({ auto_merge: { merge_method: 'squash' } }),
    env: { REVIEW_MODEL: '' },
  });
  assert.equal(result.code, 1, result.output);
  assert.equal(result.checks[0].conclusion, 'failure');
  assert.match(result.checks[0].output.text, /category: config/);
  assert.deepEqual(result.autoMergeCalls, [{ type: 'disable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"disarmed"/);
});

test('incomplete review disarms squash auto-merge armed from an earlier clean head', async () => {
  const result = await runCase({
    fetchedPr: pull({ auto_merge: { merge_method: 'squash' } }),
    reviewable: true,
    protectionVerified: true,
    modelResponse: JSON.stringify({ summary: 'Incomplete output.' }),
  });
  assert.equal(result.code, 1, result.output);
  assert.equal(result.checks[0].conclusion, 'failure');
  assert.match(result.checks[0].output.text, /category: incomplete/);
  assert.deepEqual(result.autoMergeCalls, [{ type: 'disable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"disarmed"/);
});

test('valid review JSON on an unfinished stream cannot satisfy the gate', async () => {
  const result = await runCase({
    fetchedPr: pull({ auto_merge: { merge_method: 'squash' } }),
    reviewable: true,
    protectionVerified: true,
    incompleteStream: true,
  });
  assertGateClosed(result, 1);
  assert.equal(result.providerCalls.length, LIMITS.maxAttempts);
  assert.match(result.checks[0].output.text, /category: infrastructure/);
  assert.match(result.checks[0].output.summary, /finish_reason/);
  assert.deepEqual(result.autoMergeCalls, [{ type: 'disable', prId: 'PR_10' }]);
});

test('reused blocking review disarms squash auto-merge armed from an earlier clean head', async () => {
  const result = await runCase({
    action: 'edited',
    reviewable: true,
    existingReview: true,
    existingReviewVerdict: 'blocking',
    fetchedPr: pull({ auto_merge: { merge_method: 'squash' } }),
  });
  assert.equal(result.code, 1, result.output);
  assert.equal(result.checks[0].conclusion, 'failure');
  assert.deepEqual(result.autoMergeCalls, [{ type: 'disable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"disarmed"/);
});

test('reused clean review reports existing squash auto-merge as already armed without a second mutation', async () => {
  const result = await runCase({
    action: 'edited',
    reviewable: true,
    existingReview: true,
    fetchedPr: pull({ auto_merge: { merge_method: 'squash' } }),
  });
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(result.autoMergeCalls, []);
  assert.match(result.checks[0].output.text, /"status":"already_armed"/);
});

test('reused clean review with unresolved blocking threads disarms squash auto-merge', async () => {
  const result = await runCase({
    action: 'edited',
    reviewable: true,
    existingReview: true,
    existingReviewVerdict: 'clean',
    fetchedPr: pull({ auto_merge: { merge_method: 'squash' } }),
    reviewThreads: [{
      id: 'T1',
      isResolved: false,
      path: 'src/a.js',
      line: 1,
      comments: {
        nodes: [{
          id: 'C1',
          body:
            '<!-- peer-review-action:v1 -->\n' +
            '<!-- peer-review-fingerprint: deadbeefdeadbeef -->\n' +
            '<!-- peer-review-severity: blocking -->\n' +
            '**Blocking: Bug**\n\nFix the bug.',
          author: { __typename: 'Bot', login: 'github-actions[bot]' },
        }],
      },
    }],
  });
  assert.equal(result.code, 1, result.output);
  assert.equal(result.checks[0].conclusion, 'failure');
  assert.deepEqual(result.autoMergeCalls, [{ type: 'disable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"disarmed"/);
});

test('non-squash armed auto-merge is left unchanged and reported as not armed', async () => {
  const result = await runCase({
    fetchedPr: pull({ auto_merge: { merge_method: 'merge' } }),
    reviewable: true,
    protectionVerified: true,
    findings: [
      { severity: 'blocking', file: 'src/a.js', line: 1, title: 'Bug', body: 'Fix the bug.' },
    ],
  });
  assert.equal(result.code, 1, result.output);
  assert.deepEqual(result.autoMergeCalls, []);
  assert.match(result.checks[0].output.text, /"status":"not_armed"/);
  assert.match(result.checks[0].output.text, /not replacing an existing merge method/);
  assert.match(result.checks[0].output.text, /MERGE/);
});

test('runner sends the GitHub App installation token on every API request', async () => {
  const result = await runCase({
    env: { GITHUB_TOKEN: 'ghs_test_app_installation_token' },
    reviewable: true,
    protectionVerified: true,
    viewerLogin: 'r0w4n-peer-review[bot]',
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.ok(result.authHeaders.length > 0);
  for (const header of result.authHeaders) {
    assert.equal(header, 'Bearer ghs_test_app_installation_token');
  }
});

test('reviewer recognises its own GitHub App bot threads under the new identity', async () => {
  const result = await runCase({
    action: 'edited',
    reviewable: true,
    existingReview: true,
    viewerLogin: 'r0w4n-peer-review[bot]',
    existingReviewUser: { login: 'r0w4n-peer-review[bot]', type: 'Bot' },
    fetchedPr: pull({ auto_merge: { merge_method: 'squash' } }),
    reviewThreads: [{
      id: 'T1',
      isResolved: false,
      path: 'src/a.js',
      line: 1,
      comments: {
        nodes: [{
          id: 'C1',
          body:
            '<!-- peer-review-action:v1 -->\n' +
            '<!-- peer-review-fingerprint: deadbeefdeadbeef -->\n' +
            '<!-- peer-review-severity: blocking -->\n' +
            '**Blocking: Bug**\n\nFix the bug.',
          author: { __typename: 'Bot', login: 'r0w4n-peer-review' },
        }],
      },
    }],
  });
  assert.equal(result.code, 1, result.output);
  assert.equal(result.checks[0].conclusion, 'failure');
  assert.deepEqual(result.autoMergeCalls, [{ type: 'disable', prId: 'PR_10' }]);
  assert.match(result.checks[0].output.text, /"status":"disarmed"/);
  assert.match(result.checks[0].output.text, /deadbeefdeadbeef/);
});

test('human-authored thread with the reviewer marker is never treated as reviewer-owned', async () => {
  const result = await runCase({
    action: 'edited',
    reviewable: true,
    existingReview: true,
    protectionVerified: true,
    viewerLogin: 'r0w4n-peer-review[bot]',
    existingReviewUser: { login: 'r0w4n-peer-review[bot]', type: 'Bot' },
    reviewThreads: [{
      id: 'T1',
      isResolved: false,
      path: 'src/a.js',
      line: 1,
      comments: {
        nodes: [{
          id: 'C1',
          body:
            '<!-- peer-review-action:v1 -->\n' +
            '<!-- peer-review-fingerprint: deadbeefdeadbeef -->\n' +
            '<!-- peer-review-severity: blocking -->\n' +
            '**Blocking: Bug**\n\nHuman follow-up.',
          author: { __typename: 'User', login: 'alice' },
        }],
      },
    }],
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.deepEqual(result.autoMergeCalls, [{ type: 'enable', prId: 'PR_10' }]);
  assert.deepEqual(result.resolveCalls, []);
});

test('reviewer resolves verified-fixed GitHub App bot threads under the new identity', async () => {
  const result = await runCase({
    reviewable: true,
    viewerLogin: 'r0w4n-peer-review[bot]',
    modelResponse: JSON.stringify({
      summary: 'Fixed the bug.',
      findings: [],
      coverage: [{ file: 'src/a.js', status: 'reviewed' }],
      outstanding: [{ fingerprint: 'deadbeefdeadbeef', status: 'fixed' }],
    }),
    reviewThreads: [{
      id: 'T1',
      isResolved: false,
      path: 'src/a.js',
      line: 1,
      comments: {
        nodes: [{
          id: 'C1',
          body:
            '<!-- peer-review-action:v1 -->\n' +
            '<!-- peer-review-fingerprint: deadbeefdeadbeef -->\n' +
            '<!-- peer-review-severity: blocking -->\n' +
            '**Blocking: Bug**\n\nFix the bug.',
          author: { __typename: 'Bot', login: 'r0w4n-peer-review' },
        }],
      },
    }],
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.deepEqual(result.resolveCalls, ['T1']);
  assert.match(result.checks[0].output.text, /resolved_threads: \["deadbeefdeadbeef"\]/);
});

test('app bot never attempts to approve its own authored PR', async () => {
  const result = await runCase({
    reviewable: true,
    viewerLogin: 'r0w4n-peer-review',
    fetchedPr: pull({ user: { login: 'r0w4n-peer-review[bot]' } }),
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.reviews.length, 1);
  assert.equal(result.reviews[0].event, 'COMMENT');
});
