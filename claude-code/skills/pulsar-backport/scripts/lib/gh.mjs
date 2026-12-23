// GitHub access through the gh CLI. Everything that writes to GitHub goes through this file.
import { spawnSync, execFile } from 'node:child_process';

export const REPO = process.env.BPT_REPO_SLUG || 'apache/pulsar';

export function gh(args, { json = false, allowFail = false, input } = {}) {
  const r = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 28, input });
  if (r.status !== 0) {
    if (allowFail) return null;
    throw new Error(`gh ${args.slice(0, 4).join(' ')} failed: ${(r.stderr || '').trim().slice(0, 1500)}`);
  }
  return json ? JSON.parse(r.stdout || 'null') : r.stdout.trim();
}

/** Labels, body, merge time and author for many PRs, 40 per GraphQL request. */
export function prMeta(prs, repo = REPO) {
  const [owner, name] = repo.split('/');
  const out = new Map();
  for (let i = 0; i < prs.length; i += 40) {
    const chunk = prs.slice(i, i + 40);
    const q = `query{repository(owner:"${owner}",name:"${name}"){${chunk.map((p) =>
      `p${p}:pullRequest(number:${p}){number body mergedAt author{login} labels(first:40){nodes{name}}}`).join(' ')}}}`;
    const res = gh(['api', 'graphql', '-f', `query=${q}`], { json: true, allowFail: true });
    const repoData = res?.data?.repository || {};
    for (const v of Object.values(repoData)) {
      if (!v) continue;
      out.set(v.number, { body: v.body || '', mergedAt: v.mergedAt, author: v.author?.login,
        labels: v.labels.nodes.map((n) => n.name) });
    }
  }
  return out;
}

/** Merged PRs into `base` that carry a label: [{number, title}]. Null when gh fails (a failed search is not "none"). */
export function mergedPrsWithLabel(label, { base = 'master', limit = 1000 } = {}, repo = REPO) {
  const list = gh(['pr', 'list', '-R', repo, '--state', 'merged', '--base', base, '--label', label,
    '--json', 'number,title,baseRefName', '--limit', String(limit)], { json: true, allowFail: true });
  return Array.isArray(list) ? list.filter((p) => !p.baseRefName || p.baseRefName === base).map((p) => ({ number: p.number, title: p.title })) : null;
}

export function editLabels(pr, { add = [], remove = [] }, repo = REPO) {
  const args = ['pr', 'edit', String(pr), '-R', repo];
  for (const l of add) args.push('--add-label', l);
  for (const l of remove) args.push('--remove-label', l);
  if (add.length || remove.length) gh(args);
}

/** Returns the comment URL that gh prints. */
export function comment(pr, body, repo = REPO) {
  return gh(['pr', 'comment', String(pr), '-R', repo, '--body-file', '-'], { input: body });
}

export function closePr(pr, body, repo = REPO) {
  if (body) comment(pr, body, repo);
  gh(['pr', 'close', String(pr), '-R', repo], { allowFail: true });
}

function summarize(checks) {
  const failed = checks.filter((c) => c.bucket === 'fail' || c.bucket === 'cancel');
  const pending = checks.filter((c) => c.bucket === 'pending');
  const state = !checks.length ? 'pending' : failed.length ? (pending.length ? 'failing' : 'failure')
    : pending.length ? 'pending' : 'success';
  return { state, total: checks.length, pending: pending.length,
    failed: failed.map((c) => ({ name: c.name, link: c.link, workflow: c.workflow })) };
}

/**
 * The workflow_dispatch runs of a pushed commit on one branch (a test branch or the release branch), one per workflow:
 * a test branch and the release branch can point at the same commit, and their runs must not mix. `tracked`
 * ({workflow name: run id}) pins the runs seen first, so a later run of the same workflow (dispatched again, or by
 * someone else) never hides their result; a workflow not tracked yet gets its latest run. Null when gh fails: a
 * failed listing is not "no runs".
 */
export function dispatchedRuns(sha, branch, { tracked = {} } = {}, repo = REPO) {
  const args = ['run', 'list', '-R', repo, '--commit', sha, '--event', 'workflow_dispatch', '--json', 'databaseId,name,status,conclusion,url,event,headBranch,createdAt,attempt', '--limit', '100'];
  if (branch) args.push('--branch', branch);
  const list = gh(args, { json: true, allowFail: true });
  if (!Array.isArray(list)) return null;
  const runs = list.filter((r) => !branch || !r.headBranch || r.headBranch === branch);
  const pick = new Map();
  for (const r of runs) {
    if (tracked[r.name] != null) { if (r.databaseId === tracked[r.name]) pick.set(r.name, r); continue; }
    const x = pick.get(r.name); if (!x || String(r.createdAt) > String(x.createdAt)) pick.set(r.name, r);
  }
  // A tracked run missing from the listing makes the listing incomplete: report it as unknown rather than guess.
  if (Object.keys(tracked).some((n) => !pick.has(n))) return null;
  return [...pick.values()];
}

