// Work items that start locally: new work (a topic branch from the latest base, in its own worktree, with Claude
// started on an initial prompt) and existing worktrees registered with the desk. Also the brief every session reads
// and the prompts the UI sends to a session.
import fs from 'node:fs';
import path from 'node:path';
import * as db from './db.mjs';
import * as git from './git.mjs';
import * as G from './github.mjs';
import { storePr, refresh } from './desk.mjs';
import { PDK } from './tmux.mjs';
import * as changes from './changes.mjs';
import * as ci from './ci.mjs';
import * as context from './context.mjs';

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
/** The followed repositories whose checkout is this main checkout (several can share one, e.g. a public and a private repository). */
const reposOfCheckout = (main) => db.repos().filter((r) => r.checkout && real(r.checkout) === real(main));

/**
 * Of the repositories that share a checkout, the one a branch belongs to: the one whose upstream or push remote the
 * branch pushes to or tracks, else one whose remote has the branch, else the first.
 */
export function repoOfBranch(dir, branch, candidates) {
  if (candidates.length < 2 || !branch) return candidates[0] || null;
  const owns = (name) => candidates.filter((r) => name && (r.upstream_remote === name || r.push_remote === name));
  for (const k of ['pushRemote', 'remote']) {
    const hit = owns(git.git(dir, ['config', `branch.${branch}.${k}`]).out);
    if (hit.length === 1) return hit[0];
  }
  const names = [...new Set(candidates.flatMap((r) => [r.push_remote, r.upstream_remote]).filter(Boolean))];
  const has = names.filter((n) => git.git(dir, ['rev-parse', '--verify', '-q', `refs/remotes/${n}/${branch}`]).ok);
  const hit = [...new Set(has.flatMap(owns))];
  return hit.length === 1 ? hit[0] : candidates[0];
}

/** Which followed repository a directory belongs to (its main checkout is the repo's checkout, or a remote matches). */
export function repoOfDir(dir) {
  const main = git.mainCheckout(dir);
  if (!main) throw new Error(`${dir} is not a git working tree`);
  const hits = reposOfCheckout(main);
  if (hits.length) return repoOfBranch(dir, git.git(dir, ['branch', '--show-current']).out, hits);
  const slugs = git.remotes(main).map((r) => r.slug?.toLowerCase());
  const byRemote = db.repos().find((r) => slugs.includes(r.slug.toLowerCase()));
  if (byRemote) return byRemote;
  throw new Error(`${dir} does not belong to a repository on the desk; add it first (Settings)`);
}

