import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LEGACY_PROVIDER_PREFIXES,
  canonicalModelId,
  detectLegacyProvider,
  validateConfig,
  validateEndpoint,
} from '../reviewer/lib/config.mjs';

test('missing review_model names the variable and makes zero calls', () => {
  const result = validateConfig({ reviewModel: '', reviewEndpoint: 'https://api.test/v1', env: { PEER_REVIEW_API_KEY: 'k' } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'missing-model');
  assert.match(result.message, /PEER_REVIEW_MODEL/);
  assert.match(result.message, /Zero model calls made/);
});

test('generic configuration resolves endpoint, verbatim model id and dedicated key', () => {
  const result = validateConfig({
    reviewModel: 'subq-savant-1.5',
    reviewEndpoint: 'https://api.subq.ai/v1',
    env: { PEER_REVIEW_API_KEY: 'k' },
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'generic');
  assert.equal(result.endpoint, 'https://api.subq.ai/v1');
  assert.equal(result.modelId, 'subq-savant-1.5');
  assert.equal(result.apiKey, 'k');
  assert.equal(result.providerName, 'api.subq.ai');
  assert.equal(result.legacy, null);
});

test('generic model ids pass through verbatim, including vendor-prefixed ids', () => {
  const slashed = validateConfig({
    reviewModel: 'subquadratic/subq-savant-1.5',
    reviewEndpoint: 'https://gateway.test/v1',
    env: { PEER_REVIEW_API_KEY: 'k' },
  });
  assert.equal(slashed.ok, true);
  assert.equal(slashed.modelId, 'subquadratic/subq-savant-1.5');
});

test('missing endpoint names the variable, mentions legacy providers and makes zero calls', () => {
  const result = validateConfig({ reviewModel: 'test-model', reviewEndpoint: '', env: { PEER_REVIEW_API_KEY: 'k' } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'missing-endpoint');
  assert.match(result.message, /PEER_REVIEW_ENDPOINT/);
  assert.match(result.message, /https:\/\/api\.subq\.ai\/v1/);
  assert.match(result.message, /Zero model calls made/);
});

test('invalid endpoints fail legibly with zero model calls', () => {
  const cases = [
    ['http://api.test/v1', /https/, 'protocol'],
    ['https://user:pass@api.test/v1', /credentials/, 'credentials'],
    ['https://api.test/v1?key=secret', /query string/, 'query'],
    ['https://api.test/v1#section', /fragment/, 'fragment'],
    ['https://api test/v1', /not a valid URL/, 'parse'],
  ];
  for (const [endpoint, pattern, reason] of cases) {
    const result = validateConfig({ reviewModel: 'test-model', reviewEndpoint: endpoint, env: { PEER_REVIEW_API_KEY: 'k' } });
    assert.equal(result.ok, false, endpoint);
    assert.equal(result.code, 'invalid-endpoint', endpoint);
    assert.match(result.message, pattern, endpoint);
    assert.match(result.message, /Zero model calls made/, endpoint);
    assert.equal(validateEndpoint(endpoint).reason, reason);
  }
});

test('endpoint validation normalises trailing slashes and nothing else', () => {
  assert.equal(validateEndpoint('https://api.subq.ai/v1/').endpoint, 'https://api.subq.ai/v1');
  assert.equal(validateEndpoint('https://api.subq.ai/v1').endpoint, 'https://api.subq.ai/v1');
  assert.equal(validateEndpoint('  https://api.subq.ai/v1  ').endpoint, 'https://api.subq.ai/v1');
});

test('missing generic key names the dedicated secret and never falls back to another key', () => {
  const result = validateConfig({
    reviewModel: 'test-model',
    reviewEndpoint: 'https://api.subq.ai/v1',
    env: { OPENCODE_GO_API_KEY: 'other-integration-key', OPENROUTER_API_KEY: 'x', OPENAI_API_KEY: 'x' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'missing-secret');
  assert.match(result.message, /PEER_REVIEW_API_KEY/);
  assert.match(result.message, /never reuse/);
  assert.match(result.message, /OPENCODE_GO_API_KEY/);
  assert.match(result.message, /Zero model calls made/);
});

test('mixed legacy prefix and generic endpoint fails legibly instead of guessing', () => {
  const result = validateConfig({
    reviewModel: 'opencode-go/subq-savant-1.5',
    reviewEndpoint: 'https://api.subq.ai/v1',
    env: { PEER_REVIEW_API_KEY: 'k', OPENCODE_GO_API_KEY: 'k' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'mixed-config');
  assert.match(result.message, /one, not both/);
  assert.match(result.message, /Zero model calls made/);
});

test('legacy provider prefixes keep operating with their own endpoint and secret', () => {
  const LEGACY_SECRETS = {
    'opencode-go': 'OPENCODE_GO_API_KEY',
    openrouter: 'OPENROUTER_API_KEY',
    openai: 'OPENAI_API_KEY',
  };
  for (const prefix of LEGACY_PROVIDER_PREFIXES) {
    const env = {
      OPENCODE_GO_API_KEY: 'opencode-go-key',
      OPENROUTER_API_KEY: 'openrouter-key',
      OPENAI_API_KEY: 'openai-key',
    };
    const result = validateConfig({
      reviewModel: `${prefix}/${prefix}-model`,
      reviewEndpoint: '',
      env,
    });
    assert.equal(result.ok, true, prefix);
    assert.equal(result.mode, 'legacy', prefix);
    assert.equal(result.providerName, prefix, prefix);
    assert.equal(result.modelId, `${prefix}-model`, prefix);
    assert.equal(result.secretEnv, LEGACY_SECRETS[prefix], prefix);
    assert.equal(result.legacy.secretEnv, LEGACY_SECRETS[prefix], prefix);
    assert.equal(result.apiKey, `${prefix}-key`, prefix);
    assert.ok(result.endpoint.startsWith('https://'), prefix);
  }
});

test('legacy provider with an empty model id fails legibly', () => {
  const result = validateConfig({
    reviewModel: 'openai/',
    reviewEndpoint: '',
    env: { OPENAI_API_KEY: 'k' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'invalid-model');
  assert.match(result.message, /Expected "<provider>\/<model-id>"/);
});

test('missing legacy secret names the secret and never falls back', () => {
  const result = validateConfig({
    reviewModel: 'opencode-go/subq-savant-1.5',
    reviewEndpoint: '',
    env: { OPENAI_API_KEY: 'x', PEER_REVIEW_API_KEY: 'generic-key' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'missing-secret');
  assert.match(result.message, /OPENCODE_GO_API_KEY/);
  assert.match(result.message, /Zero model calls made/);
});

test('detectLegacyProvider recognises only known prefixes', () => {
  assert.equal(detectLegacyProvider('opencode-go/subq-savant-1.5'), 'opencode-go');
  assert.equal(detectLegacyProvider('openrouter/subquadratic/subq-savant-1.5'), 'openrouter');
  assert.equal(detectLegacyProvider('openai/gpt-4o'), 'openai');
  assert.equal(detectLegacyProvider('subq-savant-1.5'), null);
  assert.equal(detectLegacyProvider('mystery/model-x'), null);
  assert.equal(detectLegacyProvider('openai/'), 'openai');
});

test('identity mapping collapses gateway-specific spellings of one model', () => {
  const canonical = canonicalModelId('subq-savant-1.5');
  assert.equal(canonical, 'subq-savant-1.5');
  for (const spelling of [
    'subquadratic/subq-savant-1.5',
    'opencode-go/subq-savant-1.5',
    'openrouter/subquadratic/subq-savant-1.5',
  ]) {
    assert.equal(canonicalModelId(spelling), canonical, spelling);
  }
  assert.equal(canonicalModelId('openrouter/openai/gpt-4o'), canonicalModelId('openai/gpt-4o'));
  assert.equal(canonicalModelId('anthropic/claude-sonnet-4'), canonicalModelId('openrouter/anthropic/claude-sonnet-4'));
  assert.notEqual(canonicalModelId('subq-savant-1.5'), canonicalModelId('subq-savant-1.1'));
});

test('implementer equality is detected across gateway-specific model strings', () => {
  for (const implementer of [
    'subq-savant-1.5',
    'subquadratic/subq-savant-1.5',
    'opencode-go/subq-savant-1.5',
    'openrouter/subquadratic/subq-savant-1.5',
  ]) {
    const equal = validateConfig({
      reviewModel: 'subq-savant-1.5',
      reviewEndpoint: 'https://api.subq.ai/v1',
      implementerModel: implementer,
      env: { PEER_REVIEW_API_KEY: 'k' },
    });
    assert.equal(equal.ok, false, implementer);
    assert.equal(equal.code, 'implementer-equal', implementer);
    assert.match(equal.message, /must differ/, implementer);
  }

  const different = validateConfig({
    reviewModel: 'subq-savant-1.5',
    reviewEndpoint: 'https://api.subq.ai/v1',
    implementerModel: 'opencode-go/other-model',
    env: { PEER_REVIEW_API_KEY: 'k' },
  });
  assert.equal(different.ok, true);
  assert.deepEqual(different.implementer, { declared: 'opencode-go/other-model', status: 'different' });
});

test('undeclared implementer is recorded as unverified, not a failure', () => {
  const result = validateConfig({
    reviewModel: 'subq-savant-1.5',
    reviewEndpoint: 'https://api.subq.ai/v1',
    implementerModel: '',
    env: { PEER_REVIEW_API_KEY: 'k' },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.implementer, { declared: null, status: 'unverified' });
});
