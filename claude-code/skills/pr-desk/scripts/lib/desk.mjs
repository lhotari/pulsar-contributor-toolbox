// The desk's model: sync my PRs into items, keep the feedback on them with who has the last word, derive each item's
// lane, and post the reply drafts the human approved.
import fs from 'node:fs';
import path from 'node:path';
import * as db from './db.mjs';
import * as G from './github.mjs';
import * as P from './prt.mjs';
import * as git from './git.mjs';

export const LANES = ['answer', 'fix', 'local', 'waiting', 'approved', 'draft', 'parked', 'done'];
export const LANE_TITLES = {
  answer: 'Needs my answer', fix: 'CI failing / conflicts', local: 'Local work (no PR yet)', waiting: 'Waiting for review',
  approved: 'Approved', draft: 'Draft PRs', parked: 'Parked', done: 'Merged / closed',
};

const syncing = new Set();
export const isSyncing = (slug) => syncing.has(slug);

function counts(itemId) {
  const r = db.all(`SELECT needs, COUNT(*) n FROM feedback WHERE item_id = ? AND gone = 0 GROUP BY needs`, itemId);
  const by = Object.fromEntries(r.map((x) => [x.needs, x.n]));
  return { answer: by.answer || 0, waiting: by.waiting || 0 };
}

export function laneOf(it) {
  if (it.state === 'MERGED' || it.state === 'CLOSED') return 'done';
  if (it.hold === 'parked' || (it.hold === 'snoozed' && (!it.hold_until || Date.parse(it.hold_until) > Date.now()))) return 'parked';
  if (it.state === 'LOCAL') return 'local';
  if (counts(it.id).answer) return 'answer';
  if (it.draft) return 'draft';
  const ci = it.facts?.checks || {};
  if (it.mergeable === 'CONFLICTING' || ['FAILURE', 'ERROR'].includes(it.ci) || (ci.failing || []).length) return 'fix';
  if (it.review_decision === 'APPROVED') return 'approved';
  return 'waiting';
}

export function refresh(id) {
  let it = db.item(id);
  // Snoozed until activity: a new head or a new word from someone else wakes it.
  if (it.hold === 'snoozed' && !it.hold_until && it.hold_mark) {
    const m = it.hold_mark;
    const newer = db.get(`SELECT COUNT(*) n FROM feedback WHERE item_id = ? AND gone = 0 AND needs = 'answer' AND last_at > ?`, id, m.at).n;
    if ((m.head && it.head_sha && m.head !== it.head_sha) || newer) {
      db.update('items', id, { hold: null, hold_mark: null });
      db.event(id, `${db.short(it)} woke up: new activity`, { level: 'attention' });
      it = db.item(id);
    }
  }
  if (it.hold === 'snoozed' && it.hold_until && Date.parse(it.hold_until) <= Date.now()) { db.update('items', id, { hold: null, hold_until: null }); it = db.item(id); }
  const lane = laneOf(it);
  if (lane !== it.lane) db.update('items', id, { lane, updated_at: db.now() });
  return db.item(id);
}

function upsertFeedback(itemId, list) {
  const seen = new Set();
  list.forEach((f, seq) => {
    seen.add(f.gh_id);
    const prev = db.get('SELECT id, needs, handled_mark, last_id FROM feedback WHERE item_id = ? AND gh_id = ?', itemId, f.gh_id);
    const needs = f.needs === 'answer' && prev?.handled_mark && prev.handled_mark === f.last_id ? 'none' : f.needs;
    const cols = { first_db_id: f.first_db_id ?? null, path: f.path ?? null, line: f.line ?? null, start_line: f.start_line ?? null, side: f.side ?? null, line_commit: f.line_commit ?? null,
      url: f.url ?? null, author: f.author, last_author: f.last_author,
      last_id: f.last_id, last_at: f.last_at, resolved: f.resolved, outdated: f.outdated, review_state: f.review_state ?? null,
      conversation: db.S(f.conversation), needs, gh_needs: f.needs, gone: 0, seq };
    if (prev) db.update('feedback', prev.id, { ...cols, updated_at: db.now() });
    else db.run(`INSERT INTO feedback (item_id, kind, gh_id, ${Object.keys(cols).join(', ')}, created_at, updated_at) VALUES (?, ?, ?, ${Object.keys(cols).map(() => '?').join(', ')}, ?, ?)`,
      itemId, f.kind, f.gh_id, ...Object.values(cols), db.now(), db.now());
  });
  for (const r of db.all('SELECT id, gh_id FROM feedback WHERE item_id = ? AND gone = 0', itemId)) if (!seen.has(r.gh_id)) db.update('feedback', r.id, { gone: 1 });
}

