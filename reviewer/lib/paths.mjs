// Path policy, diff parsing and anchor validation.

const PROTECTED_PATTERNS = [
  /^\.github\//i,
  /^rulesets\//i,
  /\.ruleset\.(?:json|ya?ml)$/i,
];

const GENERATED_PATTERNS = [
  /^(?:dist|build|out|coverage|vendor|node_modules)\//i,
  /\.min\.(?:js|css)$/i,
  /\.map$/i,
  /\.(?:snap)$/i,
];

const BINARY_EXTENSIONS =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|zip|gz|tgz|tar|7z|rar|jar|war|class|so|dylib|dll|exe|bin|wasm|woff2?|ttf|otf|eot|mp3|mp4|mov|avi|webm|psd|ai|sketch|db|sqlite|sqlite3|lockb)$/i;

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'poetry.lock',
  'uv.lock',
  'pdm.lock',
  'pipfile.lock',
  'go.sum',
  'gemfile.lock',
  'composer.lock',
  'mix.lock',
  'pubspec.lock',
  'flake.lock',
  'packages.lock.json',
]);

export function isProtectedPath(filePath) {
  return PROTECTED_PATTERNS.some((re) => re.test(filePath));
}

export function isGeneratedPath(filePath) {
  return GENERATED_PATTERNS.some((re) => re.test(filePath));
}

export function isLockfile(filePath) {
  const base = String(filePath ?? '').split('/').pop()?.toLowerCase() ?? '';
  return LOCKFILE_NAMES.has(base);
}

export function isBinaryPath(filePath) {
  return BINARY_EXTENSIONS.test(String(filePath ?? ''));
}

/**
 * Parse the set of new-file (right side) line numbers present in a unified diff patch.
 * Includes added and context lines. Used to decide if an inline comment can anchor.
 */
export function parseNewLineNumbers(patch) {
  const lines = new Set();
  if (typeof patch !== 'string') return lines;
  let current = 0;
  let inHunk = false;
  for (const rawLine of patch.split('\n')) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
    if (header) {
      current = Number.parseInt(header[1], 10);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (rawLine.startsWith('+')) {
      lines.add(current);
      current += 1;
    } else if (rawLine.startsWith('-')) {
      // Deleted line: no new-file line number consumed.
    } else if (rawLine.startsWith(' ')) {
      lines.add(current);
      current += 1;
    } else if (rawLine.startsWith('\\')) {
      // "\ No newline at end of file"
    }
  }
  return lines;
}

export function firstAddedLine(patch) {
  if (typeof patch !== 'string') return null;
  let current = 0;
  let inHunk = false;
  for (const rawLine of patch.split('\n')) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
    if (header) {
      current = Number.parseInt(header[1], 10);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (rawLine.startsWith('+')) return current;
    if (rawLine.startsWith(' ')) current += 1;
  }
  return null;
}

export function classifyFile(file) {
  const filePath = file.filename;
  const previousPath = file.previous_filename ?? null;
  const additions = Number(file.additions ?? 0);
  const deletions = Number(file.deletions ?? 0);
  const hasPatch = typeof file.patch === 'string' && file.patch.length > 0;
  const extensionBinary = isBinaryPath(filePath);
  const patchSaysBinary = hasPatch && /^Binary files /m.test(file.patch);
  const binary = extensionBinary || patchSaysBinary || (!hasPatch && additions + deletions === 0);
  const generated = isGeneratedPath(filePath);
  const excluded = generated;
  const missingPatch = !hasPatch && !binary && additions + deletions > 0 && !excluded;
  const protectedPath = isProtectedPath(filePath) || (previousPath ? isProtectedPath(previousPath) : false);
  const lockfile = isLockfile(filePath) || (previousPath ? isLockfile(previousPath) : false);
  const submodule = hasPatch && file.patch.includes('Subproject commit');

  return {
    path: filePath,
    previousPath,
    status: file.status,
    additions,
    deletions,
    changes: Number(file.changes ?? additions + deletions),
    patch: hasPatch ? file.patch : null,
    binary,
    empty: !hasPatch && additions + deletions === 0,
    submodule,
    lockfile,
    protected: protectedPath,
    excluded,
    excludedReason: excluded ? 'generated path (policy exclusion)' : null,
    missingPatch,
  };
}
