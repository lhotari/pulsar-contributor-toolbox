// GitHub reads for the desk: my open PRs in the followed repositories (one GraphQL search, with threads, reviews
// and comments), a single PR, and the derivation of "who has the last word" on each piece of feedback.
import * as P from './prt.mjs';

export const PR_FIELDS = `
  id number title url state isDraft merged closedAt updatedAt createdAt additions deletions changedFiles
  headRefName headRefOid baseRefName mergeable reviewDecision
  headRepository { nameWithOwner } repository { nameWithOwner } author { login }
  labels(first: 20) { nodes { name } }
  commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup { state
    contexts(first: 80) { nodes { __typename ... on CheckRun { name status conclusion detailsUrl } ... on StatusContext { context state targetUrl } } } } } } }
  reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { name } } } }
  latestOpinionatedReviews(first: 20) { nodes { author { login } state submittedAt } }
  reviews(last: 60) { nodes { id databaseId author { login } state body submittedAt url } }
  comments(last: 80) { nodes { id databaseId author { login } body createdAt url } }
  reviewThreads(last: 100) { totalCount nodes { id isResolved isOutdated path line originalLine startLine originalStartLine diffSide
    root: comments(first: 1) { nodes { id databaseId author { login } body createdAt url originalCommit { oid } } }
    comments(last: 60) { totalCount nodes { id databaseId author { login } body createdAt url } } } }`;

let viewer = null;
export async function login() {
  if (process.env.PDK_LOGIN) return process.env.PDK_LOGIN;
  if (viewer) return viewer;
  const d = await P.graphql('query { viewer { login } }');
  return (viewer = d.viewer.login);
}

/** My open PRs in the given repositories (all of them; paginated). */
export async function myOpenPrs(slugs, me) {
  if (!slugs.length) return [];
  const out = [];
  let after = null;
  const q = `is:pr is:open author:${me} ${slugs.map((s) => `repo:${s}`).join(' ')}`;
  for (let page = 0; page < 20; page++) {
    const d = await P.graphql(`query($q: String!, $after: String) { search(query: $q, type: ISSUE, first: 8, after: $after) {
      pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { ${PR_FIELDS} } } } }`, { q, ...(after ? { after } : {}) });
    out.push(...(d.search.nodes || []).filter((n) => n && n.number));
    if (!d.search.pageInfo.hasNextPage) break;
    after = d.search.pageInfo.endCursor;
  }
  return out;
}

/** One PR, open or not. null when it does not exist (any more). */
export async function fetchPr(slug, number) {
  const [owner, name] = slug.split('/');
  const d = await P.graphql(`query($o: String!, $n: String!, $num: Int!) { repository(owner: $o, name: $n) { pullRequest(number: $num) { ${PR_FIELDS} } } }`,
    { o: owner, n: name, num: Number(number) });
  return d?.repository?.pullRequest || null;
}

/**
 * The PR of mine whose head is this branch (local work that got a PR): an open one, or one closed or merged that was
 * opened after `since` (the work's start), never an old PR that happened to use the same branch name.
 */
export async function prForBranch(slug, branch, me, since = null) {
  const d = await P.graphql(`query($q: String!) { search(query: $q, type: ISSUE, first: 10) { nodes { ... on PullRequest { number headRefName state createdAt } } } }`,
    { q: `is:pr author:${me} repo:${slug} head:${branch}` });
  const hit = (d.search.nodes || []).filter((n) => n?.headRefName === branch && (n.state === 'OPEN' || (since && n.createdAt > since)))
    .sort((a, b) => (a.state === 'OPEN' ? -1 : 0) - (b.state === 'OPEN' ? -1 : 0))[0];
  return hit ? fetchPr(slug, hit.number) : null;
}

/** Repositories where I have open PRs (for "add a repository"). */
export async function reposWithMyPrs(me) {
  const out = await P.ghJson(['search', 'prs', '--author', me, '--state', 'open', '--limit', '300', '--json', 'repository']);
  const by = new Map();
  for (const p of out || []) { const s = p.repository.nameWithOwner; by.set(s, (by.get(s) || 0) + 1); }
  return [...by].map(([slug, n]) => ({ slug, n })).sort((a, b) => b.n - a.n);
}

// --- derivation -----------------------------------------------------------------------------------------------

const DEFAULT_BOTS = ['github-actions', 'codecov', 'sonarcloud', 'dependabot', 'pulsarbot', 'copilot-pull-request-reviewer', 'mergify'];
export function isBot(loginName, ignore = []) {
  if (!loginName) return true;
  const l = loginName.toLowerCase();
  return l.endsWith('[bot]') || DEFAULT_BOTS.includes(l) || ignore.map((x) => x.toLowerCase()).includes(l);
}

const msg = (c) => ({ id: c.id, dbId: c.databaseId, author: c.author?.login || 'ghost', body: c.body || '', at: c.createdAt || c.submittedAt, url: c.url });