/**
 * CI state of a pushed commit on a branch, from the workflow runs dispatched there (CI never runs in a PR).
 * state 'unknown' when the runs could not be listed; `tracked` maps each workflow to the run that counts.
 */
export function commitChecks(sha, branch, { tracked = {} } = {}, repo = REPO) {
  const runs = dispatchedRuns(sha, branch, { tracked }, repo);
  if (!runs) return { state: 'unknown' };
  const checks = runs.map((r) => ({
    name: r.name, link: r.url, workflow: r.name,
    bucket: r.status !== 'completed' ? 'pending'
      : ['success', 'skipped', 'neutral'].includes(r.conclusion) ? 'pass' : 'fail',
  }));
  return { ...summarize(checks), runs: runs.map((r) => r.databaseId), links: runs.map((r) => ({ name: r.name, url: r.url })),
    tracked: Object.fromEntries(runs.map((r) => [r.name, r.databaseId])),
    details: runs.map((r) => ({ id: r.databaseId, name: r.name, status: r.status, conclusion: r.conclusion, url: r.url, attempt: r.attempt, createdAt: r.createdAt })) };
}

/**
 * The workflow runs of a commit, for reports: [{id, name, status, conclusion, url, event, attempt, createdAt}]. With a
 * branch, only the runs on that branch, the latest per workflow (a test branch and the release branch share commits).
 */
export function workflowRuns(sha, branch = null, repo = REPO) {
  const fields = 'databaseId,name,status,conclusion,url,event,attempt,createdAt,headBranch';
  const base = ['run', 'list', '-R', repo, '--commit', sha, '--limit', '100', ...(branch ? ['--branch', branch] : [])];
  let runs = gh([...base, '--json', fields], { json: true, allowFail: true })
    || gh([...base, '--json', fields.replace(',attempt', '')], { json: true, allowFail: true }) || [];
  if (branch) {
    const latest = new Map();
    for (const r of runs.filter((x) => !x.headBranch || x.headBranch === branch)) { const x = latest.get(r.name); if (!x || String(r.createdAt) > String(x.createdAt)) latest.set(r.name, r); }
    runs = [...latest.values()];
  }
  return runs.map((r) => ({ id: r.databaseId, name: r.name, status: r.status, conclusion: r.conclusion, url: r.url, event: r.event, attempt: r.attempt, createdAt: r.createdAt }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function failedRunIds(sha, branch, { tracked = {} } = {}, repo = REPO) {
  return (dispatchedRuns(sha, branch, { tracked }, repo) || []).filter((r) => r.status === 'completed' && !['success', 'skipped', 'neutral'].includes(r.conclusion)).map((r) => r.databaseId);
}

/** Pulsar CI has no push trigger: a pushed test branch or release branch gets workflow_dispatch runs. */
export function dispatch(workflow, ref, repo = REPO) {
  gh(['workflow', 'run', workflow, '-R', repo, '--ref', ref]);
}

export function rerunFailed(runId, repo = REPO) {
  gh(['run', 'rerun', String(runId), '-R', repo, '--failed']);
}

/**
 * The jobs of a workflow run's latest attempt (read only), without blocking the server: [{name, status, conclusion,
 * startedAt, completedAt, url}].
 */
export function runJobs(runId, repo = REPO) {
  return new Promise((resolve, reject) => {
    execFile('gh', ['api', '--paginate', `repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
      '--jq', '.jobs[] | {name, status, conclusion, startedAt: .started_at, completedAt: .completed_at, url: .html_url}'],
    { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 60_000 }, (err, stdout, stderr) => {
      if (err) { reject(new Error(`gh api runs/${runId}/jobs failed: ${(stderr || err.message).trim().slice(0, 500)}`)); return; }
      resolve(stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    });
  });
}

/** PR author logins ({pr: login}), 80 per GraphQL request, without blocking the caller (read only). */
export async function prAuthors(prs, repo = REPO) {
  const [owner, name] = repo.split('/');
  const out = {};
  for (let i = 0; i < prs.length; i += 80) {
    const q = `query{repository(owner:"${owner}",name:"${name}"){${prs.slice(i, i + 80).map((p) => `p${p}:pullRequest(number:${p}){number author{login}}`).join(' ')}}}`;
    const stdout = await new Promise((resolve) => execFile('gh', ['api', 'graphql', '-f', `query=${q}`], { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 60_000 },
      (err, so) => resolve(err ? null : so)));
    if (!stdout) continue;
    for (const v of Object.values(JSON.parse(stdout)?.data?.repository || {})) if (v?.author?.login) out[v.number] = v.author.login;
  }
  return out;
}
