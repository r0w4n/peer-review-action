import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'reviewer', 'verify-app-credentials.mjs');
const forkGate = path.join(root, 'reviewer', 'fork-gate.mjs');

function runPreflight(env) {
  return spawnSync(process.execPath, [script], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      ...env,
    },
    encoding: 'utf8',
  });
}

function runForkGate(event) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-review-fork-gate-'));
  try {
    const eventPath = path.join(temp, 'event.json');
    fs.writeFileSync(eventPath, JSON.stringify(event));
    return spawnSync(process.execPath, [forkGate], {
      cwd: root,
      env: { PATH: process.env.PATH, GITHUB_EVENT_PATH: eventPath },
      encoding: 'utf8',
    });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function pullEvent(headRepo, baseRepo = 'owner/repo') {
  return {
    action: 'opened',
    pull_request: {
      number: 10,
      head: { sha: 'a'.repeat(40), repo: headRepo === null ? null : { full_name: headRepo } },
      base: { sha: 'b'.repeat(40), ref: 'main', repo: { full_name: baseRepo } },
    },
  };
}

function generatedPrivateKey() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return privateKey;
}

test('missing or invalid GitHub App credentials fail closed with a legible reason', async (t) => {
  const validKey = generatedPrivateKey();
  const ecKey = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey;
  const cases = [
    {
      name: 'missing app id',
      env: { PEER_REVIEW_APP_PRIVATE_KEY: validKey },
      pattern: /PEER_REVIEW_APP_ID/,
    },
    {
      name: 'non-numeric app id',
      env: { PEER_REVIEW_APP_ID: 'not-an-id', PEER_REVIEW_APP_PRIVATE_KEY: validKey },
      pattern: /Invalid secret PEER_REVIEW_APP_ID/,
    },
    {
      name: 'missing private key',
      env: { PEER_REVIEW_APP_ID: '12345' },
      pattern: /PEER_REVIEW_APP_PRIVATE_KEY/,
    },
    {
      name: 'malformed private key',
      env: { PEER_REVIEW_APP_ID: '12345', PEER_REVIEW_APP_PRIVATE_KEY: 'not a pem key' },
      pattern: /Invalid secret PEER_REVIEW_APP_PRIVATE_KEY/,
    },
    {
      name: 'non-RSA private key',
      env: { PEER_REVIEW_APP_ID: '12345', PEER_REVIEW_APP_PRIVATE_KEY: ecKey },
      pattern: /expected an RSA private key/,
    },
  ];
  for (const { name, env, pattern } of cases) {
    await t.test(name, () => {
      const result = runPreflight(env);
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.match(output, pattern);
      assert.match(output, /Zero model calls made/);
      if (env.PEER_REVIEW_APP_PRIVATE_KEY === validKey) {
        assert.doesNotMatch(output, /BEGIN PRIVATE KEY/);
      }
    });
  }
});

test('valid GitHub App credentials pass the preflight without printing the private key', () => {
  const validKey = generatedPrivateKey();
  const result = runPreflight({
    PEER_REVIEW_APP_ID: '12345',
    PEER_REVIEW_APP_PRIVATE_KEY: validKey,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /credentials present and readable/i);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /BEGIN PRIVATE KEY/);
});

test('fork PRs fail closed with the manual-review message before token minting', () => {
  const fork = runForkGate(pullEvent('other/repo'));
  assert.notEqual(fork.status, 0, fork.stdout + fork.stderr);
  assert.match(fork.stderr, /manual review required/i);
  assert.match(fork.stderr, /auto-merge is never armed/i);

  const sameRepo = runForkGate(pullEvent('owner/repo'));
  assert.equal(sameRepo.status, 0, sameRepo.stdout + sameRepo.stderr);

  const deletedHeadRepo = runForkGate(pullEvent(null));
  assert.notEqual(deletedHeadRepo.status, 0, deletedHeadRepo.stdout + deletedHeadRepo.stderr);
  assert.match(deletedHeadRepo.stderr, /manual review required/i);
});

