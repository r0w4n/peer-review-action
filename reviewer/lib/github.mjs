// Minimal GitHub REST + GraphQL client with no external dependencies.

export class GitHubError extends Error {
  constructor(message, status = 0, body = '') {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
    this.body = body;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class GitHub {
  constructor({ token, apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com', fetchImpl = globalThis.fetch }) {
    this.token = token;
    this.apiUrl = apiUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
  }

  headers(extra = {}) {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'peer-review-action/1.0',
      ...extra,
    };
  }

  async request(method, path, { body, headers = {}, timeoutMs = 30000, allow404 = false } = {}) {
    const url = path.startsWith('http') ? path : `${this.apiUrl}${path}`;
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers: this.headers({ ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }),
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        lastError = new GitHubError(`GitHub request failed (${method} ${path}): ${error.message}`);
        // Only retry idempotent requests. POST retries can create duplicate reviews or checks.
        const idempotent = method === 'GET' || method === 'PATCH';
        if (idempotent && attempt < 2) {
          await sleep(500 * (attempt + 1));
          continue;
        }
        throw lastError;
      }

      const text = await response.text();
      if (response.ok) {
        if (response.status === 204 || text === '') return null;
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      }
      if (response.status === 404 && allow404) return null;
      const idempotent = method === 'GET' || method === 'PATCH';
      const retryable =
        idempotent &&
        (response.status === 429 ||
          response.status === 408 ||
          response.status >= 500 ||
          (response.status === 403 && Boolean(response.headers.get('retry-after'))));
      lastError = new GitHubError(
        `GitHub API ${method} ${path} failed with HTTP ${response.status}: ${text.slice(0, 300)}`,
        response.status,
        text.slice(0, 1000),
      );
      if (!retryable || attempt === 2) throw lastError;
      const retryAfter = Number(response.headers.get('retry-after'));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 5000) : 500 * (attempt + 1));
    }
    throw lastError;
  }

  async paginate(path, { maxPages = 40 } = {}) {
    const results = [];
    const separator = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= maxPages; page += 1) {
      const data = await this.request('GET', `${path}${separator}per_page=100&page=${page}`);
      if (!Array.isArray(data)) break;
      results.push(...data);
      if (data.length < 100) break;
    }
    return results;
  }

  getPull(owner, repo, number) {
    return this.request('GET', `/repos/${owner}/${repo}/pulls/${number}`);
  }

  listPullFiles(owner, repo, number) {
    return this.paginate(`/repos/${owner}/${repo}/pulls/${number}/files`, { maxPages: 30 });
  }

  getIssue(owner, repo, number) {
    return this.request('GET', `/repos/${owner}/${repo}/issues/${number}`);
  }

  async getContentText(owner, repo, filePath, ref) {
    const encoded = filePath.split('/').map(encodeURIComponent).join('/');
    const data = await this.request(
      'GET',
      `/repos/${owner}/${repo}/contents/${encoded}?ref=${encodeURIComponent(ref)}`,
      { allow404: true },
    );
    if (data === null) return null;
    if (Array.isArray(data) || typeof data !== 'object') return null;
    if (typeof data.content !== 'string' || (data.content === '' && Number(data.size ?? 0) > 0)) {
      throw new GitHubError(
        `Content for ${filePath} is unavailable or not a regular text file (size ${data.size ?? 'unknown'})`,
      );
    }
    if (data.encoding && data.encoding !== 'base64') return String(data.content);
    return Buffer.from(data.content, 'base64').toString('utf8');
  }

  async getMergeBase(owner, repo, baseSha, headSha) {
    const data = await this.request(
      'GET',
      `/repos/${owner}/${repo}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`,
    );
    return data?.merge_base_commit?.sha ?? null;
  }

  listReviews(owner, repo, number) {
    return this.paginate(`/repos/${owner}/${repo}/pulls/${number}/reviews`);
  }

  createReview(owner, repo, number, review) {
    return this.request('POST', `/repos/${owner}/${repo}/pulls/${number}/reviews`, { body: review });
  }

  createCheckRun(owner, repo, payload) {
    return this.request('POST', `/repos/${owner}/${repo}/check-runs`, { body: payload });
  }

  updateCheckRun(owner, repo, checkRunId, payload) {
    return this.request('PATCH', `/repos/${owner}/${repo}/check-runs/${checkRunId}`, { body: payload });
  }

  async graphql(query, variables = {}) {
    const data = await this.request('POST', '/graphql', { body: { query, variables } });
    if (Array.isArray(data?.errors) && data.errors.length > 0) {
      const message = data.errors.map((error) => error.message).join('; ');
      throw new GitHubError(`GitHub GraphQL error: ${message}`, 200, JSON.stringify(data.errors));
    }
    return data?.data ?? {};
  }

  async getViewerLogin() {
    try {
      const data = await this.graphql('query { viewer { login } }');
      return data?.viewer?.login ?? null;
    } catch {
      return null;
    }
  }

  async getReviewThreads(owner, repo, number) {
    const threads = [];
    let cursor = null;
    for (let page = 0; page < 20; page += 1) {
      const data = await this.graphql(
        `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
          repository(owner: $owner, name: $repo) {
            pullRequest(number: $number) {
              reviewThreads(first: 100, after: $cursor) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  id
                  isResolved
                  path
                  line
                  originalLine
                  comments(first: 20) {
                    nodes {
                      id
                      databaseId
                      body
                      author { login __typename }
                    }
                  }
                }
              }
            }
          }
        }`,
        { owner, repo, number, cursor },
      );
      const connection = data?.repository?.pullRequest?.reviewThreads;
      if (!connection) break;
      for (const node of connection.nodes ?? []) {
        if (!node) continue;
        const comments = (node.comments?.nodes ?? []).filter(Boolean);
        const first = comments[0] ?? null;
        threads.push({
          id: node.id,
          isResolved: Boolean(node.isResolved),
          path: node.path,
          line: node.line ?? node.originalLine ?? null,
          originalLine: node.originalLine ?? null,
          firstComment: first,
          comments,
        });
      }
      if (!connection.pageInfo?.hasNextPage) break;
      cursor = connection.pageInfo.endCursor;
    }
    return threads;
  }

  async resolveReviewThread(threadId) {
    await this.graphql(
      `mutation($threadId: ID!) {
        resolveReviewThread(input: { threadId: $threadId }) {
          thread { id isResolved }
        }
      }`,
      { threadId },
    );
  }

  async enableAutoMerge(prNodeId) {
    await this.graphql(
      `mutation($prId: ID!) {
        enablePullRequestAutoMerge(input: { pullRequestId: $prId, mergeMethod: SQUASH }) {
          pullRequest { autoMergeRequest { enabledAt mergeMethod } }
        }
      }`,
      { prId: prNodeId },
    );
  }

  async disableAutoMerge(prNodeId) {
    await this.graphql(
      `mutation($prId: ID!) {
        disablePullRequestAutoMerge(input: { pullRequestId: $prId }) {
          pullRequest { autoMergeRequest { enabledAt mergeMethod } }
        }
      }`,
      { prId: prNodeId },
    );
  }

  async getAppliedRules(owner, repo, branch) {
    try {
      const data = await this.request(
        'GET',
        `/repos/${owner}/${repo}/rules/branches/${encodeURIComponent(branch)}`,
      );
      return Array.isArray(data) ? data : null;
    } catch {
      return null;
    }
  }

  async getRequiredStatusChecks(owner, repo, branch) {
    try {
      return await this.request(
        'GET',
        `/repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`,
      );
    } catch {
      return null;
    }
  }
}
