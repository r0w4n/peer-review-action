import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyFile,
  firstAddedLine,
  isGeneratedPath,
  isLockfile,
  isProtectedPath,
  parseNewLineNumbers,
} from '../reviewer/lib/paths.mjs';

test('protected paths cover workflows and ruleset files', () => {
  assert.equal(isProtectedPath('.github/workflows/ci.yml'), true);
  assert.equal(isProtectedPath('.github/CODEOWNERS'), true);
  assert.equal(isProtectedPath('rulesets/main.json'), true);
  assert.equal(isProtectedPath('main.ruleset.json'), true);
  assert.equal(isProtectedPath('src/index.js'), false);
});

test('generated paths are excluded but lockfiles are not', () => {
  assert.equal(isGeneratedPath('dist/bundle.js'), true);
  assert.equal(isGeneratedPath('node_modules/x/index.js'), true);
  assert.equal(isGeneratedPath('src/app.min.js'), true);
  assert.equal(isGeneratedPath('package-lock.json'), false);
  assert.equal(isLockfile('package-lock.json'), true);
  assert.equal(isLockfile('nested/Cargo.lock'), true);
  assert.equal(isLockfile('src/app.js'), false);
});

test('parseNewLineNumbers counts added and context lines on the right side', () => {
  const patch = [
    '@@ -1,4 +1,5 @@',
    ' line one',
    '-old line two',
    '+new line two',
    '+new line three',
    ' line four',
    ' line five',
    '@@ -10,2 +11,2 @@',
    '-removed',
    '+replaced',
  ].join('\n');
  const lines = parseNewLineNumbers(patch);
  assert.deepEqual([...lines].sort((a, b) => a - b), [1, 2, 3, 4, 5, 11]);
  assert.equal(lines.has(10), false);
  assert.equal(firstAddedLine(patch), 2);
});

test('hunk parsing keeps added lines that start with plus signs', () => {
  const patch = [
    '@@ -1,2 +1,2 @@',
    '---old-looking',
    '+++new-looking',
    ' context',
  ].join('\n');
  const lines = parseNewLineNumbers(patch);
  assert.deepEqual([...lines].sort((a, b) => a - b), [1, 2]);
  assert.equal(firstAddedLine(patch), 1);
});

test('classifyFile handles binary, excluded, protected and missing patches', () => {
  const binary = classifyFile({
    filename: 'logo.png',
    status: 'added',
    additions: 0,
    deletions: 0,
  });
  assert.equal(binary.binary, true);
  assert.equal(binary.missingPatch, false);

  const generated = classifyFile({
    filename: 'dist/app.js',
    status: 'modified',
    additions: 10,
    deletions: 2,
    patch: '@@ -1 +1 @@\n-a\n+b',
  });
  assert.equal(generated.excluded, true);

  const lockfile = classifyFile({
    filename: 'package-lock.json',
    status: 'modified',
    additions: 5,
    deletions: 4,
    patch: '@@ -1,2 +1,2 @@\n-a\n+b',
  });
  assert.equal(lockfile.excluded, false);
  assert.equal(lockfile.lockfile, true);

  const truncated = classifyFile({
    filename: 'src/big.js',
    status: 'modified',
    additions: 100,
    deletions: 50,
  });
  assert.equal(truncated.missingPatch, true);

  const protectedFile = classifyFile({
    filename: '.github/workflows/ci.yml',
    status: 'modified',
    additions: 1,
    deletions: 0,
    patch: '@@ -1 +1,2 @@\n a\n+b',
  });
  assert.equal(protectedFile.protected, true);

  const renamedOut = classifyFile({
    filename: 'ci.yml',
    previous_filename: '.github/workflows/ci.yml',
    status: 'renamed',
    additions: 1,
    deletions: 1,
    patch: '@@ -1 +1 @@\n-a\n+b',
  });
  assert.equal(renamedOut.protected, true);
});