export async function newWork({ repo: slug, branch, base, title, prompt, open = true }) {
  const repo = db.repo(slug);
  branch = String(branch || '').trim();
  base = String(base || repo.config.baseBranch || 'master').trim();
  if (db.itemByBranch(slug, branch)) throw new Error(`${branch} is already on the desk`);
  const wt = git.newWorkWorktree(repo, { branch, base });
  const r = db.run(`INSERT INTO items (repo, title, state, branch, base_ref, prompt, worktree, worktree_owned, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    slug, String(title || '').trim() || branch, 'LOCAL', branch, base, prompt || null, wt.path, 1, db.now(), db.now());
  const id = Number(r.lastInsertRowid);
  db.event(id, `New work ${branch} from ${base} (${wt.start.slice(0, 10)}) in ${git.tilde(wt.path)}`);
  refresh(id);
  return { id, worktree: wt.path };
}

/** Register a worktree that exists already (work started outside the desk). Links it to the PR of its branch. */
export async function register({ path: dir, title = null, note = null }) {
  dir = git.expand(String(dir || '').trim());
  if (!dir || !fs.existsSync(dir)) throw new Error(`${dir || 'path'} does not exist`);
  const top = git.git(dir, ['rev-parse', '--show-toplevel']);
  if (!top.ok) throw new Error(`${dir} is not a git working tree`);
  dir = top.out;
  const repo = repoOfDir(dir);
  const branch = git.git(dir, ['branch', '--show-current']).out;
  if (!branch) throw new Error(`${dir} is on a detached HEAD; check out a topic branch first`);
  if (git.BASE_BRANCH.test(branch)) throw new Error(`${dir} is on ${branch}, a base branch; work on a topic branch`);
  const known = db.get('SELECT id FROM items WHERE worktree = ?', dir) || db.itemByBranch(repo.slug, branch);
  if (known) { const k = db.item(known.id); db.update('items', k.id, { worktree: dir, worktree_owned: k.worktree === dir ? k.worktree_owned : 0 }); return { id: k.id, existing: true }; }
  const me = await G.login();
  const pr = await G.prForBranch(repo.slug, branch, me).catch(() => null);
  if (pr) {
    const it = storePr(repo.slug, pr, me);
    db.update('items', it.id, { worktree: dir, worktree_owned: 0, ...(note ? { note } : {}) });
    db.event(it.id, `Registered ${git.tilde(dir)} (branch ${branch}, PR #${pr.number})`);
    return { id: it.id, pr: pr.number };
  }
  const subject = git.git(dir, ['log', '-1', '--format=%s']).out;
  const r = db.run(`INSERT INTO items (repo, title, state, branch, base_ref, worktree, worktree_owned, note, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    repo.slug, String(title || '').trim() || subject || branch, 'LOCAL', branch, repo.config.baseBranch || 'master', dir, 0, note, db.now(), db.now());
  const id = Number(r.lastInsertRowid);
  db.event(id, `Registered local work ${branch} in ${git.tilde(dir)}`);
  refresh(id);
  return { id };
}

/** Worktrees of the followed checkouts that are on a topic branch and not on the desk yet (newest first). */
export function discover() {
  const known = new Set(db.all('SELECT worktree FROM items WHERE worktree IS NOT NULL').map((r) => r.worktree));
  const branches = new Set(db.all('SELECT repo, branch FROM items WHERE branch IS NOT NULL').map((r) => `${r.repo}\t${r.branch}`));
  const out = [];
  for (const repo of db.repos()) {
    if (!repo.checkout || !git.isGit(repo.checkout)) continue;
    const sharing = reposOfCheckout(repo.checkout);
    // Branch prefixes of tool-made worktrees (backport runs) that are not work of mine to track.
    const ignore = repo.config.discoverIgnore || ['bpt/'];
    for (const w of git.worktrees(repo.checkout)) {
      if (!w.branch || w.prunable || w.bare || known.has(w.path) || branches.has(`${repo.slug}\t${w.branch}`) || git.BASE_BRANCH.test(w.branch) || !fs.existsSync(w.path)) continue;
      if (ignore.some((p) => w.branch.startsWith(p))) continue;
      if (sharing.length > 1 && repoOfBranch(w.path, w.branch, sharing)?.slug !== repo.slug) continue;
      const log = git.git(w.path, ['log', '-1', '--format=%cI%x09%s']).out.split('\t');
      const dirty = git.git(w.path, ['status', '--porcelain']).out.split('\n').filter(Boolean).length;
      const conv = git.claudeConversations(w.path, 1)[0];
      out.push({ repo: repo.slug, path: w.path, display: git.tilde(w.path), branch: w.branch, at: log[0] || null, subject: log[1] || '', dirty, claudeAt: conv?.at || null });
    }
  }
  return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

export function forget(id) {
  const it = db.item(id);
  if (it.number && it.state === 'OPEN') throw new Error('an open PR stays on the desk while it is open; park it instead');
  db.run('DELETE FROM feedback WHERE item_id = ?', id);
  db.run('DELETE FROM items WHERE id = ?', id);
  db.event(null, `Forgot ${db.label(it)} (worktree ${it.worktree ? git.tilde(it.worktree) : 'none'} left as is)`);
}

// --- what a session reads ----------------------------------------------------------------------------------------

const ex = (s, n = 400) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

export function feedbackText(id, { ids = null, all = false } = {}) {
  const it = db.item(id);
  const list = db.feedbackOf(id).filter((f) => (ids ? ids.includes(f.id) : all ? true : f.needs !== 'none' || f.reply));
  if (!list.length) return 'No open feedback.\n';
  const out = [];
  for (const f of list) {
    const where = f.kind === 'thread' ? `${f.path}${f.line ? `:${f.line}` : ''}${f.outdated ? ' (outdated)' : ''}${f.resolved ? ' (resolved)' : ''}` : f.kind === 'review' ? `review (${f.review_state})` : 'conversation comment';
    out.push(`## Feedback ${f.id}: ${f.author}, ${where} — ${f.needs === 'answer' ? 'needs my answer' : f.needs === 'waiting' ? 'waiting on the reviewer' : 'no answer needed'}`, f.url || '');
    for (const c of f.conversation) out.push('', `**${c.author}** (${String(c.at || '').slice(0, 16).replace('T', ' ')}):`, String(c.body || '').trim());
    if (f.reply) out.push('', `Reply draft (${f.reply_by}${f.resolve ? ', resolve after posting' : ''}):`, f.reply.trim());
    if (f.assessment?.plan) out.push('', `Planned change: ${f.assessment.plan}`);
    if (f.instructions?.trim()) out.push('', `My instructions for this one: ${f.instructions.trim()}`);
    out.push('');
  }
  return `# Feedback on ${db.label(it)}\n\n${out.join('\n')}`;
}

export function brief(id) {
  const it = db.item(id); const repo = db.repo(it.repo);
  const c = it.facts?.checks || {};
  const lines = [
    `# ${db.label(it)}: ${it.title}`, '',
    `You are the Claude Code session the pr-desk skill opened for this ${it.number ? 'pull request' : 'local work (no PR yet)'}. The user works with you in this tmux window.`, '',
    `- Repository ${it.repo}; main checkout ${repo.checkout} (the user's: never switch its branch).`,
    `- Worktree ${it.worktree}, branch \`${it.branch}\`, base \`${it.base_ref || repo.config.baseBranch || 'master'}\`. Work only here.`,
  ];
  if (it.number) {
    lines.push(`- PR ${it.url} — ${it.state}${it.draft ? ', draft' : ''}; head ${String(it.head_sha || '').slice(0, 10)}; review ${it.review_decision || 'none yet'}; mergeable ${it.mergeable || '?'}; CI ${it.ci || '?'}${(c.failing || []).length ? ` (failing: ${c.failing.map((x) => x.name).join(', ')})` : ''}.`);
    const n = db.get(`SELECT COUNT(*) n FROM feedback WHERE item_id = ? AND gone = 0 AND needs = 'answer'`, id).n;
    lines.push(`- Feedback waiting on an answer: ${n}. Read it with \`node ${PDK} feedback i${id}\`.`);
  } else if (it.prompt) lines.push('', '## The task', '', it.prompt.trim());
  const open = changes.comments(id, { all: false });
  if (open.length) lines.push(`- The user's comments on the local changes not addressed yet: ${open.length} (${open.filter((c) => c.state === 'sent').length} sent to you). Read them with \`node ${PDK} comments i${id}\`; mark each with \`node ${PDK} comment-done <id> --note "…"\` once handled.`);
  if (it.note) lines.push('', `The user's note: ${it.note}`);
  lines.push('', '## Rules', '',
    '- Follow the repository\'s AGENTS.md / CLAUDE.md conventions. Commit with clear messages, one commit per concern.',
    '- Push only when the user asks (the desk\'s Push button is the usual way). Never force-push unless they say so.',
    `- Never post on GitHub yourself (no gh pr comment/review, no gh api writes). Draft each reply to a reviewer with \`node ${PDK} reply <feedback-id> --body-file <file> [--resolve]\`; the user reads, edits and posts them from the desk.`,
    '- Replies are public: short, specific (commit, file:line), friendly; no description of tooling or review pipelines.',
    `- Scratch files go in ${db.itemDir(id)}, never in the worktree.`);
  if (!it.number) lines.push(`- When the work is ready for a PR and the user asks: push the branch to \`${git.git(it.worktree || repo.checkout, ['config', `branch.${it.branch}.pushRemote`]).out || repo.push_remote || 'the fork'}\` and create the PR${it.repo === 'apache/pulsar' ? ' with the pulsar-create-pr skill' : ''}; the desk links it on its next sync.`);
  const own = context.section(it);
  if (own) lines.push('', own);
  return `${lines.join('\n')}\n`;
}

/** The repository's instructions and context for a session prompt (the context command's output is read on demand). */
export function repoNotes(id, { command = false } = {}) {
  return context.section(db.item(id), { command, hint: `node ${PDK} context i${id}` });
}

/** A prompt for the session, from a preset, with the repository's own instructions (the brief has them already). */
export function preset(id, kind, opts = {}) {
  const body = presetText(id, kind, opts);
  if (['new', 'adopted', 'orient'].includes(kind)) return body;
  const own = repoNotes(id);
  return own ? `${body}\n\n${own}` : body;
}

function presetText(id, kind, { ids = [], text = '' } = {}) {
  const it = db.item(id);
  const extra = text?.trim() ? `\n\n${text.trim()}` : '';
  if (kind === 'address') {
    const list = ids.map((x) => db.feedback(x)).filter((f) => f.item_id === it.id);
    if (!list.length) throw new Error('tick the feedback to address first');
    const items = list.map((f) => `- ${f.id}: ${f.author} on ${f.kind === 'thread' ? `${f.path}${f.line ? `:${f.line}` : ''}` : f.kind}: "${ex(f.conversation[f.conversation.length - 1]?.body, 160)}"${f.assessment?.plan ? ` (plan: ${ex(f.assessment.plan, 200)})` : ''}${f.instructions?.trim() ? `\n  My instructions for this one: ${f.instructions.trim().replace(/\n/g, '\n  ')}` : ''}`);
    const mine = text?.trim() ? `\n\nMy instructions:\n${text.trim()}` : '';
    return `Address this review feedback on ${db.label(it)} (read each whole with \`node ${PDK} feedback i${id} --ids ${list.map((f) => f.id).join(',')}\`):\n${items.join('\n')}\n\nMake the changes in this worktree, one commit per concern, and run the closest tests. Then draft a reply for each with \`node ${PDK} reply <id> --body-file <file>\` (add --resolve when the change settles the point); say what changed and where. Don't push and don't post on GitHub: I review the replies and push from the desk.${mine}`;
  }
  if (kind === 'refresh-replies') {
    const list = ids.map((x) => db.feedback(x)).filter((f) => f.item_id === it.id && f.reply?.trim());
    if (!list.length) throw new Error('none of the selected feedback has a reply draft');
    const oldest = list.map((f) => f.reply_at || f.updated_at).sort()[0];
    const items = list.map((f) => `- ${f.id}: ${f.author} on ${f.kind === 'thread' ? `${f.path}${f.line ? `:${f.line}` : ''}` : f.kind}, drafted ${String(f.reply_at || f.updated_at).slice(0, 16).replace('T', ' ')} UTC by ${f.reply_by === 'me' ? 'me' : f.reply_by === 'session' ? 'this session' : 'Claude'}: "${ex(f.reply, 200)}"`);
    const mine = text?.trim() ? `\n\nMy instructions:\n${text.trim()}` : '';
    return `Bring my reply drafts on ${db.label(it)} up to date with the code as it is now. They were written earlier, and commits or uncommitted changes made since may already do what a draft promises, change what it describes, or move the file:line it points at:\n${items.join('\n')}\n\nRead each with its conversation and whole draft: \`node ${PDK} feedback i${id} --ids ${list.map((f) => f.id).join(',')}\`. Check the current code here, \`git status\` and \`git log --since="${oldest}"\`; the PR head on GitHub is ${String(it.head_sha || '').slice(0, 10) || 'not known'} (a commit not pushed yet is pushed before the replies are posted). Rewrite a draft only where it no longer matches: say what changed and where (the commit, file:line), keep the rest of its wording and intent. Save each updated one with \`node ${PDK} reply <id> --body-file <file>\` (a draft I wrote myself stays, and yours shows beside it as a suggestion). Leave an accurate draft alone. Then tell me in a few lines which drafts you changed and which still hold. Don't change code, commit, push or post.${mine}`;
  }
  if (kind === 'ci') return ci.prompt(id, { text });
  if (kind === 'merge') {
    const repo = db.repo(it.repo); const up = repo.upstream_remote || 'origin';
    return `Merge the latest ${up}/${it.base_ref || 'master'} into this branch (git fetch ${up} ${it.base_ref || 'master'} first) and resolve the conflicts, keeping both sides' intent. Build and test the touched modules. Don't push.${extra}`;
  }
  if (kind === 'revisit') return `${changes.prompt(id, ids)}${extra}`;
  if (kind === 'commit') {
    const pr = it.number && it.head_sha ? ` Commits already on the PR (${String(it.head_sha).slice(0, 10)} and its ancestors) are pushed: never rewrite them.` : '';
    return `Commit the uncommitted changes in this worktree. A revision of a commit that is not pushed yet goes into that commit (\`git commit --fixup=<sha>\`, then \`GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash <its parent>\`); anything else is a new commit with a clear message, one per concern.${pr} Run the closest tests first. Don't push: I push from the desk.${extra}`;
  }
  if (kind === 'create-pr') {
    return `This work is ready for a pull request. Check the commits and the diff against the base once more, push the branch, and create the PR${it.repo === 'apache/pulsar' ? ' with the pulsar-create-pr skill' : ''}. Show me the title and description before creating it.${extra}`;
  }
  if (kind === 'new') return `${brief(id)}\n---\n\n${it.prompt || text || 'Read the task above and propose a plan before changing code.'}`;
  if (kind === 'adopted') {
    const where = it.claude_cwd ? ` The PR's worktree is ${it.worktree} (not this directory): work and run git there (\`git -C\` or absolute paths).` : '';
    return `The pr-desk now tracks this work as ${db.label(it)}.${where} Read \`node ${PDK} brief i${id}\` (the PR, its CI, the review feedback waiting on me, the rules for this session), then tell me in a few lines where it stands and what is next.${extra}`;
  }
  if (kind === 'orient') return `Read \`node ${PDK} brief i${id}\` and \`git status\`/\`git log\` here, then tell me in a few lines where this work stands and what is next.${extra}`;
  throw new Error(`unknown preset ${kind}`);
}

export function writeBrief(id) {
  const f = path.join(db.itemDir(id), 'brief.md');
  fs.writeFileSync(f, brief(id));
  return f;
}
