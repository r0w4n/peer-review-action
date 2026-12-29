import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalModelId, parseModelRef, validateConfig } from '../reviewer/lib/config.mjs';

test('missing review_model names the variable and makes zero calls', () => {
  const result = validateConfig({ reviewModel: '', env: {} });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'missing-model');
  assert.match(result.message, /PEER_REVIEW_MODEL/);
});

test('invalid model format and unsupported provider fail legibly', () => {
  const badFormat = validateConfig({ reviewModel: 'no-slash', env: {} });
  assert.equal(badFormat.code, 'invalid-model');
  assert.match(badFormat.message, /Expected "<provider>\/<model-id>"/);
  const badProvider = validateConfig({ reviewModel: 'mystery/model-x', env: {} });
  assert.equal(badProvider.code, 'invalid-provider');
  assert.match(badProvider.message, /opencode-go/);
});

test('missing provider secret names the secret and never falls back', () => {
  const result = validateConfig({
    reviewModel: 'opencode-go/subq-savant-1.5',
    env: { OPENAI_API_KEY: 'x' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'missing-secret');
  assert.match(result.message, /OPENCODE_GO_API_KEY/);
  assert.match(result.message, /Zero model calls made/);
});

test('parseModelRef splits provider and verbatim model id', () => {
  const parsed = parseModelRef('opencode-go/subq-savant-1.5');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.provider, 'opencode-go');
  assert.equal(parsed.modelId, 'subq-savant-1.5');
  const openrouter = parseModelRef('openrouter/anthropic/claude-sonnet-4');
  assert.equal(openrouter.modelId, 'anthropic/claude-sonnet-4');
});

test('canonical mapping detects implementer equality across providers', () => {
  assert.equal(canonicalModelId('openrouter/openai/gpt-4o'), canonicalModelId('openai/gpt-4o'));
  assert.equal(canonicalModelId('opencode-go/subq-savant-1.5'), canonicalModelId('openrouter/subquadratic/subq-savant-1.5'));
  const equal = validateConfig({
    reviewModel: 'openrouter/openai/gpt-4o',
    implementerModel: 'openai/gpt-4o',
    env: { OPENROUTER_API_KEY: 'k' },
  });
  assert.equal(equal.ok, false);
  assert.equal(equal.code, 'implementer-equal');
});

test('undeclared implementer is recorded as unverified, not a failure', () => {
  const result = validateConfig({
    reviewModel: 'openai/gpt-4o',
    implementerModel: '',
    env: { OPENAI_API_KEY: 'k' },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.implementer, { declared: null, status: 'unverified' });
});