/**
 * An item attached to a worktree I worked in with Claude resumes that conversation (not a new one) the next time
 * Claude is opened for it. Only when the item has no conversation of its own yet.
 */
export function adoptConversation(id) {
  const it = db.item(id);
  if (!it.worktree || (it.claude_session && git.claudeSessionExists(it.claude_session))) return null;
  const c = git.previousConversation(it.worktree);
  if (!c) return null;
  db.update('items', id, { claude_session: c.id, claude_mode: 'adopted', claude_cwd: path.resolve(c.cwd) === path.resolve(it.worktree) ? null : c.cwd });
  db.event(id, `Claude will resume the earlier conversation ${c.id.slice(0, 8)} (${c.why}${c.cwd !== it.worktree ? `, in ${git.tilde(c.cwd)}` : ''})`);
  return c;
}

/** Store one PR from GitHub on its item (found by number, else by branch: local work that got its PR). */
export function storePr(slug, pr, me) {
  const repo = db.repo(slug);
  let it = db.itemByPr(slug, pr.number);
  if (!it) {
    const local = db.get(`SELECT id FROM items WHERE repo = ? AND number IS NULL AND branch = ? AND state = 'LOCAL'`, slug, pr.headRefName);
    if (local) { db.update('items', local.id, { number: pr.number }); it = db.item(local.id); db.event(it.id, `Local work on ${pr.headRefName} is now PR #${pr.number}`, { level: 'attention' }); }
  }
  // An older snapshot (a slower sync that started earlier) never overwrites a newer one.
  if (it?.pr_updated_at && pr.updatedAt && pr.updatedAt < it.pr_updated_at) return it;
  const fields = { title: pr.title, url: pr.url, state: G.prState(pr), draft: pr.isDraft ? 1 : 0, branch: pr.headRefName, head_repo: pr.headRepository?.nameWithOwner || null,
    base_ref: pr.baseRefName, head_sha: pr.headRefOid, ci: G.checks(pr).state, review_decision: pr.reviewDecision || null, mergeable: pr.mergeable || null,
    facts: db.S(G.prFacts(pr)), pr_updated_at: pr.updatedAt, synced_at: db.now(), seen_at: db.now(), updated_at: db.now() };
  // GitHub reports a pushed head a little late: for a few minutes after a push from the desk, a head that the pushed
  // commit contains is the stale one, and the pushed commit stays the head.
  const pushed = it && db.meta(`pushed-${it.id}`) ? JSON.parse(db.meta(`pushed-${it.id}`)) : null;
  if (pushed && pushed.sha !== pr.headRefOid && Date.now() - Date.parse(pushed.at) < 5 * 60_000
    && git.git(it.worktree && fs.existsSync(it.worktree) ? it.worktree : repo.checkout, ['merge-base', '--is-ancestor', pr.headRefOid, pushed.sha]).ok) fields.head_sha = pushed.sha;
  if (!it) {
    const r = db.run(`INSERT INTO items (repo, number, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`, slug, pr.number, pr.title, db.now(), db.now());
    it = db.item(Number(r.lastInsertRowid));
    db.event(it.id, `Tracking #${pr.number}: ${pr.title}`);
  }
  if (it.state !== fields.state && ['MERGED', 'CLOSED'].includes(fields.state)) db.event(it.id, `#${pr.number} was ${fields.state.toLowerCase()}`, { level: 'attention' });
  db.update('items', it.id, fields);
  // A PR without a worktree on the desk: look for one I already work in (often a Claude Code worktree) and attach it.
  if (!it.worktree && repo.checkout) {
    const w = git.findPrWorktree(repo.checkout, { branch: pr.headRefName, head_sha: pr.headRefOid });
    if (w) {
      db.update('items', it.id, { worktree: w.path, worktree_owned: 0 });
      db.event(it.id, `Attached the existing worktree ${git.tilde(w.path)} (${w.why})`);
      adoptConversation(it.id);
    }
  }
  upsertFeedback(it.id, G.deriveFeedback(pr, me, { ignore: repo.config.ignoreAuthors || [] }));
  return refresh(it.id);
}

