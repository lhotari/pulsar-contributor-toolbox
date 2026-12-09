// Local changes of an item before they are committed and pushed: the diff of its worktree (unpushed commits,
// uncommitted and untracked files) against the PR head, the human's comments on its lines, and the prompt that sends
// them to the item's Claude session, which revises the changes and marks each comment done with a note.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as db from './db.mjs';
import * as git from './git.mjs';
import { parseDiff } from './prt.mjs';
import { PDK } from './tmux.mjs';

export const SCOPES = {
  local: 'Not pushed yet',
  uncommitted: 'Uncommitted only',
  base: 'Whole branch vs base',
};
const MAX_UNTRACKED = 100;
const MAX_UNTRACKED_BYTES = 512 * 1024;
const MAX_LINES = 40_000;

const hasCommit = (cwd, sha) => !!sha && git.git(cwd, ['cat-file', '-e', `${sha}^{commit}`]).ok;
const DIFF = ['-c', 'core.quotepath=off', 'diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/'];

/** The commit a scope's diff starts from: {sha, label} or {error}. */
export function diffBase(repo, it, scope) {
  const wt = it.worktree;
  if (scope === 'uncommitted') return { sha: git.git(wt, ['rev-parse', 'HEAD']).out, label: 'HEAD' };
  const up = repo.upstream_remote || git.remoteFor(repo.checkout, repo.slug);
  const baseBranch = it.base_ref || repo.config?.baseBranch || 'master';
  const mergeBase = () => {
    const ref = up ? `${up}/${baseBranch}` : baseBranch;
    const mb = git.git(wt, ['merge-base', 'HEAD', ref]);
    return mb.ok ? { sha: mb.out, label: `the merge base with ${ref}` } : { error: `no merge base with ${ref} (fetch it first)` };
  };
  if (scope === 'base') return mergeBase();
  if (it.number) {
    if (hasCommit(wt, it.head_sha)) return { sha: it.head_sha, label: `the PR head ${it.head_sha.slice(0, 10)}` };
    return { error: 'the PR head is not in the local repository (fetch to compare)' };
  }
  const pushed = git.git(wt, ['rev-parse', '--verify', '--quiet', '@{push}']);
  if (pushed.ok) return { sha: pushed.out, label: 'the pushed branch' };
  const mb = mergeBase();
  return mb.error ? mb : { ...mb, label: `${mb.label} (nothing pushed yet)` };
}

/**
 * The diff of the worktree (working tree, so uncommitted changes count) against the scope's base, with untracked
 * files as added ones. Line numbers on the RIGHT side are the worktree's own.
 */
export function localDiff(repo, it, scope = 'local') {
  if (!SCOPES[scope]) throw new Error(`unknown scope ${scope}`);
  const wt = it.worktree;
  if (!wt || !fs.existsSync(wt)) throw new Error('the item has no worktree');
  const base = diffBase(repo, it, scope);
  const head = git.git(wt, ['rev-parse', 'HEAD']).out;
  const out = { scope, scopes: SCOPES, head, branch: git.git(wt, ['branch', '--show-current']).out || null, files: [] };
  if (base.error) return { ...out, error: base.error };
  Object.assign(out, { base: base.sha, baseLabel: base.label });
  const d = git.git(wt, [...DIFF, '-M', base.sha, '--']);
  if (!d.ok && d.err) throw new Error(`git diff failed: ${d.err}`);
  let text = d.out;
  const untracked = git.git(wt, ['ls-files', '--others', '--exclude-standard', '-z']).out.split('\0').filter(Boolean);
  const skipped = [];
  for (const f of untracked.slice(0, MAX_UNTRACKED)) {
    const p = path.join(wt, f);
    let st; try { st = fs.statSync(p); } catch { continue; }
    if (!st.isFile()) continue;
    if (st.size > MAX_UNTRACKED_BYTES) { skipped.push(f); continue; }
    // Exits 1 when the files differ, which they do: the output is what counts.
    const u = git.git(wt, [...DIFF, '--no-index', '--', '/dev/null', f]);
    if (u.out) text += `\n${u.out}`;
  }
  const untrackedSet = new Set(untracked);
  let total = 0;
  for (const f of parseDiff(text).values()) {
    const n = f.hunks.reduce((s, h) => s + h.lines.length, 0);
    const over = total + n > MAX_LINES;
    out.files.push({ path: f.path, oldPath: f.oldPath, status: f.status, binary: f.binary, untracked: untrackedSet.has(f.path), lines: n,
      hunks: over ? [] : f.hunks, truncated: over });
    if (!over) total += n;
  }
  out.files.sort((a, b) => a.path.localeCompare(b.path));
  out.skipped = [...skipped, ...untracked.slice(MAX_UNTRACKED)];
  out.commits = base.sha === head ? [] : git.git(wt, ['log', '--format=%H%x09%cr%x09%s', '-n', '50', `${base.sha}..HEAD`]).out.split('\n').filter(Boolean)
    .map((l) => { const [sha, when, ...subj] = l.split('\t'); return { sha, when, subject: subj.join('\t') }; });
  out.dirty = git.git(wt, ['status', '--porcelain']).out.split('\n').filter(Boolean).length;
  if (it.number && hasCommit(wt, it.head_sha)) out.behindPr = Number(git.git(wt, ['rev-list', '--count', `HEAD..${it.head_sha}`]).out) || 0;
  return out;
}

