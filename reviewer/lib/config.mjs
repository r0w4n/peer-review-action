// Configuration parsing and validation. No default model, endpoint or key exists.

// Generic configuration is three plain caller values:
//   variable PEER_REVIEW_ENDPOINT  (https base URL, e.g. https://api.subq.ai/v1)
//   variable PEER_REVIEW_MODEL     (plain model id as the endpoint expects it)
//   secret  PEER_REVIEW_API_KEY    (dedicated peer-review key; never another key)

// Legacy provider table. TEMPORARY: keeps existing consumers operating while they
// migrate from provider-prefixed model references (opencode-go/, openrouter/,
// openai/). Removed in a separate PR once both consumers are migrated and the
// migration is evidenced on the canary.
export const LEGACY_PROVIDERS = {
  'opencode-go': {
    secretEnv: 'OPENCODE_GO_API_KEY',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    needsSessionHeader: true,
  },
  openrouter: {
    secretEnv: 'OPENROUTER_API_KEY',
    baseUrl: 'https://openrouter.ai/api/v1',
    needsSessionHeader: false,
    extraHeaders: { 'X-Title': 'peer-review-action' },
  },
  openai: {
    secretEnv: 'OPENAI_API_KEY',
    baseUrl: 'https://api.openai.com/v1',
    needsSessionHeader: false,
  },
};

export const LEGACY_PROVIDER_PREFIXES = Object.keys(LEGACY_PROVIDERS);

// The generic path uses a dedicated key. Never another integration's key.
export const GENERIC_SECRET_ENV = 'PEER_REVIEW_API_KEY';

const ENDPOINT_REASONS = {
  parse: 'is not a valid URL',
  protocol: 'must use https://',
  credentials: 'must not embed credentials (user:password@)',
  query: 'must not include a query string',
  fragment: 'must not include a URL fragment',
};

// Validate a generic endpoint. https only, no embedded credentials, no query
// string, no fragment. Trailing slashes are trimmed; everything else is used
// verbatim so misrouted hosts surface as legible provider errors, not guesses.
export function validateEndpoint(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    return { ok: false, reason: 'missing', raw: value ?? '' };
  }
  const raw = value.trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'parse', raw };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'protocol', raw };
  if (url.username || url.password) return { ok: false, reason: 'credentials', raw };
  if (url.search) return { ok: false, reason: 'query', raw };
  if (url.hash) return { ok: false, reason: 'fragment', raw };
  const endpoint = `${url.protocol}//${url.host}${url.pathname}`.replace(/\/+$/, '');
  return { ok: true, endpoint, raw };
}

// Detect a legacy provider-prefixed model reference (e.g. "opencode-go/model-id").
// A bare "openai/" with an empty model id still counts as a (malformed) legacy
// reference so the error names the expected format precisely.
// Returns the legacy provider name or null for generic plain model ids.
export function detectLegacyProvider(value) {
  const raw = String(value ?? '').trim();
  const slash = raw.indexOf('/');
  if (slash <= 0) return null;
  const prefix = raw.slice(0, slash);
  return Object.hasOwn(LEGACY_PROVIDERS, prefix) ? prefix : null;
}

// Known alias table mapping gateway-specific model strings to one effective
// identity, so implementer/reviewer separation survives different spellings of
// the same underlying model across endpoints and gateways.
const MODEL_ALIASES = {
  'subquadratic/subq-savant-1.5': 'subq-savant-1.5',
};

// Documented mapping from every accepted model spelling to one effective identity.
// Legacy gateway prefixes (opencode-go/, openrouter/, openai/) are stripped, then
// known vendor-prefixed aliases are collapsed (subquadratic/subq-savant-1.5 ==
// subq-savant-1.5). Examples:
//   subq-savant-1.5 == subquadratic/subq-savant-1.5
//                  == opencode-go/subq-savant-1.5 == openrouter/subquadratic/subq-savant-1.5
//   openai/gpt-4o == openrouter/openai/gpt-4o
export function canonicalModelId(value) {
  let id = String(value ?? '').trim().toLowerCase();
  if (!id) return 'raw:';
  let changed = true;
  while (changed) {
    changed = false;
    const slash = id.indexOf('/');
    if (slash <= 0 || slash === id.length - 1) break;
    if (LEGACY_PROVIDER_PREFIXES.includes(id.slice(0, slash))) {
      id = id.slice(slash + 1);
      changed = true;
    }
  }
  return MODEL_ALIASES[id] ?? id;
}

function finalize({ mode, modelRaw, modelId, endpoint, apiKey, providerName, secretEnv, legacy, implementerModel }) {
  const declaredImplementer = typeof implementerModel === 'string' ? implementerModel.trim() : '';
  let implementer = { declared: declaredImplementer || null, status: 'unverified' };
  if (declaredImplementer) {
    const reviewerCanonical = canonicalModelId(modelRaw);
    const implementerCanonical = canonicalModelId(declaredImplementer);
    if (reviewerCanonical === implementerCanonical) {
      return {
        ok: false,
        code: 'implementer-equal',
        message:
          `Reviewer model "${modelRaw}" and declared implementer model "${declaredImplementer}" ` +
          `resolve to the same effective model "${reviewerCanonical}". The implementer and reviewer must differ. ` +
          `Zero model calls made.`,
      };
    }
    implementer = { declared: declaredImplementer, status: 'different' };
  }
  return {
    ok: true,
    mode,
    model: { raw: modelRaw },
    modelId,
    endpoint,
    apiKey,
    providerName,
    secretEnv,
    legacy,
    implementer,
  };
}

