#!/usr/bin/env node
// pdk — the pr-desk engine. My pull requests (and local work without a PR) with their review feedback, worktrees and
// Claude sessions in tmux. State in SQLite ($PDK_HOME, default ~/.claude/pr-desk); GitHub through the gh CLI.
// Posting replies and pushing exist only in the web UI: no CLI command writes to GitHub.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import * as db from './lib/db.mjs';
import * as desk from './lib/desk.mjs';
import * as git from './lib/git.mjs';
import * as tmux from './lib/tmux.mjs';
import * as work from './lib/work.mjs';
import * as jobs from './lib/jobs.mjs';
import * as changes from './lib/changes.mjs';
import * as ci from './lib/ci.mjs';
import * as terminals from './lib/terminals.mjs';
import * as G from './lib/github.mjs';
import { addRepo, slugOfClone } from './lib/repos.mjs';
import { serve, token, DEFAULT_PORT, ACTIONS } from './lib/server.mjs';
import { urlFor } from './lib/listen.mjs';

const argv = process.argv.slice(2);
const TEXT = new Set(['prompt', 'body', 'title', 'summary', 'reason', 'note', 'text', 'instructions', 'options', 'context-command']);
function opts(list) {
  const o = { _: [] };
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) o[k] = v;
      // Text options take the next argument whatever it starts with (a prompt may begin with "--").
      else if (list[i + 1] !== undefined && (TEXT.has(k) || !list[i + 1].startsWith('--'))) o[k] = list[++i];
      else o[k] = true;
    } else o._.push(a);
  }
  return o;
}
const out = (x) => console.log(typeof x === 'string' ? x : JSON.stringify(x, null, 2));
const die = (m) => { console.error(m); process.exit(1); };
const text = (o, key) => (o[`${key}-file`] ? fs.readFileSync(o[`${key}-file`], 'utf8') : o[key]);

/** An item: i12 / L12 (desk id), #27869 or 27869 (PR number), a worktree path; default $PDK_ITEM or the worktree you are in. */
function itemRef(ref) {
  ref = ref ?? process.env.PDK_ITEM;
  if (ref === undefined || ref === true) {
    const top = git.git(process.cwd(), ['rev-parse', '--show-toplevel']);
    const hit = top.ok && db.get('SELECT id FROM items WHERE worktree = ?', top.out);
    if (hit) return db.item(hit.id);
    die('which item? give i<id>, a PR number, or run it inside the item\'s worktree');
  }
  const s = String(ref);
  let m = /^[iIlL](\d+)$/.exec(s);
  if (m) return db.item(Number(m[1]));
  m = /^#?(\d+)$/.exec(s);
  if (m) {
    const hits = db.all('SELECT id FROM items WHERE number = ?', Number(m[1]));
    if (hits.length === 1) return db.item(hits[0].id);
    if (hits.length > 1) die(`#${m[1]} is on the desk in several repositories; use i<id>: ${hits.map((h) => `i${h.id}`).join(', ')}`);
    return db.item(Number(m[1]));
  }
  const p = git.expand(s);
  const hit = db.get('SELECT id FROM items WHERE worktree = ?', p);
  if (hit) return db.item(hit.id);
  die(`no item ${s}`);
}

function serverInfo() {
  const s = db.J(db.meta('server'));
  if (!s) return null;
  try { process.kill(s.pid, 0); } catch { return null; }
  const urls = (s.addresses || ['127.0.0.1']).map((a) => urlFor(a, s.port, token()));
  return { ...s, url: urls[0], urls };
}
function ensureServer(port = null) {
  const s = serverInfo(); if (s) return s;
  const log = path.join(db.HOME, 'server.log');
  fs.mkdirSync(db.HOME, { recursive: true });
  const fd = fs.openSync(log, 'a');
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, 'pdk.mjs'), 'serve', ...(port ? ['--port', String(port)] : [])],
    { detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, PDK_JOB: '' } });
  child.unref();
  for (let i = 0; i < 40; i++) { spawnSync('sleep', ['0.25']); const x = serverInfo(); if (x && x.pid === child.pid) return { ...x, log }; }
  die(`the server did not start; see ${log}`);
}
function uiOnly(what) { die(`${what} is the human's action: use the web UI (node ${tmux.PDK} ui)`); }

const line = (it) => `${(it.number ? `#${it.number}` : `L${it.id}`).padEnd(7)} i${String(it.id).padEnd(4)} ${it.lane.padEnd(9)} ${it.repo} ${it.title}`;