/** Sync one repository: my open PRs, and the ones that left the open list (merged, closed). */
export async function sync(slug) {
  if (syncing.has(slug)) return { skipped: 'already syncing' };
  syncing.add(slug);
  try {
    const me = await G.login(); db.meta('login', me);
    const prs = await G.myOpenPrs([slug], me);
    const open = new Set();
    for (const pr of prs) { if (pr.repository?.nameWithOwner?.toLowerCase() !== slug.toLowerCase()) continue; storePr(slug, pr, me); open.add(pr.number); }
    let closed = 0;
    for (const r of db.all(`SELECT id, number FROM items WHERE repo = ? AND number IS NOT NULL AND state = 'OPEN'`, slug)) {
      if (open.has(r.number)) continue;
      const pr = await G.fetchPr(slug, r.number);
      if (pr) { storePr(slug, pr, me); closed++; } else { db.update('items', r.id, { state: 'CLOSED' }); refresh(r.id); }
    }
    // Local work: did a PR appear for its branch?
    for (const r of db.all(`SELECT id, branch, created_at FROM items WHERE repo = ? AND state = 'LOCAL' AND branch IS NOT NULL`, slug)) {
      const pr = await G.prForBranch(slug, r.branch, me, r.created_at).catch(() => null);
      if (pr) storePr(slug, pr, me); else refresh(r.id);
    }
    db.run('UPDATE repos SET synced_at = ?, sync_error = NULL WHERE slug = ?', db.now(), slug);
    return { open: open.size, closed };
  } catch (e) {
    db.run('UPDATE repos SET sync_error = ? WHERE slug = ?', e.message.slice(0, 500), slug);
    throw e;
  } finally { syncing.delete(slug); }
}

export async function syncAll() {
  const out = {};
  for (const r of db.repos().filter((x) => x.enabled)) out[r.slug] = await sync(r.slug).catch((e) => ({ error: e.message }));
  for (const r of db.all('SELECT id FROM items WHERE state NOT IN (\'MERGED\', \'CLOSED\')')) refresh(r.id);
  return out;
}

/** Re-read one PR (before posting, after a push). */
export async function syncItem(id) {
  const it = db.item(id);
  const me = await G.login();
  if (it.number) {
    const pr = await G.fetchPr(it.repo, it.number);
    if (!pr) throw new Error(`${db.label(it)} is not on GitHub`);
    return storePr(it.repo, pr, me);
  }
  if (it.branch) { const pr = await G.prForBranch(it.repo, it.branch, me, it.created_at).catch(() => null); if (pr) return storePr(it.repo, pr, me); }
  return refresh(id);
}

// --- replies -----------------------------------------------------------------------------------------------------

export function setReply(fid, { reply, resolve, instructions, by = 'me' } = {}) {
  const f = db.feedback(fid);
  const fields = { updated_at: db.now() };
  if (instructions !== undefined) fields.instructions = String(instructions ?? '').trim() ? String(instructions) : null;
  if (reply !== undefined) {
    const text = String(reply ?? '');
    Object.assign(fields, { reply: text.trim() ? text : null, reply_by: text.trim() ? by : null, reply_base: text.trim() ? replyBase(f) : null, error: null,
      reply_at: !text.trim() ? null : text === f.reply ? f.reply_at : db.now() });
  }
  if (resolve !== undefined) fields.resolve = resolve && f.kind === 'thread' ? 1 : 0;
  db.update('feedback', fid, fields);
  return db.feedback(fid);
}

/**
 * What a reply answers, to notice when the reviewer wrote again before it is posted: the thread's last comment, or
 * for a conversation reply the newest comment or review body by the same person.
 */
