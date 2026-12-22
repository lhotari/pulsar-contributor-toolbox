// Headless Claude jobs: "answers" drafts a reply (and, where code must change, a plan) for each piece of feedback
// waiting on me. Read-only on the code and on GitHub; the replies land as drafts the human edits and posts.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import * as db from './db.mjs';
import { setReply, refresh, archiveInstructions } from './desk.mjs';
import { PDK } from './tmux.mjs';
import * as git from './git.mjs';
import * as repoContext from './context.mjs';

const ACTIVE = `('queued','running')`;
const DENY = ['Edit', 'NotebookEdit', 'Bash(gh pr review *)', 'Bash(gh pr comment *)', 'Bash(gh pr edit *)', 'Bash(gh pr merge *)', 'Bash(gh pr close *)',
  'Bash(gh pr create *)', 'Bash(gh issue *)', 'Bash(gh api * -X *)', 'Bash(gh api * --method *)', 'Bash(gh api * -f *)', 'Bash(gh api * -F *)',
  'Bash(gh api * --input *)', 'Bash(gh api graphql *)', 'Bash(git push *)', 'Bash(git commit *)', 'Bash(git reset *)', 'Bash(git checkout *)',
  'Bash(git switch *)', 'Bash(git rebase *)', 'Bash(git merge *)', 'Bash(git stash *)', 'Bash(git clean *)', 'Bash(git restore *)', 'Bash(git -C *)',
  'Bash(curl *)', 'Bash(wget *)', 'Bash(sqlite3 *)', 'Bash(tmux *)', 'mcp__claude_ai_GitHub_MCP__*', 'mcp__github__*',
  'Bash(gh pr checkout *)', 'Bash(git pull *)', 'Bash(git cherry-pick *)', 'Bash(git apply *)', 'Bash(git am *)', 'Bash(git add *)',
  'Bash(git branch *)', 'Bash(git worktree *)', 'Bash(git tag *)', 'Bash(git rm *)', 'Bash(git mv *)', 'Bash(git revert *)'];

/** What the worktree looks like (HEAD, branch, every changed path with its content hash): compared after a job. */
function fingerprint(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const head = git.git(dir, ['rev-parse', 'HEAD']).out; const branch = git.git(dir, ['symbolic-ref', '-q', '--short', 'HEAD']).out;
  const st = git.git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).out;
  const files = st.split('\0').filter(Boolean).map((l) => l.slice(3)).sort();
  const hash = crypto.createHash('sha256').update(st);
  for (const f of files) { try { hash.update(fs.readFileSync(path.join(dir, f))); } catch { hash.update('-'); } }
  return `${head} ${branch} ${hash.digest('hex')}`;
}
/** Whether pid is still the worker of this job (the pid may be reused by another process after a restart). */
function isWorker(pid, sid) {
  if (!pid || !sid) return false;
  try { process.kill(pid, 0); } catch { return false; }
  const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.includes(sid);
}
export const VERDICTS = ['CHANGE', 'DONE', 'EXPLAIN', 'DISAGREE', 'QUESTION'];

export function job(id) {
  const j = db.get('SELECT * FROM jobs WHERE id = ?', Number(id));
  if (!j) throw new Error(`no job ${id}`);
  return { ...j, args: db.J(j.args, {}), result: db.J(j.result) };
}
export const activeJob = (itemId) => db.get(`SELECT id, type, status FROM jobs WHERE item_id = ? AND status IN ${ACTIVE} ORDER BY id LIMIT 1`, itemId);

export function enqueue(itemId, type, args = {}) {
  const it = db.item(itemId);
  if (type !== 'answers') throw new Error(`unknown job type ${type}`);
  const busy = activeJob(itemId); if (busy) return busy.id;
  const ids = args.ids?.length ? args.ids : db.all(`SELECT id FROM feedback WHERE item_id = ? AND gone = 0 AND needs = 'answer'`, itemId).map((r) => r.id);
  if (!ids.length) throw new Error('no feedback waits on an answer');
  const r = db.run('INSERT INTO jobs (item_id, type, args, created_at) VALUES (?,?,?,?)', itemId, type, db.S({ ...args, ids }), db.now());
  const id = Number(r.lastInsertRowid);
  const dir = path.join(db.itemDir(itemId), `job-${id}`); fs.mkdirSync(dir, { recursive: true });
  db.update('jobs', id, { dir });
  db.event(itemId, `Queued drafting answers to ${ids.length} piece(s) of feedback on ${db.short(it)}`, { job: id });
  return id;
}

