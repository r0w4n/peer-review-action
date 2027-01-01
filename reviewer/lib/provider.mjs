import crypto from 'node:crypto';

export const LIMITS = {
  maxAttempts: 3,
  maxOutputTokens: 128000,
  maxWallMs: 30 * 60 * 1000,
  maxInputChars: 2000000,
  requestTimeoutMs: 25 * 60 * 1000,
};

// Optional price table in USD per million tokens, keyed by the resolved review
// endpoint: the same model id can carry different pricing on different endpoints,
// so a known model on an unknown endpoint reports unknown cost, never a guess.
// Unknown endpoints and unknown models report null cost.
export const PRICES_USD_PER_MILLION = {
  'https://api.openai.com/v1': {
    'gpt-4o': { input: 2.5, output: 10 },
    'gpt-4o-mini': { input: 0.15, output: 0.6 },
    'gpt-4.1': { input: 2, output: 8 },
    'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  },
};

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function deriveSessionId(seed) {
  const hex = crypto.createHash('sha256').update(String(seed)).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function normalizeUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') {
    return { input_tokens: null, output_tokens: null, total_tokens: null };
  }
  const input = rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? null;
  const output = rawUsage.completion_tokens ?? rawUsage.output_tokens ?? null;
  const total = rawUsage.total_tokens ?? (Number.isFinite(input) && Number.isFinite(output) ? input + output : null);
  return { input_tokens: input, output_tokens: output, total_tokens: total };
}

export function estimateCostUsd(endpoint, modelId, usage) {
  if (!usage) return null;
  const table = PRICES_USD_PER_MILLION[String(endpoint ?? '').toLowerCase()];
  if (!table) return null;
  const price = table[String(modelId ?? '').toLowerCase()];
  if (!price) return null;
  if (!Number.isFinite(usage.input_tokens) || !Number.isFinite(usage.output_tokens)) return null;
  return Number(((usage.input_tokens * price.input + usage.output_tokens * price.output) / 1_000_000).toFixed(6));
}

function extractContent(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      .join('');
  }
  return '';
}

// Minimal-compatible request body: the intersection every supported endpoint
// accepts. No temperature (some endpoints reject 0), no provider-specific
// parameters. If an endpoint rejects a parameter, the rejection surfaces
// legibly and is never retried with different semantics.
function buildRequestBody({ modelId, messages }) {
  return {
    model: modelId,
    messages,
    max_tokens: LIMITS.maxOutputTokens,
    stream: true,
    stream_options: { include_usage: true },
    response_format: { type: 'json_object' },
  };
}

class ProviderStreamError extends Error {}

// Providers cancel long non-streaming requests (OpenCode Go: HTTP 499 after
// ~5 minutes). Stream the completion and reassemble it into the same shape
// the non-streaming response had, so callers are unchanged.
async function readStreamedCompletion(response) {
  const contentType = response.headers?.get?.('content-type') ?? '';
  if (!contentType.includes('text/event-stream') || !response.body) {
    return response.text();
  }
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let finishReason = null;
  let usage = null;
  let done = false;
  const consume = (line) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') {
      done = true;
      return;
    }
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      throw new ProviderStreamError('Provider stream contained invalid JSON.');
    }
    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) {
      throw new ProviderStreamError('Provider stream contained a chunk that was not a JSON object.');
    }
    if (chunk.error != null) {
      const detail = typeof chunk.error === 'string' ? chunk.error : chunk.error.message;
      throw new ProviderStreamError(
        typeof detail === 'string' && detail.trim()
          ? `Provider reported an error in the stream: ${detail}`
          : 'Provider reported an error in the stream.',
      );
    }
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    const delta = choice.delta ?? choice.message ?? {};
    content += extractContent(delta);
    if (typeof choice.finish_reason === 'string' && choice.finish_reason.trim()) {
      finishReason = choice.finish_reason;
    }
  };
  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true });
    let index;
    while (!done && (index = buffer.indexOf('\n')) >= 0) {
      consume(buffer.slice(0, index).trim());
      buffer = buffer.slice(index + 1);
    }
    if (done) break;
  }
  if (!done) {
    buffer += decoder.decode();
    if (buffer.trim()) consume(buffer.trim());
  }
  if (finishReason === null) {
    throw new ProviderStreamError('Provider stream ended without a terminal finish_reason.');
  }
  return JSON.stringify({
    choices: [{ message: { content }, finish_reason: finishReason }],
    usage,
  });
}

/**
 * Call the configured review endpoint with bounded retries and a shared wall-clock
 * deadline. A single endpoint is used. No fallback endpoint or provider exists.
 * `legacy` carries the temporary legacy-provider request extras (session header,
 * vendor headers); the generic path sends none of them.
 */
