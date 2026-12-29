// Pure policy decisions for gate semantics, fork exceptions and auto-merge eligibility.

export function isReviewerLogin(login, viewerLogin) {
  if (typeof login !== 'string' || login === '') return false;
  if (viewerLogin && login === viewerLogin) return true;
  // REST reports the Actions bot as github-actions[bot]; GraphQL omits the [bot] suffix.
  return login === 'github-actions' || login === 'github-actions[bot]';
}

export function forkManualExceptionOutcome() {
  return {
    conclusion: 'failure',
    title: 'Peer review manual review required: fork PR',
    summary:
      'Manual review required: this PR comes from a fork. ' +
      'The automated gate fails closed because GitHub treats success, skipped and neutral as satisfying required checks. ' +
      'Auto-merge is never armed for an unreviewed fork PR. An owner must review and approve manually.',
    category: 'fork',
    infrastructure: false,
    extra: { fork: true, manual_review_required: true, auto_merge_armed: false },
  };
}

// Neutral is safe only when the head SHA moved: the check run belongs to the old head and
// cannot satisfy the new head's gate. For the same head, neutral would satisfy the current
// gate without a review, so it must fail closed.
export function supersededConclusion({ headMoved }) {
  return headMoved ? 'neutral' : 'failure';
}

export function evaluateAutoMergePreconditions(pr) {
  if (!pr || pr.draft || pr.state !== 'open') {
    return { ok: false, status: 'not_armed', armed: false, reason: 'PR is not open and ready' };
  }
  const headRepo = pr.head?.repo?.full_name ?? null;
  const baseRepo = pr.base?.repo?.full_name ?? null;
  if (!headRepo || headRepo !== baseRepo) {
    return { ok: false, status: 'not_armed', armed: false, reason: 'fork PR: auto-merge is never armed' };
  }
  if (pr.auto_merge) {
    const method = String(pr.auto_merge.merge_method ?? '').toUpperCase();
    if (method === 'SQUASH') {
      return { ok: false, status: 'already_armed', armed: true, reason: 'squash auto-merge already armed' };
    }
    return {
      ok: false,
      status: 'not_armed',
      armed: false,
      reason: `auto-merge is already armed with merge method ${method || 'unknown'}; not replacing an existing merge method`,
    };
  }
  if (!pr.node_id) {
    return { ok: false, status: 'not_armed', armed: false, reason: 'PR node id is missing; cannot arm auto-merge' };
  }
  return { ok: true };
}

export function evaluateRequiredProtection({ baseBranch, protectionVerified }) {
  if (!protectionVerified) {
    return {
      ok: false,
      status: 'not_armed',
      armed: false,
      reason:
        `base branch "${baseBranch}" has no verified required protection for context "peer-review" ` +
        '(unprotected parent or stacked child: wait for retargeting to a protected branch)',
    };
  }
  return { ok: true };
}