export function context(id) {
  const j = job(id); const it = db.item(j.item_id);
  return {
    job: { id: j.id, type: j.type, dir: j.dir, instructions: j.args.instructions || null },
    item: { id: it.id, repo: it.repo, number: it.number, url: it.url, title: it.title, branch: it.branch, base: it.base_ref, head: it.head_sha, worktree: it.worktree },
    feedback: j.args.ids.map((x) => db.feedback(x)).map((f) => ({ id: f.id, kind: f.kind, path: f.path, line: f.line, url: f.url, author: f.author, outdated: !!f.outdated,
      reviewState: f.review_state, conversation: f.conversation, myDraft: f.reply_by === 'me' ? f.reply : null,
      currentDraft: f.reply && f.reply_by !== 'me' ? f.reply : null, myInstructions: f.instructions || null })),
    answersOut: path.join(j.dir, 'answers.json'),
  };
}

const RULES = `For each piece of feedback decide:
- verdict: CHANGE (the reviewer is right and the code must change: "plan" says exactly what to change, where), DONE (already addressed: point at the commit or file:line), EXPLAIN (a question or a misunderstanding: answer it), DISAGREE (the code is right: say why, with evidence, politely), QUESTION (I need to ask the reviewer something before acting);
- reply: what I would post, in my voice (first person, short, friendly, specific; for CHANGE say what I will change, or what changed once committed — keep it short, I will adjust it after the change). No description of tooling or review process, never disclose a security issue;
- resolve: true only for DONE when the thread is clearly settled;
- evidence: what you checked (file:line, commit, test) — private, for me.
When a piece of feedback has "myDraft", I wrote a reply already: keep its intent, improve it only if it is wrong.
When a piece has "currentDraft" (a reply drafted earlier by Claude), revisit it: follow my instructions (the general ones below and the piece's own), keep what is still right, and return the revised reply.
When a piece has "myInstructions" ("My instructions for this one" in the readable list), follow them for that piece; they override the general rules above where they differ.`;
const FORMAT = '{"answers": [{"feedbackId", "verdict", "reply", "resolve", "plan", "evidence"}], "summary": "<two lines for me>"}';

/**
 * The prompt typed into the PR's interactive Claude session: the same conversation that made the changes drafts the
 * answers, so it knows what changed and why. It pipes the answers JSON into \`pdk job import\` (no file to clean up).
 */
export function sessionPrompt(j) {
  const it = db.item(j.item_id);
  return `Draft my answers to review feedback on ${db.label(it)} (pr-desk job ${j.id}). You know this work — the changes made in this worktree and why — so answer from that and from the code as it is now.
Feedback with each conversation: node "$PDK" feedback i${it.id} --ids ${j.args.ids.join(',')} (JSON: node "$PDK" job show ${j.id}).
For this step do not change files, commit, push or post anything (I review the drafts in the desk and post them; code changes come separately). If a fix is committed here but not pushed yet, say so in its evidence.

${RULES}
Then import the answers by piping the JSON (${FORMAT}) into the desk:
node "$PDK" job import ${j.id} --file - <<'JSON'
{ ... }
JSON
and finish with: node "$PDK" job done ${j.id} --summary "<one line>" (or job fail ${j.id} --reason "...").${j.args.instructions ? `\n\nMy instructions: ${j.args.instructions}` : ''}${own(repoContext.section(it, { command: false, hint: `node "$PDK" context i${it.id}` }))}`;
}

const own = (s) => (s ? `\n\n${s}` : '');