function replyBase(f) {
  if (f.kind === 'thread') return f.last_id;
  return db.get(`SELECT last_id FROM feedback WHERE item_id = ? AND kind != 'thread' AND gone = 0 AND lower(author) = lower(?) ORDER BY last_at DESC LIMIT 1`, f.item_id, f.author)?.last_id || f.last_id;
}

/** A prompt to Claude carried these pieces' instructions: remember which text went out. */
export function markInstructionsSent(ids) {
  for (const id of ids || []) {
    const f = db.feedback(id);
    if (f.instructions?.trim()) db.update('feedback', f.id, { instructions_sent: f.instructions });
  }
}

/**
 * Claude drafted the reply of a piece after a prompt carried its instructions: they move to the piece's archive and
 * are not sent again; the box is left empty for new ones (text typed after the prompt went out stays).
 */
export function archiveInstructions(fid, by = 'claude') {
  const f = db.feedback(fid);
  if (!f.instructions_sent?.trim()) return f;
  const fields = { instructions_log: db.S([...f.instructions_log, { text: f.instructions_sent, at: db.now(), by }]), instructions_sent: null };
  if (String(f.instructions || '').trim() === f.instructions_sent.trim()) fields.instructions = null;
  db.update('feedback', f.id, fields);
  return db.feedback(f.id);
}

/** Resolve (or unresolve) a review thread on GitHub without posting anything, then re-read the PR. */
export async function resolveThread(fid, resolve = true) {
  const f = db.feedback(fid);
  if (f.kind !== 'thread') throw new Error('only a review thread can be resolved');
  const r = await P.resolveThread(f.gh_id, resolve);
  if (!r.ok) throw new Error(`${resolve ? 'resolving' : 'unresolving'} the thread failed: ${r.error}`);
  // GitHub's read side can lag the mutation: record it now; the sync below confirms or corrects it.
  db.update('feedback', f.id, { resolved: resolve ? 1 : 0, ...(resolve ? { needs: 'none', gh_needs: 'none', resolve: 0 } : {}), updated_at: db.now() });
  db.event(f.item_id, `${resolve ? 'Resolved' : 'Unresolved'} ${f.author}'s thread${f.path ? ` on ${f.path}` : ''} (no reply posted)`);
  await syncItem(f.item_id).catch(() => refresh(f.item_id));
  const now = db.feedback(f.id);
  if (!!now.resolved !== !!resolve) db.update('feedback', f.id, { resolved: resolve ? 1 : 0, ...(resolve ? { needs: 'none', gh_needs: 'none' } : {}) });
  refresh(f.item_id);
  return db.feedback(f.id);
}

/** "Handled" (no reply needed): holds until someone writes again. */
export function markHandled(fid, handled = true) {
  const f = db.feedback(fid);
  db.update('feedback', fid, { handled_mark: handled ? f.last_id : null, needs: handled && f.gh_needs === 'answer' ? 'none' : f.gh_needs, updated_at: db.now() });
  refresh(f.item_id);
  return db.feedback(fid);
}

/** Lints over the replies about to be posted: pipeline mechanics and security disclosure (both acknowledgeable). */
export function lints(list) {
  const out = [];
  const sec = P.securityHitsInTexts(list.map((f) => f.reply));
  if (sec.length) out.push({ label: 'security-disclosure', text: `Reads like it discloses a security issue in public: ${sec.join(', ')}` });
  for (const t of P.toolingHitsInTexts(list.map((f) => [`reply ${f.id}`, f.reply]))) out.push({ label: t.label, text: `Describes the review pipeline (${t.label}) in: ${t.where.join(', ')}` });
  return out;
}

/** Push the item's worktree (fast-forward to the PR branch, or with a lease) and record what was pushed. */
export async function pushItem(itemId, { force = false } = {}) {
  const it = db.item(itemId);
  const r = git.push(db.repo(it.repo), it, { force });
  db.event(it.id, `Pushed ${r.branch} (${r.sha.slice(0, 10)}) to ${r.remote}${force ? ' with --force-with-lease' : ''}`);
  db.meta(`pushed-${it.id}`, JSON.stringify({ sha: r.sha, at: db.now() }));
  await syncItem(it.id).catch(() => {});
  // GitHub reports the new head a few seconds late: a sync right after the push can still read the old one, and
  // the Branch tab would keep offering Push (pressing it again pushes the same commit). The push is the truth.
  if (it.number && db.item(it.id).head_sha !== r.sha) db.update('items', it.id, { head_sha: r.sha });
  return r;
}