const HELP = `pdk — pr-desk engine (my PRs, their review feedback, worktrees and Claude sessions)

  doctor                                   gh login, tmux, database, server, repositories
  ui [--open]                              start the web UI in the background if needed and print its link
  serve [--port ${DEFAULT_PORT}] [--open]           run the web UI in the foreground
  repo add <owner/name> [--checkout <clone>]   follow my PRs in a repository (the clone holds the worktrees)
  repo here                                add the repository of the clone you are in
  repo list
  repo set <owner/name> [--instructions "…" | --instructions-file f] [--context-command "…"]   (empty value: remove)
                                           my instructions for Claude on the repository's PRs, and a command whose
                                           output adds context for one PR or piece of work (it gets PDK_REPO, PDK_PR,
                                           PDK_PR_URL, PDK_BRANCH, PDK_BASE, PDK_HEAD, PDK_WORKTREE, PDK_ITEM)
  sync [--repo owner/name]                 fetch my PRs and their feedback from GitHub
  list [--lane answer|fix|local|waiting|approved|draft|parked|done]
  show <item>                              facts, worktree, session, feedback counts
  feedback <item> [--ids 3,5] [--all] [--json]   the feedback, whole conversations, with ids
  reply <feedback-id> (--body "…" | --body-file f) [--resolve]   save a reply draft (posted from the UI)
  comments <item> [--all] [--json]         my comments on the local changes (the Changes tab), with ids
  comment-done <comment-id> [--note "…" | --note-file f]   mark a comment on the local changes addressed
  ci-report [<item>] --outcome fixed|flaky|decide|none (--summary "…" | --summary-file f) [--options "a|b"]
                                           a session's report on a CI round (the desk pushes / reruns / asks me)
  ci <item>                                the CI watch, Claude's latest report, an open question
  brief <item>                             what a session on the item reads first
  context <item>                           the repository's instructions and its context command's output for the item
  new --repo R --branch B [--base master] [--title T] (--prompt "…" | --prompt-file f) [--no-open]
  register <path> [--title T] [--open new|continue]
  discover                                 worktrees of followed clones that are not on the desk
  worktree <item>                          create or attach the PR's worktree
  open <item> [--mode new|resume|continue] [--prompt "…"]   Claude in a tmux window in the worktree
  shell <item>                             a shell pane beside Claude's, in the worktree
  send <item> --text "…"                    type a message into the item's Claude session
  peek <item> [--lines 60]
  terminals [--restart | --model-default] [--pane %12]   Claude sessions in tmux panes and what their screens show;
                                           types /restart into idle ones that ask for it, or /model default into
                                           every idle one (only when I ask)
  job show|import|done|fail <job> …        for headless workers
  jobs                                     recent jobs

  <item> is i<id> (L<id> for local work), a PR number, or a worktree path; default: $PDK_ITEM or the worktree you are in.
  Posting replies and pushing happen in the web UI only.`;

