export const REVIEW_MARKER = '<!-- peer-review-action:v1 -->';

export function parseReviewMeta(body) {
  const text = String(body ?? '');
  if (!text.includes(REVIEW_MARKER)) {
    return { isReviewerReview: false, baseBranch: null, headSha: null, verdict: null, mergeBaseSha: null };
  }
  const base = /<!-- peer-review-base: (.*?) -->/.exec(text)?.[1] ?? null;
  const head = /<!-- peer-review-head: ([0-9a-f]+) -->/.exec(text)?.[1] ?? null;
  const verdict = /<!-- peer-review-verdict: (clean|blocking) -->/.exec(text)?.[1] ?? null;
  const mergeBase = /<!-- peer-review-merge-base: ([0-9a-f]+) -->/.exec(text)?.[1] ?? null;
  return { isReviewerReview: true, baseBranch: base, headSha: head, verdict, mergeBaseSha: mergeBase };
}

export function renderInlineComment(finding) {
  const lines = [
    REVIEW_MARKER,
    `<!-- peer-review-fingerprint: ${finding.fingerprint} -->`,
    `<!-- peer-review-severity: ${finding.severity} -->`,
    `**Blocking: ${finding.title}**`,
    '',
    finding.body,
  ];
  return lines.join('\n');
}

// GitHub review comments must be objects with path, line, side and body.
export function buildInlineComments(findings) {
  return (findings ?? [])
    .filter((finding) => finding.anchorable && !finding.reusedThread)
    .map((finding) => ({
      path: finding.file,
      line: finding.line,
      side: 'RIGHT',
      body: renderInlineComment(finding),
    }));
}

export function renderCheckText(data) {
  const lines = ['<!-- peer-review-check -->'];
  for (const [key, value] of Object.entries(data ?? {})) {
    if (value === undefined) continue;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    lines.push(`${key}: ${text.replace(/\r?\n/g, ' ')}`);
  }
  return lines.join('\n');
}

function formatMeta(meta) {
  const lines = [];
  lines.push(`- Model: \`${meta.model}\` (provider \`${meta.provider}\`, verbatim as configured)`);
  lines.push(`- Duration: ${meta.durationMs} ms, attempts: ${meta.attempts}, retries: ${meta.retries}`);
  lines.push(`- Input characters: ${meta.inputChars} (limit ${meta.maxInputChars})`);
  const usage = meta.usage;
  if (usage) {
    lines.push(
      `- Usage: input ${usage.input_tokens ?? 'unknown'} tokens, output ${usage.output_tokens ?? 'unknown'} tokens, total ${usage.total_tokens ?? 'unknown'}`,
    );
  } else {
    lines.push('- Usage: no model call (or usage unavailable)');
  }
  lines.push(
    `- Estimated cost: ${meta.estimatedCostUsd === null || meta.estimatedCostUsd === undefined ? 'unknown (no price table entry)' : `$${meta.estimatedCostUsd}`}`,
  );
  lines.push(
    `- Implementer model check: ${meta.implementer?.status ?? 'unverified'}` +
      (meta.implementer?.declared ? ` (declared \`${meta.implementer.declared}\`)` : ' (implementer not declared; recorded as unverified)'),
  );
  return lines;
}

