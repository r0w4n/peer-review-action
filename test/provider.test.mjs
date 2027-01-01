import test from 'node:test';
import assert from 'node:assert/strict';
import { LEGACY_PROVIDERS } from '../reviewer/lib/config.mjs';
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

function streamResponse(body) {
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function interruptedStream(error) {
  let sent = false;
  return streamResponse(new ReadableStream({
    pull(controller) {
      if (sent) {
        controller.error(error);
      } else {
        controller.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
        sent = true;
      }
    },
  }));
}

const successBody = {
  choices: [{ message: { content: '{"summary":"ok"}' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
};

const baseArgs = () => ({
  model: 'openai/gpt-4o',
  modelId: 'gpt-4o',
  endpoint: 'https://api.openai.com/v1',
  apiKey: 'test-key',
  legacy: LEGACY_PROVIDERS.openai,
  messages: [{ role: 'user', content: 'hi' }],
  deadline: Date.now() + 60000,
  sleepImpl: async () => {},
});

const genericArgs = () => ({
  ...baseArgs(),
  model: 'subq-savant-1.5',
  modelId: 'subq-savant-1.5',
  endpoint: 'https://api.subq.ai/v1',
  legacy: null,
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

test('mid-stream read failure is retried and discards partial content', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return interruptedStream(new Error('socket hang up'));
    return streamResponse(`data: ${JSON.stringify(successBody)}\n\n`);
  };
  const result = await callProvider({ ...baseArgs(), fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.text, '{"summary":"ok"}');
  assert.equal(result.attempts, 2);
  assert.equal(result.retries, 1);
  assert.equal(calls, 2);
});

test('classifies a mid-stream abort as a timeout after bounded retries', async () => {
  const result = await callProvider({
    ...baseArgs(),
    fetchImpl: async () => interruptedStream(new DOMException('The operation was aborted', 'AbortError')),
  });
  assert.equal(result.ok, false);
  assert.equal(result.infrastructure, true);
  assert.equal(result.kind, 'timeout');
  assert.match(result.message, /timed out/);
  assert.equal(result.attempts, LIMITS.maxAttempts);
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
    model: 'opencode-go/subq-savant-1.5',
    modelId: 'subq-savant-1.5',
    endpoint: LEGACY_PROVIDERS['opencode-go'].baseUrl,
    legacy: LEGACY_PROVIDERS['opencode-go'],
    session: deriveSessionId('seed'),
    fetchImpl,
  });
  assert.match(seenHeaders['x-opencode-session'], /^[0-9a-f-]{36}$/);
  assert.equal(seenHeaders.Authorization, 'Bearer test-key');
  assert.equal(seenHeaders['X-Title'], undefined);
});

test('legacy openrouter keeps its vendor header', async () => {
  let seenHeaders = null;
  const fetchImpl = async (_url, init) => {
    seenHeaders = init.headers;
    return response(200, successBody);
  };
  await callProvider({
    ...baseArgs(),
    model: 'openrouter/openai/gpt-4o',
    modelId: 'openai/gpt-4o',
    endpoint: LEGACY_PROVIDERS.openrouter.baseUrl,
    legacy: LEGACY_PROVIDERS.openrouter,
    fetchImpl,
  });
  assert.equal(seenHeaders['X-Title'], 'peer-review-action');
  assert.equal(seenHeaders['x-opencode-session'], undefined);
});

test('generic configuration sends no provider-specific headers', async () => {
  let seenUrl = null;
  let seenHeaders = null;
  const fetchImpl = async (url, init) => {
    seenUrl = url;
    seenHeaders = init.headers;
    return response(200, successBody);
  };
  const result = await callProvider({ ...genericArgs(), fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(seenUrl, 'https://api.subq.ai/v1/chat/completions');
  assert.equal(seenHeaders.Authorization, 'Bearer test-key');
  assert.equal(seenHeaders['Content-Type'], 'application/json');
  assert.equal(seenHeaders['X-Title'], undefined);
  assert.equal(seenHeaders['x-opencode-session'], undefined);
});

test('request body is minimal-compatible: no temperature on any path', async () => {
  let sentBody = null;
  const legacyFetch = async (_url, init) => {
    sentBody = JSON.parse(init.body);
    return response(200, successBody);
  };
  await callProvider({ ...baseArgs(), fetchImpl: legacyFetch });
  assert.equal('temperature' in sentBody, false);
  assert.equal(sentBody.max_tokens, LIMITS.maxOutputTokens);
  assert.equal(sentBody.stream, true);

  const genericFetch = async (_url, init) => {
    sentBody = JSON.parse(init.body);
    return response(200, successBody);
  };
  await callProvider({ ...genericArgs(), fetchImpl: genericFetch });
  assert.equal(sentBody.model, 'subq-savant-1.5');
  assert.equal('temperature' in sentBody, false);
});

test('an unsupported-parameter rejection fails legibly and is not retried with different semantics', async () => {
  let calls = 0;
  let sentBody = null;
  const fetchImpl = async (_url, init) => {
    calls += 1;
    sentBody = JSON.parse(init.body);
    return response(400, '{"error":{"message":"Unsupported parameter: \'stream_options\'"}}');
  };
  const result = await callProvider({ ...genericArgs(), fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.infrastructure, true);
  assert.equal(result.kind, 'http');
  assert.equal(calls, 1);
  assert.match(result.message, /HTTP 400/);
  assert.match(result.message, /Unsupported parameter/);
  assert.equal('temperature' in sentBody, false);
});

test('missing endpoint fails legibly without any request', async () => {
  let calls = 0;
  const result = await callProvider({ ...genericArgs(), endpoint: '', fetchImpl: async () => { calls += 1; } });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'invalid');
  assert.equal(calls, 0);
  assert.match(result.message, /endpoint is missing/i);
});

test('deriveSessionId is stable and unknown model/endpoint costs are null, never a guess', () => {
  assert.equal(deriveSessionId('seed'), deriveSessionId('seed'));
  const usage = { input_tokens: 100, output_tokens: 20 };
  // Known endpoint, known model: real number.
  assert.equal(estimateCostUsd('https://api.openai.com/v1', 'gpt-4o', usage), 0.00045);
  // Known model on a different endpoint: unknown pricing, never the OpenAI number.
  assert.equal(estimateCostUsd('https://api.subq.ai/v1', 'gpt-4o', usage), null);
  // Unknown model on a known endpoint: unknown.
  assert.equal(estimateCostUsd('https://api.openai.com/v1', 'subq-savant-1.5', usage), null);
  // Legacy gateway endpoints: unknown.
  assert.equal(estimateCostUsd('https://openrouter.ai/api/v1', 'openai/gpt-4o', usage), null);
  assert.equal(estimateCostUsd(null, 'gpt-4o', usage), null);
  assert.equal(estimateCostUsd('https://api.openai.com/v1', 'gpt-4o', null), null);
});

test('streams the completion and reassembles chunk-split UTF-8, CRLF, finish reason and usage', async () => {
  const sse = [
    'data: {"choices":[{"delta":{"content":"{\\"summ"},"finish_reason":null}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"ary\\":\\"café\\"}"},"finish_reason":"stop"}]}\r\n\r\n',
    'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120}}\r\n\r\n',
    'data: [DONE]\r\n\r\n',
  ].join('');
  const bytes = Buffer.from(sse);
  const split = bytes.indexOf('é') + 1;
  let sentBody;
  const fetchImpl = async (_url, init) => {
    sentBody = JSON.parse(init.body);
    return streamResponse(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, split));
        controller.enqueue(bytes.subarray(split));
        controller.close();
      },
    }));
  };
  const result = await callProvider({ ...baseArgs(), fetchImpl });
  assert.equal(sentBody.stream, true);
  assert.deepEqual(sentBody.stream_options, { include_usage: true });
  assert.equal(result.ok, true);
  assert.equal(result.text, '{"summary":"café"}');
  assert.equal(result.finishReason, 'stop');
  assert.deepEqual(result.usage, { input_tokens: 100, output_tokens: 20, total_tokens: 120 });
  assert.equal(result.estimatedCostUsd, 0.00045);
});

