import test from 'node:test';
import assert from 'node:assert/strict';
import { parseModelResponse } from '../reviewer/lib/schema.mjs';

const eligible = ['src/a.js', 'src/b.js'];

function validResponse(overrides = {}) {
  return JSON.stringify({
    summary: 'Adds feature and fixes bug.',
    findings: [
      { severity: 'blocking', file: 'src/a.js', line: 10, title: 'Bug', body: 'Fix it.' },
      { severity: 'advisory', file: 'src/b.js', line: null, title: 'Style', body: 'Rename it.' },
    ],
    coverage: [
      { file: 'src/a.js', status: 'reviewed' },
      { file: 'src/b.js', status: 'reviewed' },
    ],
    outstanding: [],
    ...overrides,
  });
}

test('accepts a valid response and strips markdown fences', () => {
  const parsed = parseModelResponse(`\`\`\`json\n${validResponse()}\n\`\`\``, { eligibleFiles: eligible });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.findings.length, 2);
});

test('rejects empty and non-JSON responses', () => {
  assert.equal(parseModelResponse('', { eligibleFiles: eligible }).ok, false);
  assert.equal(parseModelResponse('not json', { eligibleFiles: eligible }).ok, false);
});

test('rejects unknown severity instead of downgrading it', () => {
  const raw = validResponse({
    findings: [{ severity: 'critical', file: 'src/a.js', line: 1, title: 'T', body: 'B' }],
  });
  const parsed = parseModelResponse(raw, { eligibleFiles: eligible });
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /invalid severity/);
});

test('requires coverage of every eligible file', () => {
  const raw = validResponse({
    coverage: [{ file: 'src/a.js', status: 'reviewed' }],
  });
  const parsed = parseModelResponse(raw, { eligibleFiles: eligible });
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /did not account for eligible file "src\/b.js"/);
});

test('rejects a model that excludes an eligible file by itself', () => {
  const raw = validResponse({
    coverage: [
      { file: 'src/a.js', status: 'reviewed' },
      { file: 'src/b.js', status: 'excluded' },
    ],
  });
  const parsed = parseModelResponse(raw, { eligibleFiles: eligible });
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /only repository path rules may exclude files/);
});

test('outstanding fingerprints must be known and classified with valid status', () => {
  const raw = validResponse({
    outstanding: [{ fingerprint: 'abc123', status: 'fixed' }],
  });
  const ok = parseModelResponse(raw, { eligibleFiles: eligible, outstandingFingerprints: ['abc123'] });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.outstanding[0].status, 'fixed');

  const unknown = parseModelResponse(raw, { eligibleFiles: eligible, outstandingFingerprints: ['zzz'] });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /unknown outstanding fingerprint/);

  const invalidStatus = validResponse({
    outstanding: [{ fingerprint: 'abc123', status: 'maybe' }],
  });
  assert.equal(
    parseModelResponse(invalidStatus, { eligibleFiles: eligible, outstandingFingerprints: ['abc123'] }).ok,
    false,
  );
});

test('rejects findings for excluded or nonexistent files', () => {
  const excluded = validResponse({
    findings: [{ severity: 'blocking', file: 'dist/bundle.js', line: 1, title: 'T', body: 'B' }],
  });
  const excludedParsed = parseModelResponse(excluded, { eligibleFiles: eligible });
  assert.equal(excludedParsed.ok, false);
  assert.match(excludedParsed.error, /not an eligible changed file/);

  const nonexistent = validResponse({
    findings: [{ severity: 'advisory', file: 'src/missing.js', line: 1, title: 'T', body: 'B' }],
  });
  assert.equal(parseModelResponse(nonexistent, { eligibleFiles: eligible }).ok, false);
});

test('rejects invalid line numbers', () => {
  const raw = validResponse({
    findings: [{ severity: 'advisory', file: 'src/a.js', line: 0, title: 'T', body: 'B' }],
  });
  assert.equal(parseModelResponse(raw, { eligibleFiles: eligible }).ok, false);

  const nonNumeric = validResponse({
    findings: [{ severity: 'advisory', file: 'src/a.js', line: '10abc', title: 'T', body: 'B' }],
  });
  assert.equal(parseModelResponse(nonNumeric, { eligibleFiles: eligible }).ok, false);
});

test('normalizes leading ./ in finding and coverage paths', () => {
  const raw = validResponse({
    findings: [{ severity: 'advisory', file: './src/a.js', line: 1, title: 'T', body: 'B' }],
    coverage: [
      { file: './src/a.js', status: 'reviewed' },
      { file: './src/b.js', status: 'reviewed' },
    ],
  });
  const parsed = parseModelResponse(raw, { eligibleFiles: eligible });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.findings[0].file, 'src/a.js');
});