async function main() {
  const [cmd, sub, ...rest] = argv;
  const o = opts(argv.slice(1));
  switch (cmd) {
    case undefined: case 'help': case '--help': case '-h': out(HELP); return;
    case 'doctor': {
      const ghOk = spawnSync('gh', ['auth', 'status'], { encoding: 'utf8' }).status === 0;
      let me = null; try { me = await G.login(); db.meta('login', me); } catch { /* offline */ }
      let t; try { t = tmux.session(); } catch (e) { t = `not available: ${e.message}`; }
      const s = serverInfo();
      out({ gh: ghOk ? `logged in as ${me}` : 'not logged in (gh auth login)', tmux: t, db: db.DB_PATH, server: s ? s.url : 'not running (pdk ui)',
        repos: db.repos().map((r) => `${r.slug}${r.enabled ? '' : ' (off)'}: ${r.checkout ? git.tilde(r.checkout) : 'no checkout'}, upstream ${r.upstream_remote || '-'}, push ${r.push_remote || '-'}${r.sync_error ? `, sync error: ${r.sync_error}` : ''}`) });
      return;
    }
    case 'serve': serve({ port: o.port ? Number(o.port) : null, open: !!o.open }); return;
    case 'ui': case 'url': {
      const s = cmd === 'ui' ? ensureServer(o.port) : serverInfo();
      if (!s) die('not running');
      out(s.urls.join('\n'));
      if (o.open) spawn('open', [s.url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
      return;
    }
    case 'repo': {
      if (sub === 'list' || !sub) { out(db.repos()); return; }
      if (sub === 'here') {
        const slug = o.slug || slugOfClone(process.cwd());
        if (!slug) die('no GitHub remote here');
        out(await addRepo(slug, { checkout: process.cwd() })); return;
      }
      if (sub === 'add') { out(await addRepo(rest[0], { checkout: o.checkout || null })); return; }
      if (sub === 'set') {
        if (process.env.PDK_JOB || process.env.PDK_ITEM) die('refused inside a session or job: the repository settings are mine to change');
        const r = db.repo(rest[0]);
        const cfg = { ...r.config };
        const ins = text(o, 'instructions');
        if (ins !== undefined) cfg.instructions = String(ins === true ? '' : ins).trim();
        if (o['context-command'] !== undefined) cfg.contextCommand = String(o['context-command'] === true ? '' : o['context-command']).trim();
        for (const k of ['instructions', 'contextCommand']) if (cfg[k] === '') delete cfg[k];
        db.run('UPDATE repos SET config = ? WHERE slug = ?', db.S(cfg), r.slug);
        out(db.repo(r.slug)); return;
      }
      die(`unknown: repo ${sub}`);
      return;
    }
    case 'sync': out(o.repo ? { [o.repo]: await desk.sync(o.repo) } : await desk.syncAll()); return;
    case 'list': {
      const rows = db.all(`SELECT id FROM items ${o.lane ? 'WHERE lane = ?' : `WHERE lane != 'done'`} ORDER BY lane, COALESCE(pr_updated_at, updated_at) DESC`, ...(o.lane ? [o.lane] : [])).map((r) => db.item(r.id));
      out(rows.length ? rows.map(line).join('\n') : 'nothing'); return;
    }
    case 'show': {
      const it = itemRef(sub);
      const fb = db.feedbackOf(it.id);
      out({ id: it.id, ref: db.label(it), title: it.title, url: it.url, state: it.state, lane: it.lane, branch: it.branch, base: it.base_ref, head: it.head_sha,
        ci: it.ci, failing: (it.facts.checks?.failing || []).map((c) => c.name), review: it.review_decision, mergeable: it.mergeable,
        worktree: it.worktree, branchStatus: it.worktree ? git.status(db.repo(it.repo), it) : null, tmux: tmux.info(it),
        feedback: { answer: fb.filter((f) => f.needs === 'answer').length, waiting: fb.filter((f) => f.needs === 'waiting').length, drafts: fb.filter((f) => f.reply).length } });
      return;
    }
    case 'feedback': {
      const it = itemRef(sub && !sub.startsWith('--') ? sub : undefined);
      const ids = o.ids ? String(o.ids).split(',').map(Number) : null;
      if (o.json) out(db.feedbackOf(it.id).filter((f) => (ids ? ids.includes(f.id) : o.all || f.needs !== 'none' || f.reply)));
      else out(work.feedbackText(it.id, { ids, all: !!o.all }));
      return;
    }
    case 'reply': {
      const body = text(o, 'body');
      if (!body?.trim()) die('give the reply with --body or --body-file');
      const cur = db.feedback(Number(sub));
      const by = process.env.PDK_JOB ? 'claude' : 'session';
      // A draft the human typed is theirs: the session's text goes beside it as a suggestion (unless --replace, which
      // only the human should ask for).
      if (cur.reply?.trim() && cur.reply_by === 'me' && !o.replace && by !== 'me') {
        const a = cur.assessment || {};
        db.update('feedback', cur.id, { assessment: db.S({ ...a, suggested: body, at: db.now() }), updated_at: db.now() });
        db.event(cur.item_id, `Suggested a reply for ${cur.author}'s ${cur.kind} beside the human's own draft (from the session)`);
        desk.archiveInstructions(cur.id, by);
        out(`feedback ${cur.id} has a draft the human wrote; saved yours as a suggestion beside it`); return;
      }
      const f = desk.setReply(cur.id, { reply: body, resolve: o.resolve ? true : undefined, by });
      desk.archiveInstructions(f.id, by);
      db.event(f.item_id, `Reply drafted for ${f.author}'s ${f.kind}${f.path ? ` on ${f.path}` : ''} (from the session)`);
      out(`saved the reply draft for feedback ${f.id}; it is posted only from the web UI`); return;
    }
    case 'comments': {
      const it = itemRef(sub && !sub.startsWith('--') ? sub : undefined);
      out(o.json ? changes.comments(it.id, { all: !!o.all }) : changes.commentsText(it.id, { all: !!o.all })); return;
    }
    case 'comment-done': {
      if (!sub || !/^\d+$/.test(sub)) die('give the comment id: pdk comment-done <id> --note "…"');
      const c = changes.done(Number(sub), text(o, 'note'));
      out(`comment ${c.id} on ${changes.where(c)} marked done`); return;
    }
    case 'ci-report': {
      const it = itemRef(sub && !sub.startsWith('--') ? sub : undefined);
      const s = ci.report(it.id, { outcome: o.outcome, summary: text(o, 'summary') || '', options: o.options || [] });
      out(`reported ${o.outcome} on ${db.label(it)}; ${s.status === 'decision' ? 'the question waits for the user in the desk' : s.watch ? `the desk ${s.status === 'push' ? (s.autoPush ? 'pushes the fix' : 'waits for the user to push the fix') : s.status === 'rerun' ? 'reruns the failed jobs' : 'watches the checks'} next` : 'it shows on the desk\'s CI panel'}`);
      return;
    }
    case 'ci': { const it = itemRef(sub); out({ ...ci.get(it.id), log: undefined }); return; }
    case 'brief': out(work.brief(itemRef(sub).id)); return;
    case 'terminals': {
      const kind = o.restart ? 'restart' : o['model-default'] ? 'model-default' : null;
      if (!kind) { out(terminals.list().map(({ pane, target, name, item, state, restart }) => ({ pane, target, name, item, state, restart }))); return; }
      if (process.env.PDK_JOB) die('refused inside a job');
      out(await terminals.send(kind, { panes: o.pane ? String(o.pane).split(',') : null })); return;
    }
    case 'context': out(work.repoNotes(itemRef(sub).id, { command: true }) || 'No instructions or context command for this repository.'); return;
    case 'new': {
      if (process.env.PDK_JOB) die('refused inside a job');
      const r = await work.newWork({ repo: o.repo, branch: o.branch, base: o.base, title: o.title, prompt: text(o, 'prompt') });
      if (!o['no-open']) r.session = await tmux.open(r.id, { mode: 'new', prompt: work.preset(r.id, 'new') });
      out(r); return;
    }
    case 'register': {
      const r = await work.register({ path: sub || process.cwd(), title: o.title || null });
      const adopted = desk.adoptConversation(r.id);
      if (adopted) r.conversation = { id: adopted.id, why: adopted.why };
      if (o.open === 'new') r.session = await tmux.open(r.id, { mode: 'new', prompt: work.preset(r.id, 'orient') });
      else if (o.open) { const it = db.item(r.id); const resume = git.claudeSessionExists(it.claude_session); r.session = await tmux.open(r.id, { mode: resume ? 'resume' : 'new', prompt: work.preset(r.id, resume ? 'adopted' : 'orient') }); }
      out(r); return;
    }
    case 'discover': out(work.discover()); return;
    case 'forget': work.forget(itemRef(sub).id); out('forgotten'); return;
    case 'worktree': {
      const it = itemRef(sub); const w = git.ensurePrWorktree(db.repo(it.repo), it);
      db.update('items', it.id, { worktree: w.path, worktree_owned: w.created ? 1 : w.path === it.worktree ? it.worktree_owned : 0 });
      if (!w.created) w.conversation = desk.adoptConversation(it.id);
      out(w); return;
    }
    case 'open': out(await ACTIONS.open({ id: itemRef(sub).id, mode: o.mode || null, prompt: text(o, 'prompt') || null, wait: true })); return;
    case 'shell': out(tmux.shell(itemRef(sub).id)); return;
    case 'send': out(await tmux.send(itemRef(sub).id, text(o, 'text'), { force: !!o.force })); return;
    case 'peek': out(tmux.peek(itemRef(sub).id, Number(o.lines || 60)).text); return;
    case 'post': case 'push': uiOnly(cmd); return;
    case 'jobs': out(db.all('SELECT id, item_id, type, status, created_at, finished_at FROM jobs ORDER BY id DESC LIMIT 30')); return;
    case 'job': {
      const id = Number(rest[0]);
      if (sub === 'show') { out(jobs.context(id)); return; }
      if (sub === 'import') { out(jobs.importAnswers(id, JSON.parse(fs.readFileSync(o.file === '-' || o.file === true || !o.file ? 0 : o.file, 'utf8')))); return; }
      if (sub === 'done') { jobs.finish(id, 'done', { summary: text(o, 'summary') || null }); out('done'); return; }
      if (sub === 'fail') { jobs.finish(id, 'failed', { error: o.reason || 'failed' }); out('failed'); return; }
      if (sub === 'log') { out(jobs.readLog(id).lines.map((l) => `[${l.kind}] ${l.text}`).join('\n')); return; }
      die(`unknown: job ${sub}`);
      return;
    }
    default: die(`unknown command ${cmd}\n\n${HELP}`);
  }
}

main().catch((e) => die(`error: ${e.message}`));