export function prompt(j) {
  const it = db.item(j.item_id);
  const at = j.args.codeAt;
  const where = !it.worktree ? 'There is no local worktree: read the code with gh (gh pr diff, gh api for file contents at the head).'
    : at?.matches === false ? `The worktree ${it.worktree} is NOT at the PR head (its HEAD ${String(at.local).slice(0, 10)}: ${at.why}). Reviewers commented on the PR head ${it.head_sha}: read the code there with \`git show ${it.head_sha}:<path>\`, \`git grep <pattern> ${it.head_sha}\` and \`git diff ${at.base || 'origin/master'}...${it.head_sha}\` (the commit is fetched), and mention in a reply's evidence when the local branch differs.`
    : `The worktree ${it.worktree} is at the PR head: read the code there (git log, git diff ${at?.base || 'origin/master'}...HEAD, grep, read files) to check every claim.`;
  return `You are a headless worker for the pr-desk skill. Draft my answers to review feedback on my own pull request ${db.label(it)} (${it.url}).
Context: node ${PDK} job show ${j.id} (JSON: the PR, the worktree, and each piece of feedback with its whole conversation). Readable version: node ${PDK} feedback i${it.id} --ids ${j.args.ids.join(',')}.
${where}
Do not change any file, commit, push or post anything. Only write ${j.dir}/answers.json.

${RULES}
Write ${j.dir}/answers.json as ${FORMAT} and import it: node ${PDK} job import ${j.id} --file ${j.dir}/answers.json
Then end with: node ${PDK} job done ${j.id} --summary "<one line>" (or job fail ${j.id} --reason "...").${j.args.instructions ? `\n\nMy instructions: ${j.args.instructions}` : ''}${own(repoContext.section(it))}`;
}

/** Store the drafted answers: a reply I wrote myself is kept (Claude's goes into the assessment as a suggestion). */
export function importAnswers(id, data) {
  const j = job(id);
  const list = Array.isArray(data) ? data : data?.answers;
  if (!Array.isArray(list)) throw new Error('answers.json must hold {"answers": [...]}');
  let n = 0;
  for (const a of list) {
    const fid = Number(a.feedbackId ?? a.id);
    if (!j.args.ids.includes(fid)) continue;
    const f = db.feedback(fid);
    const verdict = VERDICTS.includes(String(a.verdict).toUpperCase()) ? String(a.verdict).toUpperCase() : 'EXPLAIN';
    const assessment = { verdict, plan: a.plan || null, evidence: a.evidence || null, suggested: a.reply || null, job: j.id, at: db.now() };
    db.update('feedback', fid, { assessment: db.S(assessment) });
    if (a.reply && !(f.reply && f.reply_by === 'me')) setReply(fid, { reply: a.reply, resolve: !!a.resolve && verdict === 'DONE', by: j.args.where === 'session' ? 'session' : 'claude' });
    if (a.reply) archiveInstructions(fid, j.args.where === 'session' ? 'session' : 'claude');
    n++;
  }
  db.update('jobs', id, { result: db.S({ ...(j.result || {}), imported: n, summary: data?.summary || null }) });
  db.event(j.item_id, `Claude drafted ${n} answer(s)${data?.summary ? `: ${String(data.summary).slice(0, 300)}` : ''}`, { job: id });
  refresh(j.item_id);
  return { imported: n };
}

export function finish(id, status, result = {}) {
  const j = job(id);
  db.update('jobs', id, { status, result: db.S({ ...(j.result || {}), ...result }), finished_at: db.now(), pid: null });
  const m = result.summary || result.error || '';
  db.event(j.item_id, `${j.type} job ${status}${m ? `: ${String(m).slice(0, 400)}` : ''}`, { job: id, level: status === 'failed' ? 'error' : 'info' });
}

export function logPath(id) {
  const d = path.join(db.HOME, 'logs'); fs.mkdirSync(d, { recursive: true });
  return path.join(d, `job-${id}.log`);
}

/** Make the PR head readable locally and say whether the worktree is at it (the worker reads the code reviewers saw). */
function codeAt(it) {
  if (!it.worktree || !fs.existsSync(it.worktree) || !it.number || !it.head_sha) return null;
  const repo = db.repo(it.repo);
  const up = repo.upstream_remote || 'origin';
  git.git(repo.checkout, ['fetch', '--no-tags', up, `+pull/${it.number}/head:refs/pr-desk/${it.number}/head`]);
  const st = git.status(repo, it);
  const matches = st.head === it.head_sha;
  return { local: st.head, matches, base: `${up}/${it.base_ref || 'master'}`,
    why: matches ? null : st.unknown || `${st.ahead || 0} local commit(s) not in the PR, ${st.behind || 0} PR commit(s) not in the worktree` };
}