/** What posting these replies needs acknowledged: unpushed commits in the worktree, and the outgoing-text lints. */
export function postProblems(itemId, list) {
  const it = db.item(itemId); const problems = [];
  if (it.worktree && fs.existsSync(it.worktree)) {
    const st = git.status(db.repo(it.repo), it);
    // Uncommitted changes refuse posting outright (no "post anyway"): replies would describe code nobody can see.
    if (st.dirtyCount) problems.push({ label: 'uncommitted', blocking: true, committable: !st.behind, files: st.dirty,
      text: `${st.dirtyCount} uncommitted change(s) in the worktree; replies that refer to them would describe code that is not on the PR` });
    if (st.ahead > 0) problems.push({ label: 'unpushed', pushable: !st.behind, text: `${st.ahead - (st.aheadFromBase || 0)} commit(s)${st.aheadFromBase ? ` (and ${st.aheadFromBase} from the base, merged in)` : ''} in the worktree are not pushed to the PR yet; replies that refer to them would point at nothing` });
  }
  return [...problems, ...lints(list)];
}

/**
 * Post the chosen reply drafts as me. Re-reads the PR first: a reply whose feedback got a new comment since the draft
 * was written is refused (read it first). Unpushed commits in the worktree, and lint hits, need an acknowledgement.
 */
