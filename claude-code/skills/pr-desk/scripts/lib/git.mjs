// Local git for the desk: the worktree attached to each item (found, reused or created), its branch status against
// the PR head, and the push the human clicks. Never forces without a lease; never pushes a base branch.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

export function git(cwd, args, { timeout = 120_000, input } = {}) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout, input, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || r.error?.message || '').trim() };
}
function must(cwd, args, what) {
  const r = git(cwd, args);
  if (!r.ok) throw new Error(`${what || `git ${args.join(' ')}`} failed: ${r.err || r.out}`);
  return r.out;
}

export const expand = (p) => (p ? path.resolve(String(p).replace(/^~(?=$|\/)/, os.homedir())) : p);
export const tilde = (p) => (p && p.startsWith(os.homedir()) ? `~${p.slice(os.homedir().length)}` : p);
export const isGit = (p) => !!p && fs.existsSync(p) && git(p, ['rev-parse', '--git-dir']).ok;

/** owner/name from a GitHub remote URL. */
export function slugOfUrl(url) {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(url || ''));
  return m ? `${m[1]}/${m[2]}` : null;
}
export function remotes(checkout) {
  // The configured URLs, not `git remote -v`: that one shows them after url.<x>.insteadOf rewriting.
  const r = git(checkout, ['config', '--get-regexp', '^remote\\..*\\.url$']);
  const seen = new Map();
  for (const line of r.out.split('\n')) {
    const m = /^remote\.(.+)\.url\s+(\S+)$/.exec(line);
    if (m && !seen.has(m[1])) seen.set(m[1], { name: m[1], url: m[2], slug: slugOfUrl(m[2]) });
  }
  return [...seen.values()];
}
export const remoteFor = (checkout, slug) => remotes(checkout).find((r) => r.slug?.toLowerCase() === String(slug).toLowerCase())?.name || null;

/** The main checkout a worktree belongs to (its common git dir's parent). */
export function mainCheckout(dir) {
  const common = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common.ok) return null;
  return path.basename(common.out) === '.git' ? path.dirname(common.out) : common.out;
}

