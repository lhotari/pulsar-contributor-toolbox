// Local web UI of the PR desk. Binds to 127.0.0.1 unless servers.yaml lists more addresses (lib/listen.mjs) and checks
// the Host header; every API call needs the token printed at startup (it travels in the URL fragment). Posting replies
// and pushing happen only here, on the human's click.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listenConfig, listenAll, allowedHosts, hostOf, urlFor } from './listen.mjs';
import * as db from './db.mjs';
import * as desk from './desk.mjs';
import * as git from './git.mjs';
import * as tmux from './tmux.mjs';
import * as work from './work.mjs';
import * as jobs from './jobs.mjs';
import * as changes from './changes.mjs';
import * as ci from './ci.mjs';
import * as terminals from './terminals.mjs';
import * as G from './github.mjs';
import { addRepo } from './repos.mjs';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
export const DEFAULT_PORT = 8768;

export const token = () => db.meta('token') || db.meta('token', crypto.randomBytes(18).toString('base64url'));

function state() {
  const lanes = Object.fromEntries(db.all('SELECT lane, COUNT(*) n FROM items GROUP BY lane').map((x) => [x.lane, x.n]));
  let tmuxState;
  try { tmuxState = { sessions: tmux.sessions(), chosen: db.setting('tmuxSession') }; } catch (e) { tmuxState = { error: e.message }; }
  return {
    login: db.meta('login'), lanes: desk.LANES.map((id) => ({ id, title: desk.LANE_TITLES[id], n: lanes[id] || 0 })),
    repos: db.repos().map((r) => ({ ...r, syncing: desk.isSyncing(r.slug), remotes: r.checkout && git.isGit(r.checkout) ? git.remotes(r.checkout) : [] })),
    settings: { tmuxSession: db.setting('tmuxSession'), answersIn: db.setting('answersIn') || 'session', workerModel: db.setting('workerModel') || 'opus', sessionModel: db.setting('sessionModel'),
      maxWorkers: Number(db.setting('maxWorkers') || 2), permissionMode: db.setting('permissionMode') || 'auto', syncMinutes: Number(db.setting('syncMinutes') || 10), branchPrefix: db.setting('branchPrefix') || '' },
    tmux: tmuxState,
    jobs: db.all(`SELECT id, item_id, type, status FROM jobs WHERE status IN ('queued','running') ORDER BY id`),
  };
}

// Read once for a whole board: Claude's records of its running sessions.
let running = { at: 0, map: null };
const runningNow = () => { if (Date.now() - running.at > 1000) running = { at: Date.now(), map: git.claudeRunning() }; return running.map; };
function row(x) {
  const it = { ...x, facts: db.J(x.facts, {}), hold_mark: db.J(x.hold_mark) };
  const fb = db.all(`SELECT needs, reply IS NOT NULL AND posted_at IS NULL AS drafted FROM feedback WHERE item_id = ? AND gone = 0`, it.id);
  const job = jobs.activeJob(it.id);
  const alive = tmux.windowAlive(it.tmux_window, it.id) || tmux.openInTmux(it.claude_session, runningNow());
  return { id: it.id, repo: it.repo, number: it.number, title: it.title, url: it.url, state: it.state, draft: !!it.draft, branch: it.branch, base: it.base_ref,
    lane: it.lane, ci: it.ci, failing: (it.facts.checks?.failing || []).map((c) => c.name), pending: it.facts.checks?.pending || 0,
    review: it.review_decision, mergeable: it.mergeable, reviewers: it.facts.reviewers || [], requested: it.facts.requested || [],
    size: (it.facts.additions || 0) + (it.facts.deletions || 0), updated: it.pr_updated_at || it.updated_at, closedAt: it.facts.closedAt || null,
    answer: fb.filter((f) => f.needs === 'answer').length, waiting: fb.filter((f) => f.needs === 'waiting').length, drafts: fb.filter((f) => f.drafted).length,
    worktree: it.worktree ? git.tilde(it.worktree) : null, worktreeMissing: !!it.worktree && !fs.existsSync(it.worktree),
    comments: db.get(`SELECT COUNT(*) n FROM change_comments WHERE item_id = ? AND state != 'done'`, it.id).n,
    session: alive ? 'open' : git.claudeSessionExists(it.claude_session) ? 'resumable' : null,
    hold: it.hold, holdUntil: it.hold_until, holdOnActivity: !!it.hold_mark, note: it.note, job: job || null, ciDesk: ciSummary(it.id) };
}

