// Pure policy decisions for gate semantics, fork exceptions and auto-merge eligibility.

function normalizeLogin(login) {
  if (typeof login !== 'string') return '';
  return login.trim().toLowerCase().replace(/\[bot\]$/, '');
}

export function isReviewerLogin(login, viewerLogin) {
  const author = normalizeLogin(login);
  if (!author) return false;
  const viewer = normalizeLogin(viewerLogin);
  if (viewer && author === viewer) return true;
  // REST reports bot logins with a [bot] suffix while GraphQL may omit it, so
  // compare the bare slug. Keep the Actions bot accepted for legacy threads.
  return author === 'github-actions';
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

// The workflow job also reports a check, so every superseded, unreviewed run fails.
export function supersededConclusion() {
  return 'failure';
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

export function evaluateAutoMergeVerdict({ verdict, outstandingThreads = 0, protectedPaths = [] } = {}) {
  if (verdict !== 'clean') {
    return {
      ok: false,
      status: 'not_armed',
      armed: false,
      reason: `review verdict is "${verdict ?? 'unknown'}"; auto-merge is armed only on a clean verdict`,
    };
  }
  if (!Array.isArray(protectedPaths)) {
    return {
      ok: false,
      status: 'not_armed',
      armed: false,
      reason: 'protected-path state is unavailable; auto-merge is never armed when protected-path classification is incomplete',
    };
  }
  if (protectedPaths.length > 0) {
    const shown = protectedPaths.slice(0, 5).join(', ');
    const more = protectedPaths.length > 5 ? ` (+${protectedPaths.length - 5} more)` : '';
    return {
      ok: false,
      status: 'not_armed',
      armed: false,
      reason:
        `protected path(s) changed (${shown}${more}); auto-merge is never armed on protected-path PRs ` +
        '(owner review and merge required)',
    };
  }
  if (outstandingThreads > 0) {
    return {
      ok: false,
      status: 'not_armed',
      armed: false,
      reason:
        `${outstandingThreads} outstanding blocking thread(s) remain; ` +
        'auto-merge is armed only on a clean verdict with no outstanding blocking threads',
    };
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