export function worktrees(checkout) {
  const r = git(checkout, ['worktree', 'list', '--porcelain']);
  const out = []; let cur = null;
  for (const line of r.out.split('\n')) {
    if (line.startsWith('worktree ')) { cur = { path: line.slice(9) }; out.push(cur); continue; }
    if (!cur) continue;
    if (line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (line === 'detached') cur.detached = true;
    else if (line.startsWith('locked')) cur.locked = true;
    else if (line.startsWith('prunable')) cur.prunable = true;
    else if (line === 'bare') cur.bare = true;
  }
  return out;
}

export const BASE_BRANCH = /^(master|main|trunk|develop|branch-\d[\w.-]*|release-.*)$/;
export function checkBranchName(checkout, name) {
  if (!name || !git(checkout, ['check-ref-format', '--branch', name]).ok) throw new Error(`"${name}" is not a valid branch name`);
  if (BASE_BRANCH.test(name)) throw new Error(`"${name}" looks like a base branch; pick a topic branch name`);
}
export const slugify = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'work';

export function worktreeRoot(repo) {
  return expand(repo.config?.worktreeRoot) || path.join(repo.checkout, '.claude', 'worktrees');
}
function freePath(root, name) {
  let p = path.join(root, name); let i = 2;
  while (fs.existsSync(p)) p = path.join(root, `${name}-${i++}`);
  return p;
}
const hasCommit = (cwd, sha) => !!sha && git(cwd, ['cat-file', '-e', `${sha}^{commit}`]).ok;

const isClaudeWorktree = (p) => /\/\.claude\/worktrees\//.test(p);

/**
 * An existing worktree for a PR, best match first: one that has the PR branch checked out; one whose branch tracks or
 * pushes to the PR branch (pushed as HEAD:<branch> from a differently named branch); one whose HEAD is the PR head or
 * is ahead of it (detached, or another branch name). Claude Code's worktrees (.claude/worktrees) win ties.
 * Returns {path, branch, why} or null.
 */
export function findPrWorktree(checkout, it) {
  if (!isGit(checkout) || !it.branch) return null;
  const all = worktrees(checkout).filter((w) => !w.prunable && !w.bare && fs.existsSync(w.path) && path.resolve(w.path) !== path.resolve(checkout));
  const rank = (list) => list.sort((a, b) => Number(isClaudeWorktree(b.path)) - Number(isClaudeWorktree(a.path)))[0];
  const same = rank(all.filter((w) => w.branch === it.branch));
  if (same) return { path: same.path, branch: same.branch, why: `has ${it.branch} checked out` };
  const tracking = new Map();
  for (const l of git(checkout, ['for-each-ref', '--format=%(refname:short)\t%(upstream:short)\t%(push:short)', 'refs/heads']).out.split('\n')) {
    const [b, up, push] = l.split('\t');
    if ([up, push].some((r) => r && r.slice(r.indexOf('/') + 1) === it.branch)) tracking.set(b, true);
  }
  const tracks = rank(all.filter((w) => w.branch && tracking.has(w.branch) && !BASE_BRANCH.test(w.branch)));
  if (tracks) return { path: tracks.path, branch: tracks.branch, why: `its branch ${tracks.branch} tracks ${it.branch}` };
  if (!it.head_sha) return null;
  const atHead = rank(all.filter((w) => w.head === it.head_sha && !(w.branch && BASE_BRANCH.test(w.branch))));
  if (atHead) return { path: atHead.path, branch: atHead.branch || null, why: 'it is at the PR head' };
  // Not a worktree merely descending from the PR head: a stacked PR's branch does too, and pushing it would put the
  // child's commits into this PR.
  return null;
}

/**
 * The worktree for a PR: the one it is recorded with; else an existing worktree for it (findPrWorktree); else a new
 * one at <worktreeRoot>/<branch> on the local branch (created from the PR head when missing, tracking the remote the
 * head lives in). Returns {path, created, note}.
 */
export function ensurePrWorktree(repo, it) {
  if (it.worktree && fs.existsSync(it.worktree)) return { path: it.worktree, created: false };
  const co = repo.checkout;
  if (!isGit(co)) throw new Error(`no local checkout for ${repo.slug}; set it in Settings`);
  if (!it.branch) throw new Error('the PR has no head branch name');
  const existing = findPrWorktree(co, it);
  if (existing) return { path: existing.path, created: false, note: `reused ${tilde(existing.path)}: ${existing.why}` };
  if (git(co, ['branch', '--show-current']).out === it.branch) {
    throw new Error(`${it.branch} is checked out in the main checkout ${tilde(co)}; switch it to another branch there (git can have a branch in one worktree only), then try again`);
  }
  const headRemote = remoteFor(co, it.head_repo || repo.slug);
  const notes = [];
  if (headRemote) {
    const f = git(co, ['fetch', '--no-tags', headRemote, `+refs/heads/${it.branch}:refs/remotes/${headRemote}/${it.branch}`]);
    if (!f.ok) notes.push(`fetch ${headRemote}/${it.branch} failed: ${f.err.split('\n')[0]}`);
  } else {
    const up = repo.upstream_remote || remoteFor(co, repo.slug) || 'origin';
    const f = git(co, ['fetch', '--no-tags', up, `+pull/${it.number}/head:refs/pr-desk/${it.number}/head`]);
    if (!f.ok) throw new Error(`no remote for ${it.head_repo} in ${co}, and fetching pull/${it.number}/head failed: ${f.err}`);
    notes.push(`no remote for ${it.head_repo}: add one (git remote add <name> https://github.com/${it.head_repo}) to push from the desk`);
  }
  const root = worktreeRoot(repo); fs.mkdirSync(root, { recursive: true });
  const wt = freePath(root, slugify(it.branch));
  const local = git(co, ['rev-parse', '--verify', '--quiet', `refs/heads/${it.branch}`]);
  if (local.ok) {
    must(co, ['worktree', 'add', wt, it.branch], 'git worktree add');
    // The local branch may lag behind the PR (pushed from elsewhere): fast-forward it when that is all it takes.
    if (it.head_sha && local.out !== it.head_sha && hasCommit(wt, it.head_sha)) {
      if (git(wt, ['merge-base', '--is-ancestor', 'HEAD', it.head_sha]).ok) { must(wt, ['merge', '--ff-only', it.head_sha]); notes.push(`fast-forwarded local ${it.branch} to the PR head`); }
      else if (!git(wt, ['merge-base', '--is-ancestor', it.head_sha, 'HEAD']).ok) notes.push(`local ${it.branch} and the PR head have diverged; left as is`);
    }
  } else {
    const start = it.head_sha && hasCommit(co, it.head_sha) ? it.head_sha : headRemote ? `${headRemote}/${it.branch}` : `refs/pr-desk/${it.number}/head`;
    must(co, ['worktree', 'add', '-b', it.branch, wt, start], 'git worktree add');
    if (headRemote) git(wt, ['branch', `--set-upstream-to=${headRemote}/${it.branch}`]);
  }
  return { path: wt, created: true, note: notes.join('; ') || null };
}

/** A new topic branch from the freshly fetched upstream base, in a new worktree. */
export function newWorkWorktree(repo, { branch, base }) {
  const co = repo.checkout;
  if (!isGit(co)) throw new Error(`no local checkout for ${repo.slug}; set it in Settings`);
  checkBranchName(co, branch);
  if (git(co, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok) throw new Error(`branch ${branch} already exists; register its worktree instead`);
  const up = repo.upstream_remote || remoteFor(co, repo.slug);
  if (!up) throw new Error(`no remote for ${repo.slug} in ${co}`);
  must(co, ['fetch', '--no-tags', up, `+refs/heads/${base}:refs/remotes/${up}/${base}`], `fetch ${up}/${base}`);
  const root = worktreeRoot(repo); fs.mkdirSync(root, { recursive: true });
  const wt = freePath(root, slugify(branch));
  must(co, ['worktree', 'add', '--no-track', '-b', branch, wt, `${up}/${base}`], 'git worktree add');
  const push = repo.push_remote || up;
  git(wt, ['config', `branch.${branch}.pushRemote`, push]);
  return { path: wt, start: git(wt, ['rev-parse', 'HEAD']).out };
}

/** Branch, cleanliness and position of a worktree relative to the PR head and the base branch. */
export function status(repo, it) {
  const wt = it.worktree;
  if (!wt) return { exists: false };
  if (!fs.existsSync(wt)) return { exists: false, missing: true, path: wt };
  const branch = git(wt, ['branch', '--show-current']).out || null;
  const head = git(wt, ['rev-parse', 'HEAD']).out;
  const dirty = git(wt, ['status', '--porcelain']).out.split('\n').filter(Boolean);
  const s = { exists: true, path: wt, branch, head, dirty: dirty.slice(0, 40), dirtyCount: dirty.length, wrongBranch: !!(it.branch && branch && branch !== it.branch) };
  if (it.head_sha) {
    s.prHead = it.head_sha;
    if (head === it.head_sha) { s.ahead = 0; s.behind = 0; } else if (hasCommit(wt, it.head_sha)) {
      const c = git(wt, ['rev-list', '--left-right', '--count', `${it.head_sha}...HEAD`]).out.split(/\s+/).map(Number);
      s.behind = c[0]; s.ahead = c[1];
    } else s.unknown = 'the PR head is not in the local repository (fetch to compare)';
  } else {
    const u = git(wt, ['rev-list', '--left-right', '--count', '@{push}...HEAD']);
    if (u.ok) { const c = u.out.split(/\s+/).map(Number); s.behind = c[0]; s.ahead = c[1]; s.pushed = true; } else s.pushed = false;
  }
  const up = repo.upstream_remote || remoteFor(repo.checkout, repo.slug);
  const base = it.base_ref || repo.config?.baseBranch || 'master';
  if (up && git(wt, ['rev-parse', '--verify', '--quiet', `${up}/${base}`]).ok) {
    s.baseRef = `${up}/${base}`;
    s.behindBase = Number(git(wt, ['rev-list', '--count', `HEAD..${up}/${base}`]).out) || 0;
    s.commits = git(wt, ['log', '--format=%H%x09%cr%x09%s', '-n', '40', `${up}/${base}..HEAD`]).out.split('\n').filter(Boolean)
      .map((l) => { const [sha, when, ...subj] = l.split('\t'); return { sha, when, subject: subj.join('\t') }; });
    // Of the commits to push, those already on the base (brought in by merging it) are not new work.
    if (s.ahead > 0) {
      const own = git(wt, ['rev-list', '--count', 'HEAD', `^${s.baseRef}`, ...(it.head_sha && !s.unknown ? [`^${it.head_sha}`] : s.pushed ? ['^@{push}'] : [])]);
      if (own.ok) s.aheadFromBase = Math.max(0, s.ahead - Number(own.out));
    }
  }
  return s;
}

/** Commit everything in the worktree (tracked changes and untracked files, as `git add -A`); returns the new HEAD. */
export function commitAll(wt, message) {
  if (!String(message || '').trim()) throw new Error('a commit message is needed');
  must(wt, ['add', '-A'], 'git add -A');
  must(wt, ['commit', '-q', '-m', String(message).trim()], 'git commit');
  return must(wt, ['rev-parse', 'HEAD']);
}

/** Where a push of this item goes: the remote holding the PR head, else the branch's push remote. */
export function pushTarget(repo, it) {
  // Remote names are resolved in the worktree itself: a registered worktree may belong to another clone, where the
  // same name points elsewhere.
  const wt = it.worktree;
  if (it.head_repo) {
    const r = remoteFor(wt, it.head_repo);
    if (!r) throw new Error(`no remote for ${it.head_repo} in ${tilde(wt)}; add one to push from the desk`);
    return r;
  }
  const r = git(wt, ['config', `branch.${it.branch}.pushRemote`]).out || repo.push_remote;
  // Never the upstream repository by default: new branches go to my fork.
  if (!r) throw new Error(`no push remote (your fork) is set for ${repo.slug}; choose it in Settings`);
  return r;
}

/** The repository a push to `remote` from `cwd` really goes to (its pushurl wins over url); null when not on GitHub. */
export function pushSlug(cwd, remote) {
  const url = git(cwd, ['config', '--get', `remote.${remote}.pushurl`]).out || git(cwd, ['config', '--get', `remote.${remote}.url`]).out;
  return slugOfUrl(url);
}

/**
 * Push the worktree's branch. Plain fast-forward by default; force only with a lease on the PR head the desk knows.
 */
export function push(repo, it, { force = false } = {}) {
  const st = status(repo, it);
  if (!st.exists) throw new Error('no worktree to push from');
  if (!st.branch && !it.number) throw new Error('the worktree is on a detached HEAD');
  // The PR branch is the destination, also from a worktree that has it under another name (or detached at it).
  const dest = it.branch || st.branch;
  if ([st.branch, dest].some((b) => b && (BASE_BRANCH.test(b) || b === it.base_ref))) throw new Error(`refusing to push to or from a base branch (${st.branch || 'HEAD'} → ${dest})`);
  const remote = pushTarget(repo, it);
  const goes = pushSlug(it.worktree, remote);
  const want = it.head_repo || (repo.push_remote && remote === repo.push_remote ? slugOfUrl(remotes(repo.checkout).find((r) => r.name === remote)?.url) : null);
  if (goes && want && goes.toLowerCase() !== want.toLowerCase()) throw new Error(`refusing to push: ${remote} pushes to ${goes}, but the branch lives in ${want}`);
  // A worktree under another branch name must be pushing to this PR branch, not to a branch of its own (a stacked PR).
  if (it.number && st.branch && st.branch !== dest) {
    const own = git(it.worktree, ['for-each-ref', '--format=%(upstream:short)\t%(push:short)', `refs/heads/${st.branch}`]).out.split('\t').filter(Boolean);
    if (own.length && !own.some((r) => r.slice(r.indexOf('/') + 1) === dest)) throw new Error(`the worktree's branch ${st.branch} tracks ${own[0]}, not ${dest}; push it from its own PR`);
  }
  const args = ['push'];
  if (!it.number && st.branch) args.push('-u');
  if (force) {
    if (!it.head_sha) throw new Error('force push needs a known remote head to lease against');
    args.push(`--force-with-lease=refs/heads/${dest}:${it.head_sha}`);
  }
  args.push(remote, `HEAD:refs/heads/${dest}`);
  const r = git(it.worktree, args, { timeout: 300_000 });
  if (!r.ok) {
    const rejected = /non-fast-forward|fetch first|rejected|stale info/.test(r.err);
    throw Object.assign(new Error(`git push failed: ${r.err.split('\n').slice(-4).join(' ')}`), { code: rejected ? 'REJECTED' : null });
  }
  return { remote, branch: dest, sha: st.head, output: r.err };
}

/** Bring the worktree's branch up to the PR head when it only lags behind (pushed from elsewhere): fetch, fast-forward. */
export function pullPr(repo, it) {
  const st = status(repo, it);
  if (!st.exists) throw new Error('no worktree');
  if (st.branch && BASE_BRANCH.test(st.branch)) throw new Error(`the worktree is on the base branch ${st.branch}`);
  if (!it.head_sha) throw new Error('no PR head known');
  if (st.head === it.head_sha) return { already: true };
  const remote = remoteFor(repo.checkout, it.head_repo || repo.slug);
  if (remote) git(it.worktree, ['fetch', '--no-tags', remote, `+refs/heads/${it.branch}:refs/remotes/${remote}/${it.branch}`]);
  else git(repo.checkout, ['fetch', '--no-tags', repo.upstream_remote || 'origin', `+pull/${it.number}/head:refs/pr-desk/${it.number}/head`]);
  if (!hasCommit(it.worktree, it.head_sha)) throw new Error('could not fetch the PR head');
  if (!git(it.worktree, ['merge-base', '--is-ancestor', 'HEAD', it.head_sha]).ok) throw new Error('the local branch has commits the PR does not have: push them, or rebase in the shell');
  must(it.worktree, ['merge', '--ff-only', it.head_sha], 'git merge --ff-only');
  return { from: st.head, to: it.head_sha };
}

/** Remove a worktree the desk created, only when it is clean (never forced). */
export function removeWorktree(repo, it) {
  if (!it.worktree || !fs.existsSync(it.worktree)) return { removed: false, why: 'no worktree' };
  const r = git(repo.checkout, ['worktree', 'remove', it.worktree]);
  if (!r.ok) throw new Error(`git worktree remove refused: ${r.err}`);
  return { removed: true };
}

/** Claude Code's project directory for a working directory (where its conversations are stored). */
export function claudeProjectDir(cwd) {
  const cfg = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(cfg, 'projects', path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-'));
}
/** The most recent conversations Claude Code has for a directory: [{id, at, title}]. */
export function claudeConversations(cwd, limit = 5) {
  const d = claudeProjectDir(cwd);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter((f) => f.endsWith('.jsonl')).map((f) => ({ id: f.slice(0, -6), at: fs.statSync(path.join(d, f)).mtime.toISOString() }))
    .sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
}
/**
 * The earlier Claude conversation of a worktree, to resume when the desk attaches to it: the latest one started in
 * the worktree itself; else, for a worktree a subagent made (.claude/worktrees/agent-<id>), the conversation that
 * spawned the agent (its transcript has the agent's work and report), resumed in its own directory.
 * Returns {id, cwd, at, why} or null.
 */
export function previousConversation(wt) {
  const own = claudeConversations(wt, 1)[0];
  if (own) return { id: own.id, cwd: wt, at: own.at, why: 'the latest conversation in the worktree' };
  const m = /^agent-([0-9a-f]+)$/.exec(path.basename(wt));
  if (!m) return null;
  const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  if (!fs.existsSync(root)) return null;
  const want = path.resolve(wt);
  for (const proj of fs.readdirSync(root)) {
    const pd = path.join(root, proj);
    let sessions; try { sessions = fs.readdirSync(pd, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { continue; }
    for (const sd of sessions) {
      const meta = path.join(pd, sd.name, 'subagents', `agent-${m[1]}.meta.json`);
      if (!fs.existsSync(meta)) continue;
      let info; try { info = JSON.parse(fs.readFileSync(meta, 'utf8')); } catch { continue; }
      if (info.worktreePath && path.resolve(info.worktreePath) !== want) continue;
      const transcript = path.join(pd, `${sd.name}.jsonl`);
      if (!fs.existsSync(transcript)) continue;
      const cwd = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(fs.readFileSync(transcript, 'utf8').slice(0, 200_000))?.[1];
      if (!cwd || !fs.existsSync(JSON.parse(`"${cwd}"`))) continue;
      return { id: sd.name, cwd: JSON.parse(`"${cwd}"`), at: fs.statSync(transcript).mtime.toISOString(),
        why: `the conversation whose subagent made this worktree${info.description ? ` ("${info.description}")` : ''}` };
    }
  }
  return null;
}

/**
 * Claude Code's records of its running sessions (sessions/<pid>.json): pid → {id, cwd, title, tmux}. They name the
 * conversation a process has open now, however it was started (--continue) and after /clear or /resume. Records of
 * processes that are gone are left out.
 */
export function claudeRunning() {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');
  const out = new Map();
  let files = []; try { files = fs.readdirSync(dir); } catch { return out; }
  for (const f of files) {
    const m = /^(\d+)\.json$/.exec(f); if (!m) continue;
    try {
      process.kill(Number(m[1]), 0);
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (j.sessionId) out.set(m[1], { id: j.sessionId, cwd: j.cwd || null, title: j.name || null, tmux: j.tmux || null });
    } catch { /* gone, or half written */ }
  }
  return out;
}
export function claudeSessionExists(id) {
  if (!id) return false;
  const cfg = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const root = path.join(cfg, 'projects');
  if (!fs.existsSync(root)) return false;
  return fs.readdirSync(root).some((d) => fs.existsSync(path.join(root, d, `${id}.jsonl`)));
}