/** The CI watch and question of an item, for the board (null when there is nothing to show). */
function ciSummary(id) {
  const s = ci.get(id);
  if (!s.watch && !s.question && s.status !== 'investigating') return null;
  return { watch: s.watch, status: s.status, rounds: s.rounds, maxRounds: s.maxRounds || null, question: !!s.question };
}

function items() {
  return db.all(`SELECT * FROM items WHERE state != 'MERGED' AND state != 'CLOSED' OR COALESCE(json_extract(facts, '$.closedAt'), updated_at) > ? ORDER BY COALESCE(pr_updated_at, updated_at) DESC`,
    new Date(Date.now() - 14 * 86400000).toISOString()).map(row);
}

/**
 * For each reply draft, how many of the worktree's commits, and of its uncommitted files (by modification time), are
 * newer than it: they may have outdated what it says.
 */
function newerCommits(it, list) {
  if (!it.worktree || !fs.existsSync(it.worktree) || !list.some((f) => f.reply)) return list;
  const times = git.git(it.worktree, ['log', '--format=%cI', '-n', '300', 'HEAD']).out.split('\n').filter(Boolean).map(Date.parse);
  const files = git.git(it.worktree, ['status', '--porcelain', '-z']).out.split('\0').filter(Boolean).map((l) => l.slice(3))
    .map((p) => { try { return fs.statSync(path.join(it.worktree, p)).mtimeMs; } catch { return Date.now(); } });
  return list.map((f) => {
    if (!f.reply) return f;
    const at = Date.parse(f.reply_at || f.updated_at);
    return { ...f, newerCommits: times.filter((t) => t > at).length, newerFiles: files.filter((t) => t > at).length };
  });
}

function itemView(id) {
  const it = db.item(id); const repo = db.repo(it.repo);
  return {
    item: { ...row(db.get('SELECT * FROM items WHERE id = ?', it.id)), facts: it.facts, head: it.head_sha, headRepo: it.head_repo, prompt: it.prompt,
      worktreeFull: it.worktree, owned: !!it.worktree_owned, checkout: repo.checkout, synced: it.synced_at, prUpdated: it.pr_updated_at },
    feedback: newerCommits(it, db.feedbackOf(it.id)),
    ci: { ...ci.get(it.id), runs: ci.failedRuns(it) },
    tmux: tmux.info(it),
    jobs: db.all('SELECT id, type, status, args, result, created_at, finished_at FROM jobs WHERE item_id = ? ORDER BY id DESC LIMIT 10', it.id).map((j) => ({ ...j, args: db.J(j.args, {}), result: db.J(j.result) })),
    events: db.all('SELECT e.*, i.repo, i.number, i.branch FROM events e LEFT JOIN items i ON i.id = e.item_id WHERE e.item_id = ? ORDER BY e.id DESC LIMIT 50', it.id),
  };
}

