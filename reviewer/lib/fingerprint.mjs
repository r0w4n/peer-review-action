import crypto from 'node:crypto';

export const FINGERPRINT_MARKER_RE = /<!-- peer-review-fingerprint: ([0-9a-f]{8,64}) -->/;
export const SEVERITY_MARKER_RE = /<!-- peer-review-severity: (blocking|advisory) -->/;

export function normalizeText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/`/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Fingerprint is based on file path and normalised title. It does not include the line
// number, so line movement keeps the fingerprint stable.
export function fingerprintFinding(file, title) {
  const input = `${String(file ?? '').trim()}|${normalizeText(title)}`;
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 32);
}

export function extractFingerprint(commentBody) {
  const match = FINGERPRINT_MARKER_RE.exec(String(commentBody ?? ''));
  return match ? match[1] : null;
}

export function extractSeverity(commentBody) {
  const match = SEVERITY_MARKER_RE.exec(String(commentBody ?? ''));
  return match ? match[1] : null;
}

export function titleFromComment(commentBody) {
  const match = /\*\*(?:Blocking|Advisory):\s*(.+?)\*\*/.exec(String(commentBody ?? ''));
  if (match) return match[1].trim();
  // Fallback: first non-marker, non-empty line.
  const lines = String(commentBody ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('<!--'));
  return lines[0] ?? '';
}

export function titleSimilarity(a, b) {
  const tokensA = new Set(normalizeText(a).split(' ').filter(Boolean));
  const tokensB = new Set(normalizeText(b).split(' ').filter(Boolean));
  if (tokensA.size === 0 && tokensB.size === 0) return 1;
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let intersection = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) intersection += 1;
  }
  const union = tokensA.size + tokensB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

// renameMap maps previous path -> current path.
export function mapThreadPath(threadPath, renameMap) {
  if (!renameMap) return threadPath;
  if (renameMap instanceof Map) return renameMap.get(threadPath) ?? threadPath;
  return renameMap[threadPath] ?? threadPath;
}

/**
 * Match a finding to an existing unresolved reviewer-owned thread.
 * Exact fingerprint match first, then title similarity on the same (possibly renamed) file.
 */
export function findThreadForFinding(finding, threads, renameMap = null, similarityThreshold = 0.6) {
  const findingFp = finding.fingerprint ?? fingerprintFinding(finding.file, finding.title);
  for (const thread of threads) {
    if (thread.fingerprint && thread.fingerprint === findingFp) {
      // Path must still correspond (rename map applied) to avoid cross-file matches.
      const mapped = mapThreadPath(thread.path, renameMap);
      if (mapped === finding.file) return thread;
    }
  }
  const findingTitle = finding.title ?? '';
  let best = null;
  let bestScore = 0;
  for (const thread of threads) {
    const mapped = mapThreadPath(thread.path, renameMap);
    if (mapped !== finding.file) continue;
    const threadTitle = thread.title ?? titleFromComment(thread.body);
    const score = titleSimilarity(findingTitle, threadTitle);
    if (score >= similarityThreshold && score > bestScore) {
      best = thread;
      bestScore = score;
    }
  }
  return best;
}