function legacyProviderHint() {
  return `If you intended a temporarily supported legacy provider, use a provider-prefixed model ` +
    `(one of ${LEGACY_PROVIDER_PREFIXES.map((prefix) => `${prefix}/`).join(', ')}) instead. `;
}

export function validateConfig({ reviewEndpoint, reviewModel, implementerModel, env = process.env }) {
  const modelRaw = typeof reviewModel === 'string' ? reviewModel.trim() : '';
  if (!modelRaw) {
    return {
      ok: false,
      code: 'missing-model',
      message:
        'review_model is empty or unset. Set the repository variable PEER_REVIEW_MODEL and pass it explicitly: ' +
        'review_model: ${{ vars.PEER_REVIEW_MODEL }}. There is no default model. Zero model calls made.',
    };
  }

  const endpointRaw = typeof reviewEndpoint === 'string' ? reviewEndpoint.trim() : '';
  const legacyPrefix = detectLegacyProvider(modelRaw);

  if (legacyPrefix) {
    if (endpointRaw) {
      return {
        ok: false,
        code: 'mixed-config',
        message:
          `review_model "${modelRaw}" uses legacy provider prefix "${legacyPrefix}/" while review_endpoint ` +
          `"${endpointRaw}" is also set. Configure one, not both: unset review_endpoint to keep legacy routing, ` +
          `or remove the "${legacyPrefix}/" prefix to use the generic endpoint. Zero model calls made.`,
      };
    }
    const legacy = LEGACY_PROVIDERS[legacyPrefix];
    const modelId = modelRaw.slice(legacyPrefix.length + 1);
    if (!modelId) {
      return {
        ok: false,
        code: 'invalid-model',
        message:
          `review_model "${modelRaw}" is invalid. Expected "<provider>/<model-id>", for example ` +
          `"opencode-go/subq-savant-1.5". Supported legacy providers: ${LEGACY_PROVIDER_PREFIXES.join(', ')}. ` +
          `Zero model calls made.`,
      };
    }
    const apiKey = String(env[legacy.secretEnv] ?? '').trim();
    if (!apiKey) {
      return {
        ok: false,
        code: 'missing-secret',
        message:
          `Missing or empty secret ${legacy.secretEnv} for legacy provider "${legacyPrefix}". ` +
          `No fallback provider or key is used. Pass secrets: ${legacy.secretEnv} from the caller workflow. ` +
          `Zero model calls made.`,
      };
    }
    return finalize({
      mode: 'legacy',
      modelRaw,
      modelId,
      endpoint: legacy.baseUrl,
      apiKey,
      providerName: legacyPrefix,
      secretEnv: legacy.secretEnv,
      legacy,
      implementerModel,
    });
  }

  // Generic configuration: explicit https endpoint, dedicated key, no fallback.
  if (!endpointRaw) {
    return {
      ok: false,
      code: 'missing-endpoint',
      message:
        'review_endpoint is empty or unset. Set the repository variable PEER_REVIEW_ENDPOINT to the https base ' +
        'URL of an OpenAI-compatible chat completions endpoint (for example https://api.subq.ai/v1) and pass it ' +
        'explicitly: review_endpoint: ${{ vars.PEER_REVIEW_ENDPOINT }}. ' +
        `${legacyProviderHint()}Zero model calls made.`,
    };
  }
  const endpoint = validateEndpoint(endpointRaw);
  if (!endpoint.ok) {
    const reason = ENDPOINT_REASONS[endpoint.reason] ?? 'is invalid';
    return {
      ok: false,
      code: 'invalid-endpoint',
      message:
        `review_endpoint "${endpoint.raw}" is invalid: it ${reason}. Set the repository variable ` +
        `PEER_REVIEW_ENDPOINT to a plain https base URL such as https://api.subq.ai/v1. Zero model calls made.`,
    };
  }
  const apiKey = String(env[GENERIC_SECRET_ENV] ?? '').trim();
  if (!apiKey) {
    return {
      ok: false,
      code: 'missing-secret',
      message:
        `Missing or empty secret ${GENERIC_SECRET_ENV}. The generic reviewer requires a dedicated peer-review ` +
        `key; never reuse another integration's key (for example OPENCODE_GO_API_KEY). ` +
        `No fallback provider or key is used. Pass secrets: ${GENERIC_SECRET_ENV} from the caller workflow. ` +
        `Zero model calls made.`,
    };
  }

  return finalize({
    mode: 'generic',
    modelRaw,
    modelId: modelRaw,
    endpoint: endpoint.endpoint,
    apiKey,
    providerName: new URL(endpoint.endpoint).host,
    secretEnv: GENERIC_SECRET_ENV,
    legacy: null,
    implementerModel,
  });
}