const num = (x) => Number(x);
export const ACTIONS = {
  sync: async (a) => (a.repo ? { [a.repo]: await desk.sync(a.repo) } : desk.syncAll()),
  'sync-item': async (a) => ({ lane: (await desk.syncItem(num(a.id))).lane }),
  // Feedback
  reply: (a) => desk.setReply(num(a.fid), { reply: a.reply, resolve: a.resolve, instructions: a.instructions, by: 'me' }),
  handled: (a) => desk.markHandled(num(a.fid), a.handled !== false),
  'resolve-thread': (a) => desk.resolveThread(num(a.fid), a.resolve !== false),
  post: async (a) => desk.post(num(a.id), (a.ids || []).map(Number), { ack: a.ack || [], texts: a.texts || null, push: !!a.push, commit: a.commit ? String(a.commit) : null, rereview: (a.rereview || []).map(String) }),
  'lint-check': (a) => ({ lints: desk.postProblems(num(a.id), (a.ids || []).map((x) => db.feedback(Number(x))).filter((f) => f.reply)) }),
  // Drafting answers: by default in the PR's Claude session (the conversation that made the changes, resumed or
  // started when no window is open), else by a headless worker.
  answers: async (a) => {
    const id = num(a.id);
    const where = a.where || db.setting('answersIn') || 'session';
    const jid = jobs.enqueue(id, 'answers', { ids: (a.ids || []).map(Number), instructions: a.instructions || null, where });
    const j = jobs.job(jid);
    desk.markInstructionsSent(j.args.ids);
    if (where !== 'session' || j.status !== 'queued') return { job: jid, where: j.args.where || 'headless' };
    db.update('jobs', jid, { status: 'running', started_at: db.now() });
    try { await ACTIONS.send({ id, text: jobs.sessionPrompt(j) }); } catch (e) { jobs.finish(jid, 'failed', { error: e.message }); throw e; }
    db.event(id, `Asked the Claude session to draft answers to ${j.args.ids.length} piece(s) of feedback`, { job: jid });
    return { job: jid, where };
  },
  'cancel-job': (a) => { jobs.cancel(num(a.job)); return {}; },
  // Item
  hold: (a) => desk.hold(num(a.id), a),
  note: (a) => { db.update('items', num(a.id), { note: a.note || null }); return {}; },
  title: (a) => { const it = db.item(num(a.id)); if (it.number) throw new Error('the title of a PR is edited on GitHub'); db.update('items', it.id, { title: String(a.title || '').trim() || it.title }); return {}; },
  forget: (a) => { work.forget(num(a.id)); return {}; },
  'new-work': async (a) => {
    const r = await work.newWork(a);
    if (a.open !== false) {
      const s = await tmux.open(r.id, { mode: 'new', prompt: work.preset(r.id, 'new'), background: true }).catch((e) => ({ error: e.message }));
      return { ...r, session: s };
    }
    return r;
  },
  register: async (a) => {
    const r = await work.register(a);
    const adopted = desk.adoptConversation(r.id);
    if (adopted) r.conversation = { id: adopted.id, why: adopted.why };
    if (a.open) r.session = await ACTIONS.open({ id: r.id, prompt: a.prompt, ...(a.open === 'new' ? { mode: 'new' } : {}) }).catch((e) => ({ error: e.message }));
    return r;
  },
  // Worktree and git
  worktree: (a) => {
    const it = db.item(num(a.id)); const repo = db.repo(it.repo);
    const w = git.ensurePrWorktree(repo, it);
    db.update('items', it.id, { worktree: w.path, worktree_owned: w.created ? 1 : w.path === it.worktree ? it.worktree_owned : 0 });
    db.event(it.id, `${w.created ? 'Created' : 'Attached'} worktree ${git.tilde(w.path)}${w.note ? ` (${w.note})` : ''}`);
    if (!w.created) desk.adoptConversation(it.id);
    return { path: w.path, created: w.created, note: w.note };
  },
  'remove-worktree': (a) => {
    const it = db.item(num(a.id));
    if (!it.worktree_owned) throw new Error('the desk did not create this worktree; remove it yourself if you want');
    if (tmux.windowAlive(it.tmux_window, it.id)) throw new Error('close the tmux window first');
    const r = git.removeWorktree(db.repo(it.repo), it);
    db.update('items', it.id, { worktree: null, worktree_owned: 0 });
    db.event(it.id, `Removed worktree ${git.tilde(it.worktree)}`);
    return r;
  },
  push: async (a) => desk.pushItem(num(a.id), { force: !!a.force }),
  pull: (a) => {
    const it = db.item(num(a.id)); const r = git.pullPr(db.repo(it.repo), it);
    if (!r.already) db.event(it.id, `Fast-forwarded the worktree to the PR head ${it.head_sha.slice(0, 10)}`);
    return r;
  },
  // tmux
  open: async (a) => {
    const id = num(a.id); let it = db.item(id);
    if (!it.worktree || !fs.existsSync(it.worktree)) {
      if (!it.number) throw new Error(`the worktree ${it.worktree || ''} is missing`);
      ACTIONS.worktree({ id }); it = db.item(id);
    }
    // A worktree I worked in with Claude resumes that conversation rather than starting a new one.
    if (!a.mode) { desk.adoptConversation(id); it = db.item(id); }
    const prompt = a.prompt?.trim() || (a.preset ? work.preset(id, a.preset, { ids: a.ids || [], text: a.text || '' }) : null);
    const mode = a.mode || (git.claudeSessionExists(it.claude_session) ? 'resume' : 'new');
    const alive = tmux.windowAlive(it.tmux_window, it.id);
    // A new conversation starts oriented (the brief, where the work stands); an adopted one first learns it is the
    // desk's session for this PR. The asked prompt follows.
    // Only showing a conversation that is open in another window types nothing into it.
    const intro = alive || (!prompt && mode === 'resume' && tmux.openInTmux(it.claude_session)) ? null : mode === 'new' ? 'orient' : mode === 'resume' && it.claude_mode === 'adopted' ? 'adopted' : null;
    const first = [intro && (!prompt || intro === 'adopted') ? work.preset(id, intro) : null, prompt].filter(Boolean).join('\n\n---\n\n') || null;
    return tmux.open(id, { mode, prompt: first, background: !a.wait });
  },
  shell: (a) => tmux.shell(num(a.id)),
  send: async (a) => {
    const id = num(a.id);
    const text = a.preset ? work.preset(id, a.preset, { ids: (a.ids || []).map(Number), text: a.text || '' }) : a.text;
    const r = tmux.windowAlive(db.item(id).tmux_window, id) ? await tmux.send(id, text, { force: !!a.force }) : await ACTIONS.open({ id, prompt: text });
    // Comments on the local changes that went out with this text.
    if (a.comments?.length) { changes.markSent(a.comments); db.event(id, `Sent ${a.comments.length} comment(s) on the local changes to the Claude session`); }
    // Feedback whose instructions went out with this text (archived once Claude drafts their replies).
    if (a.feedback?.length) desk.markInstructionsSent(a.feedback.map(Number));
    // "Investigate CI and fix": Claude's report on it shows on the CI panel.
    if (a.ci) ci.markInvestigating(id);
    return r;
  },
  // CI: one round of "investigate and fix" in the session, or a watch that takes it to green.
  'ci-watch': async (a) => { ci.startWatch(num(a.id), a); return ci.tick(num(a.id), { send: ACTIONS.send, force: true }); },
  'ci-stop': (a) => ci.stopWatch(num(a.id)),
  'ci-answer': (a) => ci.answer(num(a.id), { action: a.answer || 'send', text: a.text || '' }, { send: ACTIONS.send }),
  'ci-rerun': (a) => ci.rerun(num(a.id)),
  'ci-dismiss': (a) => { const s = ci.get(num(a.id)); if (s.watch) throw new Error('stop the watch first'); db.meta(`ci-${num(a.id)}`, null); return {}; },
  // Comments on the local changes (the Changes tab)
  'change-comment': (a) => changes.save(a),
  'change-comment-delete': (a) => { changes.remove(num(a.cid)); return {}; },
  'change-comment-reopen': (a) => changes.reopen(num(a.cid)),
  'change-comments-clear': (a) => ({ removed: changes.clearDone(num(a.id)) }),
  'send-prompt': async (a) => ({ state: await tmux.deliver(num(a.id), { wait: !a.now }) }),
  'close-window': (a) => { tmux.close(num(a.id)); return {}; },
  'open-editor': (a) => { const it = db.item(num(a.id)); spawn(process.env.PDK_EDITOR || 'code', [it.worktree], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); return {}; },
  // Claude sessions in tmux panes: /restart after an update, /model default after a model upgrade.
  'terminal-show': (a) => terminals.show(a.pane),
  'terminal-close': (a) => terminals.close(a.pane, { force: !!a.force }),
  // A session closed from Terminals: the desk's item through its own Start (with the conversation that was closed),
  // any other with claude --resume in its directory.
  'terminal-resume': async (a) => {
    const e = terminals.closedList().find((x) => x.at === a.at);
    if (!e) throw new Error('that closed session is no longer listed');
    if (e.item && db.get('SELECT id FROM items WHERE id = ?', e.item)) {
      if (e.conversation) db.update('items', e.item, { claude_session: e.conversation });
      const r = await ACTIONS.open({ id: e.item, mode: e.conversation ? 'resume' : null });
      terminals.forgetClosed(e.at); return { ...r, item: e.item };
    }
    return terminals.resume(e);
  },
  'terminal-forget': (a) => { terminals.forgetClosed(a.at); return {}; },
  'terminals-send': async (a) => terminals.send(a.kind, { panes: Array.isArray(a.panes) ? a.panes.map(String) : null }),
  // Settings
  repo: async (a) => {
    if (a.add) await addRepo(a.slug, { checkout: a.checkout || null });
    const r = db.repo(a.slug);
    const cfg = { ...r.config, ...(a.config || {}) };
    for (const k of Object.keys(cfg)) if (cfg[k] === '' || cfg[k] === null) delete cfg[k];
    const checkout = a.checkout !== undefined ? git.expand(a.checkout) || null : r.checkout;
    if (checkout && !git.isGit(checkout)) throw new Error(`${checkout} is not a git checkout`);
    db.run('UPDATE repos SET checkout = ?, upstream_remote = ?, push_remote = ?, enabled = ?, config = ? WHERE slug = ?', checkout,
      a.upstream_remote !== undefined ? a.upstream_remote || null : r.upstream_remote, a.push_remote !== undefined ? a.push_remote || null : r.push_remote,
      a.enabled !== undefined ? (a.enabled ? 1 : 0) : r.enabled, db.S(cfg), a.slug);
    return db.repo(a.slug);
  },
  'remove-repo': (a) => { db.run('UPDATE repos SET enabled = 0 WHERE slug = ?', a.slug); return {}; },
  settings: (a) => { for (const k of ['tmuxSession', 'answersIn', 'workerModel', 'sessionModel', 'maxWorkers', 'permissionMode', 'syncMinutes', 'branchPrefix']) if (a[k] !== undefined) db.setting(k, String(a[k] ?? '')); return state().settings; },
};

