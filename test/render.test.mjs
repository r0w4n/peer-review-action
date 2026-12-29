import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInlineComments, renderInlineComment } from '../reviewer/lib/render.mjs';

test('inline review comments use the GitHub API object shape', () => {
  const finding = {
    severity: 'blocking',
    file: 'src/a.js',
    line: 12,
    title: 'Bug',
    body: 'Fix it.',
    fingerprint: 'abc123',
    anchorable: true,
    reusedThread: null,
  };
  const payload = buildInlineComments([finding]);
  assert.deepEqual(payload, [
    {
      path: 'src/a.js',
      line: 12,
      side: 'RIGHT',
      body: renderInlineComment(finding),
    },
  ]);
});

test('inline review comments skip unanchorable and reused threads', () => {
  const base = {
    severity: 'blocking',
    file: 'src/a.js',
    line: 12,
    title: 'Bug',
    body: 'Fix it.',
    fingerprint: 'abc123',
  };
  const payload = buildInlineComments([
    { ...base, anchorable: false },
    { ...base, anchorable: true, reusedThread: { id: 't1' } },
  ]);
  assert.deepEqual(payload, []);
});