// --- comments -----------------------------------------------------------------------------------------------------

export function comment(id) {
  const c = db.get('SELECT * FROM change_comments WHERE id = ?', Number(id));
  if (!c) throw new Error(`no comment ${id}`);
  return c;
}
export const comments = (itemId, { all = true } = {}) =>
  db.all(`SELECT * FROM change_comments WHERE item_id = ? ${all ? '' : `AND state != 'done'`} ORDER BY path, COALESCE(line, 0), id`, Number(itemId));

/** Create (no id) or edit a comment. An edited comment that was sent or done is a draft again. */
export function save(a) {
  const body = String(a.body ?? '').trim();
  if (!body) throw new Error('the comment is empty');
  if (a.cid) {
    const c = comment(a.cid);
    db.update('change_comments', c.id, { body, state: 'draft', note: c.state === 'draft' ? c.note : null, updated_at: db.now() });
    return comment(c.id);
  }
  const it = db.item(a.id);
  if (!a.path) throw new Error('a comment needs a file');
  const line = a.line == null || a.line === '' ? null : Number(a.line);
  const start = a.start_line == null || a.start_line === '' || Number(a.start_line) === line ? null : Number(a.start_line);
  const r = db.run(`INSERT INTO change_comments (item_id, path, side, line, start_line, code, body, scope, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    it.id, String(a.path), a.side === 'LEFT' ? 'LEFT' : 'RIGHT', line, start, a.code ? String(a.code).slice(0, 8000) : null, body, a.scope || null, db.now(), db.now());
  return comment(Number(r.lastInsertRowid));
}
export function remove(cid) { db.run('DELETE FROM change_comments WHERE id = ?', Number(cid)); }
export function clearDone(itemId) { return Number(db.run(`DELETE FROM change_comments WHERE item_id = ? AND state = 'done'`, Number(itemId)).changes); }
export function reopen(cid) { db.update('change_comments', cid, { state: 'draft', note: null, done_at: null, updated_at: db.now() }); return comment(cid); }

export function markSent(ids) {
  for (const id of ids) db.run(`UPDATE change_comments SET state = 'sent', sent_at = ?, updated_at = ? WHERE id = ? AND state != 'done'`, db.now(), db.now(), Number(id));
}
/** The session marks a comment addressed, with what it changed or its answer. */
export function done(cid, note) {
  const c = comment(cid);
  db.update('change_comments', c.id, { state: 'done', note: note ? String(note).trim() : null, done_at: db.now(), updated_at: db.now() });
  db.event(c.item_id, `Claude addressed your comment on ${where(c)}${note ? `: ${String(note).trim().slice(0, 200)}` : ''}`);
  return comment(c.id);
}

export const where = (c) => `${c.path}${c.line ? `:${c.start_line ? `${c.start_line}-` : ''}${c.line}` : ''}${c.side === 'LEFT' ? ' (removed lines)' : ''}`;

/** The prompt that sends comments to the item's session. */
export function prompt(itemId, ids) {
  const it = db.item(itemId);
  const list = (ids?.length ? ids.map(comment) : comments(itemId).filter((c) => c.state === 'draft')).filter((c) => c.item_id === it.id);
  if (!list.length) throw new Error('no comments to send: write one on the diff first');
  const repo = db.repo(it.repo);
  const scope = list[0].scope || 'local';
  const base = (() => { try { return diffBase(repo, it, scope); } catch { return {}; } })();
  const parts = list.map((c) => [
    `### Comment ${c.id}: ${where(c)}`,
    c.code ? `\`\`\`diff\n${c.code.replace(/```/g, '`​``')}\n\`\`\`` : null,
    c.body,
  ].filter(Boolean).join('\n\n'));
  return [
    `I reviewed the local changes in this worktree (${it.worktree}) — the diff against ${base.label || 'the PR head'}, uncommitted changes included — and have ${list.length} comment${list.length > 1 ? 's' : ''}. Line numbers are the worktree's current lines; for removed lines, the line in ${base.label || 'the PR head'}.`,
    '',
    parts.join('\n\n'),
    '',
    'Revise the changes to address each comment. Edit the files here and leave your revisions uncommitted: don\'t commit, amend or push, because I review them again in the desk\'s diff view first. When a comment needs no change or asks a question, answer it in the note instead of changing code.',
    `After each one, run \`node ${PDK} comment-done <id> --note "<what you changed, or your answer>"\` (or \`--note-file <file>\` for a longer note). Finally, summarise in a few lines.`,
  ].join('\n');
}