async function readBody(req) {
  let s = ''; for await (const c of req) { s += c; if (s.length > 2e6) throw new Error('body too large'); }
  return s ? JSON.parse(s) : {};
}

export function serve({ port = null, open = false } = {}) {
  db.open(); jobs.recover();
  const tok = token();
  const lc = listenConfig('pdk', { port: port || process.env.PDK_PORT || null, defaultPort: DEFAULT_PORT });
  const allowed = allowedHosts(lc.bind);
  const running = new Map();
  const locks = new Set();
  const dispatch = () => { try { jobs.dispatch(running); } catch (e) { console.error(`dispatch: ${e.message}`); } };
  const handle = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (!allowed.has(hostOf(req.headers.host))) { res.writeHead(403).end('bad host'); return; }
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (!url.pathname.startsWith('/api/')) {
      const f = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const p = path.join(WEB, path.normalize(f).replace(/^(\.\.[/\\])+/, ''));
      if (!p.startsWith(WEB) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404).end('not found'); return; }
      res.writeHead(200, { 'content-type': TYPES[path.extname(p)] || 'application/octet-stream', 'cache-control': 'no-store',
        'content-security-policy': "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; connect-src 'self'", 'x-frame-options': 'DENY' });
      res.end(fs.readFileSync(p)); return;
    }
    if (req.headers['x-pdk-token'] !== tok) { send(401, { error: 'missing or wrong token; open the URL printed by pdk ui' }); return; }
    const q = Object.fromEntries(url.searchParams);
    const ep = url.pathname.slice(5);
    try {
      if (req.method === 'GET') {
        if (ep === 'state') return send(200, state());
        if (ep === 'items') return send(200, items());
        if (ep === 'item') return send(200, itemView(num(q.id)));
        if (ep === 'branch') { const it = db.item(num(q.id)); return send(200, git.status(db.repo(it.repo), it)); }
        if (ep === 'changes') { const it = db.item(num(q.id)); return send(200, { ...changes.localDiff(db.repo(it.repo), it, q.scope || 'local'), comments: changes.comments(it.id) }); }
        if (ep === 'snippets') { const it = db.item(num(q.id)); return send(200, changes.threadSnippets(db.repo(it.repo), it)); }
        if (ep === 'change-comments') return send(200, changes.comments(num(q.id)));
        if (ep === 'terminals') return send(200, terminals.list());
        if (ep === 'terminals-closed') return send(200, terminals.closedList());
        if (ep === 'terminal-peek') return send(200, terminals.peek(q.pane, num(q.lines || 150)));
        if (ep === 'peek') return send(200, tmux.peek(num(q.id), num(q.lines || 80)));
        if (ep === 'preset') return send(200, { text: work.preset(num(q.id), q.kind, { ids: (q.ids || '').split(',').filter(Boolean).map(Number), text: q.text || '' }) });
        if (ep === 'discover') return send(200, work.discover());
        if (ep === 'candidates') return send(200, await G.reposWithMyPrs(await G.login()));
        if (ep === 'events') return send(200, db.all('SELECT e.*, i.repo, i.number, i.branch FROM events e LEFT JOIN items i ON i.id = e.item_id ORDER BY e.id DESC LIMIT 300'));
        if (ep === 'jobs') return send(200, db.all('SELECT * FROM jobs ORDER BY id DESC LIMIT 100').map((j) => ({ ...j, args: db.J(j.args, {}), result: db.J(j.result) })));
        if (ep === 'job-log') return send(200, jobs.readLog(num(q.id), num(q.offset || 0)));
      }
      if (req.method === 'POST' && ep === 'action') {
        const a = await readBody(req); const fn = ACTIONS[a.action];
        if (!fn) return send(400, { error: `unknown action ${a.action}` });
        const writes = ['terminals-send', 'post', 'push', 'pull', 'worktree', 'remove-worktree', 'new-work', 'register', 'open', 'send', 'ci-watch', 'ci-answer', 'ci-rerun'].includes(a.action);
        const key = a.id ? `i${a.id}` : a.action;
        if (writes) { if (locks.has(key)) return send(409, { error: 'another action on this item is still running' }); locks.add(key); }
        try { const r = await fn(a); dispatch(); return send(200, r ?? {}); } finally { if (writes) locks.delete(key); }
      }
      send(404, { error: 'no such endpoint' });
    } catch (e) { send(e.code === 'ACK' || e.code === 'REJECTED' ? 409 : 400, { error: e.message, code: e.code || null, lint: e.lint || null }); }
  };
  setInterval(dispatch, 5_000).unref?.();
  const loop = () => {
    const every = Number(db.setting('syncMinutes') || 10) * 60_000;
    const last = Date.parse(db.meta('lastSync') || 0);
    if (every > 0 && Date.now() - last >= every) { db.meta('lastSync', db.now()); desk.syncAll().catch((e) => console.error(`sync: ${e.message}`)); }
  };
  setInterval(loop, 60_000).unref?.();
  // Taking CI to green: each watched PR is re-read every few minutes; reports and pushes are acted on sooner.
  setInterval(() => { ci.tickAll({ send: ACTIONS.send }).catch((e) => console.error(`ci: ${e.message}`)); }, 30_000).unref?.();
  const server = listenAll(() => http.createServer((req, res) => { handle(req, res).catch((e) => { res.writeHead(500).end(e.message); }); }), lc, (addresses) => {
    db.meta('server', JSON.stringify({ pid: process.pid, port: lc.port, addresses, at: db.now() }));
    const links = addresses.map((a) => urlFor(a, lc.port, tok));
    console.log(`${links.map((l) => `pr-desk UI: ${l}`).join('\n')}\nstate: ${db.DB_PATH}`);
    if (open) spawn('open', [links[0]], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    loop();
  });
  const stop = () => { server.close(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  return server;
}
