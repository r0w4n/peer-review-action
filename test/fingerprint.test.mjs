import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractFingerprint,
  findThreadForFinding,
  fingerprintFinding,
  normalizeText,
  titleSimilarity,
} from '../reviewer/lib/fingerprint.mjs';

test('fingerprint is stable across line movement', () => {
  const a = fingerprintFinding('src/app.js', 'Null pointer on missing user');
  const b = fingerprintFinding('src/app.js', '  null pointer on missing USER ');
  assert.equal(a, b);
});

test('fingerprint changes when the file changes', () => {
  assert.notEqual(
    fingerprintFinding('src/a.js', 'Missing auth check'),
    fingerprintFinding('src/b.js', 'Missing auth check'),
  );
});

test('extractFingerprint reads the hidden comment marker', () => {
  const fp = fingerprintFinding('x.js', 'Bug');
  const body = `<!-- peer-review-action:v1 -->\n<!-- peer-review-fingerprint: ${fp} -->\n**Blocking: Bug**`;
  assert.equal(extractFingerprint(body), fp);
});

test('rewording matches an existing thread at the default threshold', () => {
  const thread = {
    id: 't1',
    path: 'src/a.js',
    fingerprint: fingerprintFinding('src/a.js', 'Missing authentication on admin route'),
    title: 'Missing authentication on admin route',
    body: '**Blocking: Missing authentication on admin route**',
  };
  const finding = {
    file: 'src/a.js',
    title: 'Missing authentication check on admin route',
    fingerprint: fingerprintFinding('src/a.js', 'Missing authentication check on admin route'),
  };
  assert.ok(titleSimilarity(finding.title, thread.title) >= 0.6);
  const matched = findThreadForFinding(finding, [thread]);
  assert.equal(matched?.id, 't1');
});

test('exact title match and file rename reuse the existing thread', () => {
  const thread = {
    id: 't2',
    path: 'src/old.js',
    fingerprint: fingerprintFinding('src/old.js', 'SQL injection in query builder'),
    title: 'SQL injection in query builder',
    body: '**Blocking: SQL injection in query builder**',
  };
  const finding = {
    file: 'src/new.js',
    title: 'SQL injection in query builder',
    fingerprint: fingerprintFinding('src/new.js', 'SQL injection in query builder'),
  };
  const renameMap = new Map([['src/old.js', 'src/new.js']]);
  const matched = findThreadForFinding(finding, [thread], renameMap);
  assert.equal(matched?.id, 't2');
});

test('different files never match even with the same title', () => {
  const thread = {
    id: 't3',
    path: 'src/a.js',
    fingerprint: fingerprintFinding('src/a.js', 'Missing null check for user'),
    title: 'Missing null check for user',
    body: '**Blocking: Missing null check for user**',
  };
  const finding = {
    file: 'src/b.js',
    title: 'Missing null check for user',
    fingerprint: fingerprintFinding('src/b.js', 'Missing null check for user'),
  };
  assert.equal(findThreadForFinding(finding, [thread]), null);
});

test('normalizeText removes punctuation and case', () => {
  assert.equal(normalizeText('  Fix: `foo()`  NOW! '), 'fix foo now');
});
