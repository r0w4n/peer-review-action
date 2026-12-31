import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'reviewer', 'verify-app-credentials.mjs');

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
  const verifyIndex = workflow.indexOf('verify-app-credentials.mjs');
  const mintIndex = workflow.indexOf('actions/create-github-app-token@');
  const reviewIndex = workflow.indexOf('reviewer-tool/reviewer/review.mjs');
  assert.ok(verifyIndex > 0 && mintIndex > verifyIndex && reviewIndex > mintIndex);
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
});