export async function post(itemId, ids, { ack = [], texts = null, push = false, rereview = [], commit = null } = {}) {
  let it = await syncItem(itemId);
  // `texts` ({id: {reply, resolve}}) is what the confirmation showed: exactly that posts, and a draft changed since
  // (another tab, the session, a job) is held back. Without it (tests, scripts) the current drafts post.
  const chosen = [];
  for (const x of ids) {
    const f = db.feedback(x);
    if (!f || f.item_id !== it.id || !f.reply?.trim()) continue;
    const shown = texts?.[f.id];
    if (texts && (!shown || shown.reply !== f.reply)) throw new Error(`the reply to ${f.author}'s ${f.kind} changed after the preview; review it again`);
    chosen.push({ ...f, resolve: shown ? (shown.resolve ? 1 : 0) : f.resolve });
  }
  if (!chosen.length) throw new Error('no reply drafts to post');
  // "Push them first": the unpushed commits go to the PR before anything posts (a refused push posts nothing).
  let pushed = null; let committed = null;
  // "Commit and push first": everything uncommitted becomes one commit with my message, which is pushed (below).
  if (commit && postProblems(it.id, []).some((p) => p.label === 'uncommitted')) {
    committed = { sha: git.commitAll(it.worktree, commit), message: String(commit).trim() };
    db.event(it.id, `Committed the uncommitted changes (${committed.sha.slice(0, 10)}): ${committed.message.split('\n')[0]}`);
    push = true;
  }
  if (push && postProblems(it.id, []).some((p) => p.label === 'unpushed')) { pushed = await pushItem(it.id); it = db.item(it.id); }
  const problems = postProblems(it.id, chosen).filter((p) => p.blocking || !ack.includes(p.label));
  if (problems.length) throw Object.assign(new Error(problems.map((p) => p.text).join('\n')), { code: 'ACK', lint: problems });
  const results = [];
  for (const f0 of chosen) {
    const f = { ...db.feedback(f0.id), reply: f0.reply, resolve: f0.resolve };
    if (f.gone) { results.push({ id: f.id, error: 'no longer on GitHub' }); continue; }
    if (f.reply_base && f.reply_base !== replyBase(f)) {
      const msg = `${f.last_author} wrote again since this reply was drafted; read it and save the reply again`;
      db.update('feedback', f.id, { error: msg }); results.push({ id: f.id, error: msg }); continue;
    }
    try {
      let url;
      if (f.kind === 'thread') {
        const r = await P.replyToComment(it.repo, it.number, f.first_db_id, f.reply);
        if (!r.ok) throw new Error(r.error);
        url = r.comment.html_url;
        if (f.resolve && !f.resolved) { const rr = await P.resolveThread(f.gh_id, true); if (!rr.ok) results.push({ id: f.id, warning: `posted, but resolving failed: ${rr.error}` }); }
      } else {
        const body = `${quoteFor(f)}${f.reply}`;
        const r = await P.restRaw('POST', `repos/${it.repo}/issues/${it.number}/comments`, { body });
        const parsed = P.parseBody(r.stdout);
        if (!r.ok || !parsed) throw new Error(P.describeApiError(r));
        url = parsed.html_url;
        db.update('feedback', f.id, { handled_mark: f.last_id });
      }
      const after = f.kind === 'thread' ? 'waiting' : 'none';
      db.update('feedback', f.id, { posted_url: url, posted_at: db.now(), error: null, needs: after, gh_needs: after, updated_at: db.now() });
      db.event(it.id, `Posted a reply to ${f.author}'s ${f.kind}${f.path ? ` on ${f.path}` : ''}${f.resolve ? ' and resolved it' : ''}: ${url}`);
      results.push({ id: f.id, url });
    } catch (e) {
      db.update('feedback', f.id, { error: e.message.slice(0, 500) });
      db.event(it.id, `Posting a reply to ${f.author}'s ${f.kind} failed: ${e.message}`, { level: 'error' });
      results.push({ id: f.id, error: e.message });
    }
  }
  // Ask again for a review from the people whose feedback got a reply (only when their reply posted).
  let rereviewed = null;
  const answered = new Set(results.filter((r) => r.url).map((r) => chosen.find((f) => f.id === r.id)?.author));
  const who = [...new Set(rereview)].filter((u) => answered.has(u) && u !== db.meta('login') && !/\[bot\]$/.test(u));
  if (who.length) {
    const r = await P.restRaw('POST', `repos/${it.repo}/pulls/${it.number}/requested_reviewers`, { reviewers: who });
    rereviewed = r.ok ? { requested: who } : { requested: [], error: P.describeApiError(r) };
    db.event(it.id, r.ok ? `Requested a re-review from ${who.map((u) => `@${u}`).join(', ')}` : `Requesting a re-review from ${who.join(', ')} failed: ${rereviewed.error}`, { level: r.ok ? 'info' : 'error' });
  }
  it = await syncItem(itemId).catch(() => db.item(itemId));
  // Posted drafts are history now; clear them so the next round starts empty (unless rewritten meanwhile).
  const sent = new Map(chosen.map((f) => [f.id, f.reply]));
  for (const r of results) if (r.url && db.feedback(r.id).reply === sent.get(r.id)) db.update('feedback', r.id, { reply: null, reply_by: null, reply_base: null, reply_at: null, resolve: 0, assessment: null });
  return { results, lane: it.lane, pushed, committed, rereviewed };
}

/** A conversation reply quotes what it answers (first lines) and mentions the author. */
function quoteFor(f) {
  const c = f.conversation[f.conversation.length - 1];
  const lines = String(c?.body || '').trim().split('\n').filter((l) => l.trim()).slice(0, 2);
  const quoted = lines.map((l) => `> ${l.length > 200 ? `${l.slice(0, 197)}…` : l}`).join('\n');
  return `@${f.author} ${f.kind === 'review' ? 'regarding your review' : ''}\n${quoted}\n\n`.replace(' \n', '\n');
}

// --- items -------------------------------------------------------------------------------------------------------

export function hold(id, { hold: h = null, days = null, until = null, note = null }) {
  const it = db.item(id);
  const onActivity = h === 'snoozed' && until === 'activity';
  const untilAt = h === 'snoozed' && !onActivity ? new Date(Date.now() + (Number(days) || 3) * 86400000).toISOString() : null;
  db.update('items', id, { hold: h, hold_until: untilAt, hold_mark: onActivity ? db.S({ head: it.head_sha, at: db.now() }) : null, updated_at: db.now() });
  if (note !== null) db.update('items', id, { note });
  db.event(id, h ? `${db.short(it)} ${h}${untilAt ? ` until ${untilAt.slice(0, 10)}` : onActivity ? ' until new activity' : ''}` : `${db.short(it)} back on the board`);
  return refresh(id);
}