test('reads a non-SSE JSON response with a real response body', async () => {
  const result = await callProvider({
    ...baseArgs(),
    fetchImpl: async () => new Response(JSON.stringify(successBody), {
      headers: { 'content-type': 'application/json' },
    }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.text, '{"summary":"ok"}');
  assert.equal(result.finishReason, 'stop');
});

test('malformed JSON in an SSE chunk fails even if a clean completion follows', async () => {
  const result = await callProvider({
    ...baseArgs(),
    fetchImpl: async () => streamResponse(`data: {broken}\n\ndata: ${JSON.stringify(successBody)}\n\ndata: [DONE]\n\n`),
  });
  assert.equal(result.ok, false);
  assert.equal(result.infrastructure, true);
  assert.match(result.message, /stream.*invalid JSON/i);
  assert.equal(result.attempts, LIMITS.maxAttempts);
});

test('in-stream provider errors surface the provider message and are retried', async () => {
  const args = baseArgs();
  const error = { error: { message: `upstream unavailable (${args.apiKey})` } };
  const result = await callProvider({
    ...args,
    fetchImpl: async () => streamResponse(
      `data: ${JSON.stringify(successBody)}\n\ndata: ${JSON.stringify(error)}\n\ndata: [DONE]\n\n`,
    ),
  });
  assert.equal(result.ok, false);
  assert.equal(result.infrastructure, true);
  assert.match(result.message, /upstream unavailable \(\[redacted\]\)/);
  assert.equal(result.attempts, LIMITS.maxAttempts);
});

test('a stream must include its finish reason before the DONE marker', async () => {
  const result = await callProvider({
    ...baseArgs(),
    fetchImpl: async () => streamResponse(
      `data: {"choices":[{"delta":{"content":"{}"}}]}\n\ndata: [DONE]\n\ndata: ${JSON.stringify(successBody)}\n\n`,
    ),
  });
  assert.equal(result.ok, false);
  assert.equal(result.infrastructure, true);
  assert.match(result.message, /finish_reason/);
  assert.equal(result.attempts, LIMITS.maxAttempts);
});