export function renderReviewBody({
  headSha,
  mergeBaseSha,
  baseBranch,
  verdict,
  summary,
  blockingFindings = [],
  advisoryFindings = [],
  coverage = [],
  exclusions = [],
  retainedThreads = [],
  resolvedThreads = [],
  protectedPaths = [],
  linkedIssues = [],
  meta,
  warnings = [],
  noReviewable = false,
}) {
  const lines = [];
  lines.push(REVIEW_MARKER);
  lines.push(`<!-- peer-review-base: ${baseBranch} -->`);
  lines.push(`<!-- peer-review-head: ${headSha} -->`);
  lines.push(`<!-- peer-review-merge-base: ${mergeBaseSha} -->`);
  lines.push(`<!-- peer-review-verdict: ${verdict} -->`);
  lines.push('');
  lines.push(`## Peer review — ${verdict === 'clean' ? 'passed' : 'blocking findings'}`);
  lines.push('');
  lines.push(summary);
  if (noReviewable) {
    lines.push('');
    lines.push('No reviewable files changed. Only policy-excluded files changed.');
  }
  if (protectedPaths.length > 0) {
    lines.push('');
    lines.push(
      `Protected paths changed: ${protectedPaths.map((item) => `\`${item}\``).join(', ')}. ` +
        'The reviewer reviews these changes normally but never approves a protected-path PR. ' +
        'Independent owner approval is enforced by GitHub rulesets/CODEOWNERS; the reviewer neither grants nor tracks that exemption.',
    );
  }
  lines.push('');
  lines.push(
    linkedIssues.length > 0
      ? `Linked issues reviewed: ${linkedIssues
          .map((issue) => `#${issue.number}${issue.title ? ` (${String(issue.title).replace(/\r?\n/g, ' ')})` : ''}`)
          .join(', ')}.`
      : 'Linked issues reviewed: none (the PR body referenced no linked issue).',
  );
  lines.push('');

  lines.push('### Blocking findings');
  if (blockingFindings.length === 0) {
    lines.push('');
    lines.push('None.');
  } else {
    lines.push('');
    for (const finding of blockingFindings) {
      const location = finding.line ? `\`${finding.file}:${finding.line}\`` : `\`${finding.file}\``;
      let placement = 'inline thread';
      if (finding.reusedThread) placement = 'existing thread reused (no duplicate comment)';
      else if (!finding.anchorable) placement = 'not anchorable to the diff (see summary; gate still fails)';
      lines.push(`- ${location} **${finding.title}** — ${placement}`);
      if (!finding.anchorable) {
        lines.push(`  > ${finding.body.replace(/\r?\n/g, '\n  > ')}`);
      }
    }
  }
  lines.push('');

  if (retainedThreads.length > 0) {
    lines.push('### Outstanding blocking threads not verified fixed');
    lines.push('');
    for (const thread of retainedThreads) {
      lines.push(
        `- \`${thread.path}:${thread.line ?? '?'}\` **${thread.title}** — kept unresolved (${thread.status ?? 'indeterminate'})`,
      );
    }
    lines.push('');
  }

  lines.push('### Advisory findings (not blocking, no threads)');
  if (advisoryFindings.length === 0) {
    lines.push('');
    lines.push('None.');
  } else {
    lines.push('');
    for (const finding of advisoryFindings) {
      const location = finding.line ? `\`${finding.file}:${finding.line}\`` : `\`${finding.file}\``;
      lines.push(`- ${location} **${finding.title}** — ${finding.body.replace(/\r?\n/g, ' ')}`);
    }
  }
  lines.push('');

  lines.push('### Coverage');
  lines.push('');
  if (coverage.length === 0) {
    lines.push('No eligible files.');
  } else {
    lines.push(`Reviewed files (${coverage.length}): ${coverage.map((file) => `\`${file}\``).join(', ')}`);
  }
  lines.push('');

  lines.push('### Excluded by path policy (reported separately)');
  lines.push('');
  if (exclusions.length === 0) {
    lines.push('None.');
  } else {
    for (const item of exclusions) {
      lines.push(`- \`${item.path}\` (${item.status}): ${item.reason}`);
    }
  }
  lines.push('');

  if (resolvedThreads.length > 0) {
    lines.push(`Resolved verified-fixed blocking threads: ${resolvedThreads.length}.`);
    lines.push('');
  }

  if (warnings.length > 0) {
    lines.push('### Warnings');
    lines.push('');
    for (const warning of warnings) {
      lines.push(`- ${warning.replace(/\r?\n/g, ' ')}`);
    }
    lines.push('');
  }

  lines.push('### Run metadata');
  lines.push('');
  lines.push(...formatMeta(meta));
  lines.push('');
  lines.push('Rubric: `reviewer/rubric.md` version 1 (versioned with the action).');
  lines.push('Auto-merge arming is reported separately in the `peer-review` check output.');
  lines.push('');

  return lines.join('\n');
}
