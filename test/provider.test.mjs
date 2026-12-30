import test from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS, callProvider, deriveSessionId, estimateCostUsd } from '../reviewer/lib/provider.mjs';

function response(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: async () => text,
  };
}

const successBody = {
  choices: [{ message: { content: '{"summary":"ok"}' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
};

const baseArgs = () => ({
  provider: 'openai',
  model: 'openai/gpt-4o',
  modelId: 'gpt-4o',
  apiKey: 'test-key',
  messages: [{ role: 'user', content: 'hi' }],
  deadline: Date.now() + 60000,
  sleepImpl: async () => {},
});

test('retries a 429 and then succeeds within the attempt cap', async () => {
  const calls = [];
  const fetchImpl = async () => {
    calls.push(1);
    if (calls.length === 1) return response(429, 'rate limited', { 'retry-after': '1' });
    return response(200, successBody);
  };
  const result = await callProvider({ ...baseArgs(), fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.retries, 1);
  assert.deepEqual(result.usage, { input_tokens: 100, output_tokens: 20, total_tokens: 120 });
  assert.equal(result.estimatedCostUsd, 0.00045);
});

test('stops after max attempts on repeated 5xx and reports infrastructure failure', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return response(503, 'down');
  };
  const result = await callProvider({ ...baseArgs(), fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.infrastructure, true);
  assert.equal(result.attempts, LIMITS.maxAttempts);
  assert.equal(result.retries, LIMITS.maxAttempts - 1);
  assert.equal(calls, LIMITS.maxAttempts);
});

test('response body read failure is retried as a network error', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => {
          throw new Error('socket hang up');
        },
      };
    }
    return response(200, successBody);
  };
  const result = await callProvider({ ...baseArgs(), fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.retries, 1);
  assert.equal(calls, 2);
});

test('does not retry non-transient 400 errors', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return response(400, 'bad request');
  };
  const result = await callProvider({ ...baseArgs(), fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.infrastructure, true);
  assert.equal(calls, 1);
  assert.equal(result.attempts, 1);
  assert.equal(result.retries, 0);
});

test('empty and truncated responses fail closed without retry', async () => {
  let calls = 0;
  const truncated = await callProvider({
    ...baseArgs(),
    fetchImpl: async () => {
      calls += 1;
      return response(200, {
        choices: [{ message: { content: '{"summary":"x"' }, finish_reason: 'length' }],
      });
    },
  });
  assert.equal(truncated.ok, false);
  assert.equal(truncated.kind, 'truncated');
  assert.equal(truncated.infrastructure, false);
  assert.equal(calls, 1);

  const empty = await callProvider({
    ...baseArgs(),
    fetchImpl: async () => response(200, { choices: [{ message: { content: '   ' }, finish_reason: 'stop' }] }),
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.kind, 'empty');
});

test('fails when the wall-clock deadline is already past', async () => {
  const result = await callProvider({ ...baseArgs(), deadline: Date.now() - 1, fetchImpl: async () => response(200, successBody) });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'deadline');
  assert.equal(result.infrastructure, true);
});

test('opencode-go sends the mandatory session header', async () => {
  let seenHeaders = null;
  const fetchImpl = async (_url, init) => {
    seenHeaders = init.headers;
    return response(200, successBody);
  };
  await callProvider({
    ...baseArgs(),
    provider: 'opencode-go',
    model: 'opencode-go/subq-savant-1.5',
    modelId: 'subq-savant-1.5',
    session: deriveSessionId('seed'),
    fetchImpl,
  });
  assert.match(seenHeaders['x-opencode-session'], /^[0-9a-f-]{36}$/);
  assert.equal(seenHeaders.Authorization, 'Bearer test-key');
});

test('deriveSessionId is stable and estimateCostUsd is null for unknown models', () => {
  assert.equal(deriveSessionId('seed'), deriveSessionId('seed'));
  assert.equal(estimateCostUsd('subq-savant-1.5', { input_tokens: 1, output_tokens: 1 }), null);
});

test('streams the completion and reassembles content, finish reason and usage', async () => {
  const sse = [
    'data: {"choices":[{"delta":{"content":"{\\"summ"},"finish_reason":null}]}\n\n',
    'data: {"choices":[{"delta":{"content":"ary\\":\\"ok\\"}"},"finish_reason":"stop"}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120}}\n\n',
    'data: [DONE]\n\n',
  ].join('');
  let sentBody;
  const fetchImpl = async (url, init) => {
    sentBody = JSON.parse(init.body);
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const result = await callProvider({ ...baseArgs(), fetchImpl });
  assert.equal(sentBody.stream, true);
  assert.equal(result.ok, true);
  assert.equal(result.text, '{"summary":"ok"}');
  assert.equal(result.finishReason, 'stop');
  assert.deepEqual(result.usage, { input_tokens: 100, output_tokens: 20, total_tokens: 120 });
});