export function launch(j) {
  const it = db.item(j.item_id);
  try { const at = codeAt(it); if (at) { j.args.codeAt = at; db.update('jobs', j.id, { args: db.S(j.args) }); } } catch { /* the prompt falls back to the worktree */ }
  const lp = logPath(j.id); const out = fs.openSync(lp, 'a');
  const sid = crypto.randomUUID();
  const cwd = it.worktree && fs.existsSync(it.worktree) ? it.worktree : j.dir;
  // Read-only on the worktree: writing into it is denied (the job dir stays writable for answers.json), and its state
  // is compared when the job ends, since a shell redirect could still write.
  const deny = cwd === it.worktree ? [...DENY, `Write(/${cwd}/**)`, `Edit(/${cwd}/**)`] : DENY;
  const before = cwd === it.worktree ? fingerprint(cwd) : null;
  const args = ['-p', prompt(j), '--output-format', 'stream-json', '--verbose', '--permission-mode', db.setting('permissionMode') || 'auto',
    '--add-dir', j.dir, '--session-id', sid, '--model', db.setting('workerModel') || 'opus', '--disallowedTools', ...deny];
  const child = spawn(process.env.PDK_CLAUDE_WORKER || 'claude', args, { cwd, stdio: ['ignore', out, out], env: { ...process.env, PDK_JOB: String(j.id) } });
  db.update('jobs', j.id, { status: 'running', started_at: db.now(), pid: child.pid, log_path: lp, claude_session: sid });
  child.on('error', (e) => { if (job(j.id).status === 'running') finish(j.id, 'failed', { error: `could not start claude: ${e.message}` }); });
  child.on('exit', (code) => {
    fs.closeSync(out);
    if (before && fingerprint(cwd) !== before) {
      db.event(j.item_id, `The answers job ${j.id} changed the worktree ${git.tilde(cwd)} although it must only read it; check \`git status\` and \`git log\` there`, { job: j.id, level: 'error' });
      const cur = job(j.id); if (cur.status === 'running' || cur.status === 'done') db.update('jobs', j.id, { result: db.S({ ...(cur.result || {}), warning: 'the worker changed the worktree' }) });
    }
    if (job(j.id).status === 'running') finish(j.id, 'failed', { error: `worker exited (${code}) without reporting; see the log` });
  });
  return child;
}

export function dispatch(running) {
  const max = Number(db.setting('maxWorkers') || 2);
  // Jobs in an interactive session run there; only headless ones take a worker slot.
  const headless = `COALESCE(json_extract(args, '$.where'), 'headless') != 'session'`;
  for (const r of db.all(`SELECT id FROM jobs WHERE status = 'queued' AND ${headless} ORDER BY id`)) {
    if (db.get(`SELECT COUNT(*) n FROM jobs WHERE status = 'running' AND ${headless}`).n >= max) break;
    running.set(r.id, launch(job(r.id)));
  }
  for (const [id, c] of running) if (c.exitCode !== null) running.delete(id);
}

export function recover() {
  for (const j of db.all(`SELECT id, pid, claude_session FROM jobs WHERE status = 'running' AND COALESCE(json_extract(args, '$.where'), 'headless') != 'session'`)) {
    if (!isWorker(j.pid, j.claude_session)) finish(j.id, 'failed', { error: 'the server restarted while the job was running' });
  }
}

export function cancel(id) {
  const j = job(id);
  if (isWorker(j.pid, j.claude_session)) { try { process.kill(j.pid, 'SIGTERM'); } catch { /* gone */ } }
  finish(id, 'cancelled', { summary: 'cancelled' });
}

export function readLog(id, offset = 0) {
  const j = job(id); if (!j.log_path || !fs.existsSync(j.log_path)) return { lines: [], offset };
  const buf = fs.readFileSync(j.log_path, 'utf8'); const lines = [];
  for (const raw of buf.slice(offset).split('\n')) {
    if (!raw.trim()) continue;
    let o; try { o = JSON.parse(raw); } catch { lines.push({ kind: 'text', text: raw }); continue; }
    if (o.type === 'assistant') for (const c of o.message?.content || []) {
      if (c.type === 'text' && c.text.trim()) lines.push({ kind: 'say', text: c.text });
      if (c.type === 'tool_use') { const i = c.input || {}; lines.push({ kind: 'tool', text: `${c.name}: ${String(i.command || i.file_path || i.pattern || i.description || JSON.stringify(i)).split('\n')[0].slice(0, 240)}` }); }
    } else if (o.type === 'result') lines.push({ kind: 'result', text: `${o.subtype}${o.num_turns ? `, ${o.num_turns} turns` : ''}` });
  }
  return { lines, offset: buf.length };
}
