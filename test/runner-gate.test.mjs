import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

async function runCase({ eventPr = pull(), fetchedPr = eventPr, action = 'opened', changes, env = {}, moveHead = false }) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-review-gate-'));
  const eventPath = path.join(temp, 'event.json');
  fs.writeFileSync(eventPath, JSON.stringify({ action, changes, pull_request: eventPr }));
  const checks = [];
  const reviews = [];
  let pullReads = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    let response;
    const url = req.url;
    if (url === '/repos/owner/repo/pulls/10') {
      pullReads += 1;
      response = moveHead && pullReads > 1 ? pull({ head: { ...fetchedPr.head, sha: 'c'.repeat(40) } }) : fetchedPr;
    } else if (url === '/repos/owner/repo/check-runs' && req.method === 'POST') {
      checks.push({ ...body, id: checks.length + 1 });
      response = { id: checks.length };
    } else if (/\/repos\/owner\/repo\/check-runs\/\d+$/.test(url)) {
      Object.assign(checks[Number(url.split('/').at(-1)) - 1], body);
      response = {};
    } else if (url.startsWith('/repos/owner/repo/compare/')) {
      response = { merge_base_commit: { sha: baseSha } };
    } else if (url.startsWith('/repos/owner/repo/pulls/10/files')) {
      response = [];
    } else if (url.startsWith('/repos/owner/repo/pulls/10/reviews')) {
      if (req.method === 'POST') {
        response = { ...body, html_url: 'https://example.test/review/1' };
        reviews.push(response);
      } else response = [];
    } else if (url === '/graphql') {
      if (body.query.includes('viewer { login }')) response = { data: { viewer: { login: 'github-actions' } } };
      else if (body.query.includes('reviewThreads(')) {
        response = { data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } };
      } else response = { data: {} };
    } else if (url.startsWith('/repos/owner/repo/rules/') || url.includes('/protection/required_status_checks')) {
      response = [];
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
    return { code, checks, reviews, pullReads, output };
  } finally {
    server.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function assertGateClosed(result) {
  assert.equal(result.code, 1, result.output);
  for (const check of result.checks) {
    assert.equal(check.conclusion, 'failure', result.output);
  }
  assert.equal(result.reviews.length, 0);
}

test('draft fails both dedicated check and workflow job; ready_for_review of same head publishes a review', async () => {
  const draft = await runCase({ eventPr: pull({ draft: true }) });
  assertGateClosed(draft);
  assert.equal(draft.checks.length, 1);
  assert.match(draft.checks[0].output.title, /draft/i);

  const ready = await runCase({ eventPr: pull({ draft: true }), fetchedPr: pull(), action: 'ready_for_review' });
  assert.equal(ready.code, 0, ready.output);
  assert.equal(ready.checks[0].conclusion, 'success');
  assert.equal(ready.reviews.length, 1);
  assert.equal(ready.reviews[0].commit_id, headSha);
});

test('metadata-only edit reviews an unreviewed head rather than succeeding without a review', async () => {
  const result = await runCase({ action: 'edited' });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.checks[0].conclusion, 'success');
  assert.equal(result.reviews.length, 1);
});

test('unreviewed early exits cannot satisfy the gate', async (t) => {
  const cases = {
    closed: { eventPr: pull({ state: 'closed' }) },
    fork: { eventPr: pull({ head: { sha: headSha, repo: { full_name: 'other/repo' } } }) },
    'missing model': { env: { REVIEW_MODEL: '' } },
    'missing provider key': { env: { OPENAI_API_KEY: '' } },
    'superseded head': { moveHead: true },
    'missing GitHub token': { env: { GITHUB_TOKEN: '' } },
    'missing repository context': { env: { GITHUB_REPOSITORY: '' } },
    'missing event file': { env: { GITHUB_EVENT_PATH: '' } },
    'unsupported event': { eventPr: null },
    'missing head SHA': { eventPr: pull({ head: {} }) },
  };
  for (const [name, options] of Object.entries(cases)) {
    await t.test(name, async () => {
      const result = await runCase(options);
      assertGateClosed(result);
      if (!['missing GitHub token', 'missing repository context', 'missing event file', 'unsupported event', 'missing head SHA'].includes(name)) {
        assert.equal(result.checks.length, 1, result.output);
      }
    });
  }
});
