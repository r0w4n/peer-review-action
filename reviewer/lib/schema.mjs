// Strict validation of model output before any GitHub mutation.

export function extractJson(text) {
  if (typeof text !== 'string') return null;
  let value = text.trim();
  if (!value) return null;
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(value);
  if (fence) value = fence[1].trim();
  const start = value.indexOf('{');
  const end = value.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  const candidate = value.slice(start, end + 1);
  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}

const VALID_SEVERITIES = new Set(['blocking', 'advisory']);
const VALID_OUTSTANDING = new Set(['fixed', 'still_present', 'indeterminate']);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizePath(value) {
  return value.trim().replace(/^\.\//, '');
}

/**
 * @param {string} raw model text
 * @param {{eligibleFiles: string[], outstandingFingerprints?: string[]}} options
 */
export function parseModelResponse(raw, { eligibleFiles = [], outstandingFingerprints = [] } = {}) {
  if (!isNonEmptyString(raw)) {
    return { ok: false, error: 'incomplete review: provider returned an empty response' };
  }
  const parsed = extractJson(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'incomplete review: model response is not valid JSON' };
  }
  if (!isNonEmptyString(parsed.summary)) {
    return { ok: false, error: 'incomplete review: model response has no summary' };
  }
  if (!Array.isArray(parsed.findings)) {
    return { ok: false, error: 'incomplete review: model response has no findings array' };
  }
  if (!Array.isArray(parsed.coverage)) {
    return { ok: false, error: 'incomplete review: model response has no coverage array' };
  }

  const eligibleSet = new Set(eligibleFiles);
  const findings = [];
  for (let index = 0; index < parsed.findings.length; index += 1) {
    const item = parsed.findings[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `incomplete review: finding ${index} is not an object` };
    }
    const severity = typeof item.severity === 'string' ? item.severity.trim().toLowerCase() : '';
    if (!VALID_SEVERITIES.has(severity)) {
      return { ok: false, error: `incomplete review: finding ${index} has invalid severity "${item.severity}"` };
    }
    if (!isNonEmptyString(item.title)) {
      return { ok: false, error: `incomplete review: finding ${index} has no title` };
    }
    if (!isNonEmptyString(item.body)) {
      return { ok: false, error: `incomplete review: finding ${index} has no body` };
    }
    if (!isNonEmptyString(item.file)) {
      return { ok: false, error: `incomplete review: finding ${index} has no file` };
    }
    const file = normalizePath(item.file);
    if (!file) {
      return { ok: false, error: `incomplete review: finding ${index} has no file` };
    }
    if (!eligibleSet.has(file)) {
      return {
        ok: false,
        error: `incomplete review: finding ${index} references file "${file}" that is not an eligible changed file`,
      };
    }
    let line = item.line;
    if (typeof line === 'string' && line.trim() !== '') {
      if (!/^\d+$/.test(line.trim())) {
        return { ok: false, error: `incomplete review: finding ${index} has invalid line "${item.line}"` };
      }
      line = Number.parseInt(line.trim(), 10);
    }
    if (line !== null && line !== undefined && (!Number.isInteger(line) || line < 1)) {
      return { ok: false, error: `incomplete review: finding ${index} has invalid line "${item.line}"` };
    }
    findings.push({
      severity,
      file,
      line: Number.isInteger(line) && line >= 1 ? line : null,
      title: item.title.trim(),
      body: item.body.trim(),
    });
  }

  const coverage = [];
  for (let index = 0; index < parsed.coverage.length; index += 1) {
    const item = parsed.coverage[index];
    if (!item || typeof item !== 'object' || Array.isArray(item) || !isNonEmptyString(item.file)) {
      return { ok: false, error: `incomplete review: coverage entry ${index} is invalid` };
    }
    const file = normalizePath(item.file);
    if (!file) {
      return { ok: false, error: `incomplete review: coverage entry ${index} is invalid` };
    }
    const status = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
    coverage.push({ file, status });
  }
  const reviewed = new Set(coverage.filter((entry) => entry.status === 'reviewed').map((entry) => entry.file));
  const markedExcluded = new Set(coverage.filter((entry) => entry.status === 'excluded').map((entry) => entry.file));
  for (const file of eligibleFiles) {
    if (markedExcluded.has(file)) {
      return {
        ok: false,
        error: `incomplete review: eligible file "${file}" was excluded by the model; only repository path rules may exclude files`,
      };
    }
    if (!reviewed.has(file)) {
      return { ok: false, error: `incomplete review: model did not account for eligible file "${file}"` };
    }
  }

  let outstanding = [];
  if (parsed.outstanding !== undefined) {
    if (!Array.isArray(parsed.outstanding)) {
      return { ok: false, error: 'incomplete review: model response outstanding field is not an array' };
    }
    const known = new Set(outstandingFingerprints);
    const seen = new Map();
    for (let index = 0; index < parsed.outstanding.length; index += 1) {
      const item = parsed.outstanding[index];
      if (!item || typeof item !== 'object' || Array.isArray(item) || !isNonEmptyString(item.fingerprint)) {
        return { ok: false, error: `incomplete review: outstanding entry ${index} is invalid` };
      }
      if (!known.has(item.fingerprint)) {
        return {
          ok: false,
          error: `incomplete review: model classified unknown outstanding fingerprint "${item.fingerprint}"`,
        };
      }
      const status = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
      if (!VALID_OUTSTANDING.has(status)) {
        return { ok: false, error: `incomplete review: outstanding entry ${index} has invalid status` };
      }
      seen.set(item.fingerprint, status);
    }
    outstanding = [...seen.entries()].map(([fingerprint, status]) => ({ fingerprint, status }));
  }

  return {
    ok: true,
    value: {
      summary: parsed.summary.trim(),
      findings,
      coverage,
      outstanding,
    },
  };
}