export async function callProvider({
  model,
  modelId,
  endpoint,
  apiKey,
  legacy = null,
  messages,
  deadline,
  session = '00000000-0000-4000-8000-000000000000',
  fetchImpl = globalThis.fetch,
  sleepImpl = defaultSleep,
}) {
  const startedAt = Date.now();
  const resultBase = {
    model,
    endpoint,
    usage: null,
    attempts: 0,
    retries: 0,
    durationMs: 0,
    estimatedCostUsd: null,
  };
  if (typeof endpoint !== 'string' || !endpoint.trim()) {
    return {
      ok: false,
      kind: 'invalid',
      infrastructure: false,
      message: 'Review endpoint is missing. Configuration validation should have caught this; no request was made.',
      ...resultBase,
    };
  }

  let lastFailure = null;
  let attemptsMade = 0;
  for (let attempt = 1; attempt <= LIMITS.maxAttempts; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        ok: false,
        kind: 'deadline',
        infrastructure: true,
        message: `Provider call exceeded the ${Math.round(LIMITS.maxWallMs / 1000)} second wall-clock limit after ${attempt - 1} attempt(s).`,
        ...resultBase,
        attempts: attempt - 1,
        retries: Math.max(0, attempt - 2),
        durationMs: Date.now() - startedAt,
      };
    }

    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'User-Agent': 'peer-review-action/1.0',
      ...(legacy?.extraHeaders ?? {}),
      ...(legacy?.needsSessionHeader ? { 'x-opencode-session': session } : {}),
    };

    attemptsMade = attempt;
    let response;
    let text;
    try {
      response = await fetchImpl(`${endpoint}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildRequestBody({ modelId, messages })),
        signal: AbortSignal.timeout(Math.min(LIMITS.requestTimeoutMs, remaining)),
      });
      text = response.ok ? await readStreamedCompletion(response) : await response.text();
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        lastFailure = {
          kind: 'timeout',
          message: `Provider request timed out after ${Math.round((Date.now() - startedAt) / 1000)} second(s).`,
        };
      } else if (error instanceof ProviderStreamError) {
        lastFailure = {
          kind: 'stream',
          message: error.message.replaceAll(apiKey, '[redacted]').replace(/\s+/g, ' ').slice(0, 300),
        };
      } else {
        const context = response ? 'Provider response body could not be read' : 'Provider request failed';
        lastFailure = { kind: 'network', message: `${context}: ${error?.message ?? 'network error'}` };
      }
      if (attempt < LIMITS.maxAttempts && deadline - Date.now() > 0) {
        await sleepImpl(Math.min(1000 * attempt, Math.max(0, deadline - Date.now())));
        continue;
      }
      break;
    }
    if (!response.ok) {
      const retryable = response.status === 429 || response.status === 408 || response.status >= 500;
      const safeBody = text.slice(0, 300).replace(/\s+/g, ' ');
      lastFailure = {
        ok: false,
        kind: response.status === 429 ? 'rate_limited' : 'http',
        infrastructure: true,
        status: response.status,
        message: `Provider returned HTTP ${response.status}: ${safeBody}`,
      };
      if (retryable && attempt < LIMITS.maxAttempts) {
        const retryAfterSeconds = Number(response.headers?.get?.('retry-after'));
        const delay = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
          ? Math.min(retryAfterSeconds * 1000, 10000)
          : 1000 * attempt;
        const bounded = Math.min(delay, Math.max(0, deadline - Date.now()));
        if (bounded > 0) {
          await sleepImpl(bounded);
          continue;
        }
      }
      break;
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return {
        ok: false,
        kind: 'invalid',
        infrastructure: false,
        message: 'Provider returned a response body that is not JSON.',
        ...resultBase,
        attempts: attempt,
        retries: attempt - 1,
        durationMs: Date.now() - startedAt,
      };
    }

    const usage = normalizeUsage(json?.usage);
    const estimatedCostUsd = estimateCostUsd(endpoint, modelId, usage);
    const choice = json?.choices?.[0];
    const content = extractContent(choice?.message);
    const finishReason = choice?.finish_reason ?? null;
    const base = {
      usage,
      estimatedCostUsd,
      attempts: attempt,
      retries: attempt - 1,
      durationMs: Date.now() - startedAt,
    };

    if (finishReason === 'length') {
      return {
        ok: false,
        kind: 'truncated',
        infrastructure: false,
        finishReason,
        message: `Provider response was truncated (finish_reason=length) at the ${LIMITS.maxOutputTokens} output-token limit.`,
        ...resultBase,
        ...base,
      };
    }
    if (!content || content.trim() === '') {
      return {
        ok: false,
        kind: 'empty',
        infrastructure: false,
        finishReason,
        message: 'Provider returned an empty response.',
        ...resultBase,
        ...base,
      };
    }
    return {
      ok: true,
      text: content,
      finishReason,
      ...resultBase,
      ...base,
    };
  }

  return {
    ok: false,
    kind: lastFailure?.kind ?? 'http',
    infrastructure: true,
    status: lastFailure?.status,
    message: lastFailure?.message ?? 'Provider call failed.',
    ...resultBase,
    attempts: attemptsMade,
    retries: Math.max(0, attemptsMade - 1),
    durationMs: Date.now() - startedAt,
  };
}