/** CI summary of the head commit: rollup state and the failing / pending checks. */
export function checks(pr) {
  const c = pr.commits?.nodes?.[0]?.commit;
  const ctx = c?.statusCheckRollup?.contexts?.nodes || [];
  const list = ctx.map((x) => x.__typename === 'CheckRun'
    ? { name: x.name, state: x.status !== 'COMPLETED' ? 'PENDING' : x.conclusion, url: x.detailsUrl }
    : { name: x.context, state: x.state, url: x.targetUrl });
  const failing = list.filter((x) => ['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(x.state));
  const pending = list.filter((x) => ['PENDING', 'QUEUED', 'IN_PROGRESS', 'EXPECTED', 'WAITING'].includes(x.state));
  return { state: c?.statusCheckRollup?.state || null, failing, pending: pending.length, total: list.length, committedAt: c?.committedDate || null, sha: c?.oid || null };
}

/**
 * The feedback on a PR, each with who has the last word:
 * - needs "answer": a reviewer's word is the last one (an unresolved thread whose last comment is someone else's; a
 *   review body that asks for changes or comments, or a conversation comment, newer than my last conversation comment);
 * - "waiting": my word is the last one in an unresolved thread someone else took part in;
 * - "none": resolved, approved, bots, my own notes, answered.
 */
export function deriveFeedback(pr, me, { ignore = [] } = {}) {
  const mine = (l) => l && l.toLowerCase() === me.toLowerCase();
  const out = [];
  for (const t of pr.reviewThreads?.nodes || []) {
    // The root comment (replies go to it) and the latest ones (who has the last word), also in long threads.
    const nodes = [...(t.root?.nodes || []), ...(t.comments?.nodes || [])].filter((c, i, a) => a.findIndex((x) => x.id === c.id) === i);
    const conv = nodes.map(msg);
    if (!conv.length) continue;
    const last = conv[conv.length - 1];
    const others = conv.some((c) => !mine(c.author) && !isBot(c.author, ignore));
    let needs = 'none';
    if (!t.isResolved && others) needs = mine(last.author) ? 'waiting' : isBot(last.author, ignore) ? 'none' : 'answer';
    // Where the thread points: its line on the PR head; for an outdated one, its original line in the commit it was made on.
    const onHead = t.line != null;
    out.push({ kind: 'thread', gh_id: t.id, first_db_id: conv[0].dbId, path: t.path, line: t.line ?? t.originalLine ?? null, url: conv[0].url,
      start_line: (onHead ? t.startLine : t.originalStartLine) ?? null, side: t.diffSide || null, line_commit: onHead ? null : t.root?.nodes?.[0]?.originalCommit?.oid || null,
      author: conv[0].author, last_author: last.author, last_id: last.id, last_at: last.at, resolved: t.isResolved ? 1 : 0, outdated: t.isOutdated ? 1 : 0,
      review_state: null, conversation: conv, needs });
  }
  // My conversation comments and review bodies answer what came before them: everyone's when they mention nobody,
  // else only the people they @mention (a reply the desk posts mentions whom it answers).
  const mention = (body) => new Set([...String(body || '').matchAll(/(?:^|[^\w`])@([A-Za-z0-9-]+)/g)].map((m) => m[1].toLowerCase()));
  const myConv = [...(pr.comments?.nodes || []).filter((c) => mine(c.author?.login)).map((c) => ({ at: c.createdAt, who: mention(c.body) })),
    ...(pr.reviews?.nodes || []).filter((r) => mine(r.author?.login) && (r.body || '').trim()).map((r) => ({ at: r.submittedAt, who: mention(r.body) }))];
  const answered = (who, at) => myConv.some((m) => m.at > at && (!m.who.size || m.who.has(String(who).toLowerCase())));
  // A reviewer's later review with a body supersedes their earlier one (it says what still stands).
  const latestBody = new Map();
  for (const r of pr.reviews?.nodes || []) if ((r.body || '').trim() && r.submittedAt && r.author?.login) latestBody.set(r.author.login, r.submittedAt > (latestBody.get(r.author.login) || '') ? r.submittedAt : latestBody.get(r.author.login));
  for (const r of pr.reviews?.nodes || []) {
    const who = r.author?.login;
    if (mine(who) || isBot(who, ignore) || !(r.body || '').trim() || !r.submittedAt) continue;
    // Settled by a later approval from the same reviewer, even one without a body.
    const approvedLater = (pr.reviews?.nodes || []).some((x) => x.author?.login === who && x.state === 'APPROVED' && x.submittedAt > r.submittedAt);
    const needs = r.state !== 'APPROVED' && r.state !== 'DISMISSED' && !approvedLater && !answered(who, r.submittedAt) && r.submittedAt === latestBody.get(who) ? 'answer' : 'none';
    out.push({ kind: 'review', gh_id: r.id, first_db_id: r.databaseId, url: r.url, author: who, last_author: who, last_id: r.id, last_at: r.submittedAt,
      resolved: 0, outdated: 0, review_state: r.state, conversation: [msg(r)], needs });
  }
  for (const c of pr.comments?.nodes || []) {
    const who = c.author?.login;
    if (mine(who) || isBot(who, ignore)) continue;
    out.push({ kind: 'comment', gh_id: c.id, first_db_id: c.databaseId, url: c.url, author: who, last_author: who, last_id: c.id, last_at: c.createdAt,
      resolved: 0, outdated: 0, review_state: null, conversation: [msg(c)], needs: answered(who, c.createdAt) ? 'none' : 'answer' });
  }
  return out;
}

/** Facts kept on the item for the board. */
export function prFacts(pr) {
  const c = checks(pr);
  const reviewers = new Map();
  for (const r of pr.latestOpinionatedReviews?.nodes || []) if (r.author?.login) reviewers.set(r.author.login, r.state);
  return {
    additions: pr.additions, deletions: pr.deletions, files: pr.changedFiles, labels: (pr.labels?.nodes || []).map((l) => l.name),
    checks: c, reviewers: [...reviewers].map(([login, state]) => ({ login, state })),
    requested: (pr.reviewRequests?.nodes || []).map((n) => n.requestedReviewer?.login || n.requestedReviewer?.name).filter(Boolean),
    createdAt: pr.createdAt, closedAt: pr.closedAt || null,
  };
}

export function prState(pr) {
  return pr.merged ? 'MERGED' : pr.state;
}
