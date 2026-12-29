// Configuration parsing and validation. No default model exists.

export const PROVIDERS = {
  'opencode-go': {
    secretEnv: 'OPENCODE_GO_API_KEY',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    needsSessionHeader: true,
  },
  openrouter: {
    secretEnv: 'OPENROUTER_API_KEY',
    baseUrl: 'https://openrouter.ai/api/v1',
  },
  openai: {
    secretEnv: 'OPENAI_API_KEY',
    baseUrl: 'https://api.openai.com/v1',
  },
};

export const SUPPORTED_PROVIDERS = Object.keys(PROVIDERS);

export function parseModelRef(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    return { ok: false, error: 'missing', raw: value ?? '' };
  }
  const raw = value.trim();
  const slash = raw.indexOf('/');
  if (slash <= 0 || slash === raw.length - 1) {
    return { ok: false, error: 'format', raw };
  }
  const provider = raw.slice(0, slash);
  if (!Object.hasOwn(PROVIDERS, provider)) {
    return { ok: false, error: 'provider', provider, raw };
  }
  return { ok: true, raw, provider, modelId: raw.slice(slash + 1) };
}

// Documented mapping from provider model references to one effective identity.
// openrouter/openai/<id> == openai/<id>
// openrouter/<vendor>/<id> == <vendor>:<id>
// opencode-go/subq-savant-1.5 == subquadratic:subq-savant-1.5 (OpenRouter vendor: subquadratic)
// opencode-go/<id> == opencode-go:<id>
export function canonicalModelId(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const parsed = parseModelRef(value);
  if (!parsed.ok) return `raw:${raw}`;
  const id = parsed.modelId.toLowerCase();
  const known = {
    'opencode-go': {
      'subq-savant-1.5': 'subquadratic:subq-savant-1.5',
    },
  };
  if (known[parsed.provider]?.[id]) return known[parsed.provider][id];
  if (parsed.provider === 'openai') return `openai:${id}`;
  if (parsed.provider === 'openrouter') {
    const slash = id.indexOf('/');
    if (slash > 0) return `${id.slice(0, slash)}:${id.slice(slash + 1)}`;
    return `openrouter:${id}`;
  }
  return `${parsed.provider}:${id}`;
}

export function validateConfig({ reviewModel, implementerModel, env = process.env }) {
  const model = parseModelRef(reviewModel);
  if (!model.ok) {
    if (model.error === 'missing') {
      return {
        ok: false,
        code: 'missing-model',
        message:
          'review_model is empty or unset. Set the repository variable PEER_REVIEW_MODEL and pass it explicitly: ' +
          'review_model: ${{ vars.PEER_REVIEW_MODEL }}. There is no default model. Zero model calls made.',
      };
    }
    if (model.error === 'format') {
      return {
        ok: false,
        code: 'invalid-model',
        message:
          `review_model "${model.raw}" is invalid. Expected "<provider>/<model-id>", for example ` +
          `"opencode-go/subq-savant-1.5". Supported providers: ${SUPPORTED_PROVIDERS.join(', ')}. Zero model calls made.`,
      };
    }
    return {
      ok: false,
      code: 'invalid-provider',
      message:
        `review_model "${model.raw}" uses unsupported provider "${model.provider}". ` +
        `Supported providers: ${SUPPORTED_PROVIDERS.join(', ')}. Zero model calls made.`,
    };
  }

  const provider = PROVIDERS[model.provider];
  const apiKey = String(env[provider.secretEnv] ?? '').trim();
  if (!apiKey) {
    return {
      ok: false,
      code: 'missing-secret',
      message:
        `Missing or empty secret ${provider.secretEnv} for provider "${model.provider}". ` +
        `No fallback provider or key is used. Pass secrets: ${provider.secretEnv} from the caller workflow. ` +
        `Zero model calls made.`,
    };
  }

  const declaredImplementer = typeof implementerModel === 'string' ? implementerModel.trim() : '';
  let implementer = { declared: declaredImplementer || null, status: 'unverified' };
  if (declaredImplementer) {
    const reviewerCanonical = canonicalModelId(model.raw);
    const implementerCanonical = canonicalModelId(declaredImplementer);
    if (reviewerCanonical === implementerCanonical) {
      return {
        ok: false,
        code: 'implementer-equal',
        message:
          `Reviewer model "${model.raw}" and declared implementer model "${declaredImplementer}" ` +
          `resolve to the same effective model "${reviewerCanonical}". The implementer and reviewer must differ. ` +
          `Zero model calls made.`,
      };
    }
    implementer = { declared: declaredImplementer, status: 'different' };
  }

  return {
    ok: true,
    model,
    providerName: model.provider,
    modelId: model.modelId,
    secretEnv: provider.secretEnv,
    apiKey,
    implementer,
  };
}