test('reusable workflow requires app secrets, verifies them, mints an app token and never falls back to github.token', () => {
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'peer-review.yml'), 'utf8');
  assert.match(workflow, /PEER_REVIEW_APP_ID:\s*\n\s*description:[^\n]+\n\s*required: true/);
  assert.match(workflow, /PEER_REVIEW_APP_PRIVATE_KEY:\s*\n\s*description:[^\n]+\n\s*required: true/);
  assert.doesNotMatch(workflow, /secrets:\s*inherit/);
  assert.doesNotMatch(workflow, /GITHUB_TOKEN:\s*\$\{\{\s*(github\.token|secrets\.GITHUB_TOKEN)/);
  assert.match(workflow, /uses:\s*actions\/create-github-app-token@v\d+/);
  assert.match(workflow, /app-id:\s*\$\{\{\s*secrets\.PEER_REVIEW_APP_ID\s*\}\}/);
  assert.match(workflow, /private-key:\s*\$\{\{\s*secrets\.PEER_REVIEW_APP_PRIVATE_KEY\s*\}\}/);
  assert.match(workflow, /GITHUB_TOKEN:\s*\$\{\{\s*steps\.app-token\.outputs\.token\s*\}\}/);
  assert.match(workflow, /permissions:\n  contents: read\n/);
  assert.doesNotMatch(workflow, /contents: write/);
  assert.match(
    workflow,
    /- name: Fail closed on fork pull requests\n\s+run: node reviewer-tool\/reviewer\/fork-gate\.mjs\n\s+- name: Verify GitHub App credentials\n\s+env:\n\s+PEER_REVIEW_APP_ID: \$\{\{ secrets\.PEER_REVIEW_APP_ID \}\}\n\s+PEER_REVIEW_APP_PRIVATE_KEY: \$\{\{ secrets\.PEER_REVIEW_APP_PRIVATE_KEY \}\}\n\s+run: node reviewer-tool\/reviewer\/verify-app-credentials\.mjs/,
  );
  const forkGateIndex = workflow.indexOf('fork-gate.mjs');
  const verifyIndex = workflow.indexOf('verify-app-credentials.mjs');
  const mintIndex = workflow.indexOf('actions/create-github-app-token@');
  const reviewIndex = workflow.indexOf('reviewer-tool/reviewer/review.mjs');
  assert.ok(forkGateIndex > 0 && verifyIndex > forkGateIndex && mintIndex > verifyIndex && reviewIndex > mintIndex);
  const reviewStep = workflow.slice(workflow.indexOf('- name: Run peer review'));
  assert.match(reviewStep, /GITHUB_TOKEN: \$\{\{ steps\.app-token\.outputs\.token \}\}/);
  assert.doesNotMatch(reviewStep, /PEER_REVIEW_APP_PRIVATE_KEY/);
  assert.doesNotMatch(reviewStep, /github\.token/);
});

test('reusable workflow plumbs the generic endpoint, model and dedicated key, with legacy secrets still optional', () => {
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'peer-review.yml'), 'utf8');
  assert.match(workflow, /review_endpoint:\s*\n\s*description:[^\n]+\n\s*required: false\s*\n\s*type: string/);
  assert.match(workflow, /review_model:\s*\n\s*description:[^\n]+legacy[^\n]+\n\s*required: false\s*\n\s*type: string/);
  assert.match(workflow, /PEER_REVIEW_API_KEY:\s*\n\s*description:[^\n]+\n\s*required: false/);
  // The generic key is the only secret the reviewer reads on the generic path.
  assert.match(workflow, /REVIEW_ENDPOINT:\s*\$\{\{\s*inputs\.review_endpoint\s*\}\}/);
  assert.match(workflow, /REVIEW_MODEL:\s*\$\{\{\s*inputs\.review_model\s*\}\}/);
  assert.match(workflow, /PEER_REVIEW_API_KEY:\s*\$\{\{\s*secrets\.PEER_REVIEW_API_KEY\s*\}\}/);
  // Legacy secrets remain declared optional so existing consumers keep operating.
  for (const legacy of ['OPENCODE_GO_API_KEY', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY']) {
    const declaration = workflow.slice(workflow.indexOf(`      ${legacy}:`));
    assert.match(declaration, new RegExp(`${legacy}:\\s*\\n\\s*required: false`));
    assert.match(workflow, new RegExp(`${legacy}:\\s*\\$\\{\\{\\s*secrets\\.${legacy}\\s*\\}\\}`));
  }
  assert.doesNotMatch(workflow, /secrets:\s*inherit/);
});

test('README consumer contract documents app setup, secrets and caller YAML', () => {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.match(readme, /r0w4n-peer-review/);
  assert.match(readme, /PEER_REVIEW_APP_ID/);
  assert.match(readme, /PEER_REVIEW_APP_PRIVATE_KEY/);
  assert.match(readme, /actions\/create-github-app-token/);
  assert.match(readme, /PEER_REVIEW_APP_ID:\s*\$\{\{\s*secrets\.PEER_REVIEW_APP_ID\s*\}\}/);
  assert.match(readme, /PEER_REVIEW_APP_PRIVATE_KEY:\s*\$\{\{\s*secrets\.PEER_REVIEW_APP_PRIVATE_KEY\s*\}\}/);
  assert.match(readme, /no fallback to\s+`?GITHUB_TOKEN`?/i);
  assert.match(readme, /review_endpoint:\s*\$\{\{\s*vars\.PEER_REVIEW_ENDPOINT\s*\}\}/);
  assert.match(readme, /PEER_REVIEW_API_KEY:\s*\$\{\{\s*secrets\.PEER_REVIEW_API_KEY\s*\}\}/);
});