export function commentsText(itemId, { all = false } = {}) {
  const list = comments(itemId, { all });
  if (!list.length) return 'No comments on the local changes.\n';
  return list.map((c) => [`## Comment ${c.id} (${c.state}): ${where(c)}`, c.code ? `\`\`\`diff\n${c.code}\n\`\`\`` : null, c.body, c.note ? `Note: ${c.note}` : null].filter(Boolean).join('\n\n')).join('\n\n') + '\n';
}

// --- the code a review thread is about ------------------------------------------------------------------------------

/** A file's content at a commit, untrimmed (git.git trims, which would eat the first line's indentation). */
function showFile(cwd, sha, file) {
  const r = spawnSync('git', ['-C', cwd, 'show', `${sha}:${file}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

/**
 * For each review thread of the item, the lines it is about with `ctx` lines around them, read in the worktree's
 * repository at the commit the reviewer commented on (the PR head; for an outdated thread the commit it was made on;
 * for a comment on removed lines the base), and where those lines are in the worktree now.
 * {feedbackId: {path, start, end, from, lines: [{no, text}], local: {at} | {changed} | {missing}}}
 */
export function threadSnippets(repo, it, { ctx = 20 } = {}) {
  const wt = it.worktree;
  if (!wt || !fs.existsSync(wt)) return {};
  const up = repo.upstream_remote || git.remoteFor(repo.checkout, repo.slug);
  const baseRef = up ? `${up}/${it.base_ref || repo.config?.baseBranch || 'master'}` : null;
  const out = {};
  for (const f of db.feedbackOf(it.id)) {
    if (f.kind !== 'thread' || !f.path || !f.line) continue;
    let sha = f.line_commit || it.head_sha; let text = null; let from = null;
    if (sha && hasCommit(wt, sha)) {
      let label = f.line_commit ? `commit ${sha.slice(0, 10)}, where the now outdated thread was made` : `the PR head ${sha.slice(0, 10)}`;
      if (f.side === 'LEFT' && baseRef) {
        const mb = git.git(wt, ['merge-base', sha, baseRef]);
        if (mb.ok) { sha = mb.out; label = `the base ${sha.slice(0, 10)} (a comment on removed lines)`; }
      }
      text = showFile(wt, sha, f.path); from = label;
    }
    let local = null;
    try { local = fs.readFileSync(path.join(wt, f.path), 'utf8'); } catch { /* deleted or moved locally */ }
    if (text == null) { if (local == null) continue; text = local; from = 'the worktree (the commit commented on is not in the local repository)'; }
    const all = text.split('\n');
    if (f.line > all.length) continue;
    const end = f.line; const start = Math.max(1, Math.min(f.start_line || end, end));
    const lo = Math.max(1, start - ctx); const hi = Math.min(all.length, end + ctx);
    const want = all.slice(start - 1, end);
    let where;
    if (local == null) where = { missing: true };
    else {
      const w = local.split('\n');
      const matchAt = (i) => want.every((l, k) => w[i + k] === l);
      if (matchAt(start - 1)) where = { at: start };
      else {
        // The nearest place the same lines are now (they move when lines are added or removed above).
        let best = -1;
        for (let i = 0; i + want.length <= w.length; i++) if (matchAt(i) && (best < 0 || Math.abs(i - (start - 1)) < Math.abs(best - (start - 1)))) best = i;
        where = best >= 0 ? { at: best + 1 } : { changed: true };
      }
    }
    out[f.id] = { path: f.path, start, end, from, side: f.side || 'RIGHT', lines: all.slice(lo - 1, hi).map((t, i) => ({ no: lo + i, text: t })), local: where };
  }
  return out;
}
