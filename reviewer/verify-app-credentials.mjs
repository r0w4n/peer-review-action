#!/usr/bin/env node
// Fail-closed preflight for GitHub App credentials. Runs before the installation
// token is minted and before the reviewer can make any model request.
import crypto from 'node:crypto';

function fail(message) {
  console.error(`[peer-review] GitHub App credential error: ${message} Zero model calls made.`);
  process.exit(1);
}

const appId = String(process.env.PEER_REVIEW_APP_ID ?? '').trim();
const privateKey = String(process.env.PEER_REVIEW_APP_PRIVATE_KEY ?? '');

if (!appId) {
  fail(
    'Missing or empty secret PEER_REVIEW_APP_ID. Pass secrets: PEER_REVIEW_APP_ID from the caller workflow. ' +
      'There is no default app and no fallback to GITHUB_TOKEN.',
  );
}
if (!/^\d+$/.test(appId)) {
  fail(
    'Invalid secret PEER_REVIEW_APP_ID: expected only digits (the numeric GitHub App ID). ' +
      'There is no fallback to GITHUB_TOKEN.',
  );
}
if (!privateKey.trim()) {
  fail(
    'Missing or empty secret PEER_REVIEW_APP_PRIVATE_KEY. Pass secrets: PEER_REVIEW_APP_PRIVATE_KEY from the caller workflow. ' +
      'There is no default app and no fallback to GITHUB_TOKEN.',
  );
}
let key;
try {
  key = crypto.createPrivateKey(privateKey);
} catch (error) {
  fail(
    `Invalid secret PEER_REVIEW_APP_PRIVATE_KEY: ${error.message}. ` +
      'Use the GitHub App private key PEM exactly as downloaded. There is no fallback to GITHUB_TOKEN.',
  );
}
if (key.asymmetricKeyType !== 'rsa') {
  fail(
    `Invalid secret PEER_REVIEW_APP_PRIVATE_KEY: expected an RSA private key, got ${key.asymmetricKeyType ?? 'unknown'}. ` +
      'Use the GitHub App RSA private key PEM exactly as downloaded. There is no fallback to GITHUB_TOKEN.',
  );
}

console.log('[peer-review] GitHub App credentials present and readable; minting installation token.');
