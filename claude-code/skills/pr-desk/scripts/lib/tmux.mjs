// Interactive Claude Code sessions in tmux, one window per item, in the item's worktree. A shell pane split off to
// the right is tagged, so Send, Peek and the initial prompt always target Claude's pane, never the shell.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as db from './db.mjs';
import { claudeSessionExists, claudeConversations, claudeRunning } from './git.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SYSTEM_PROMPT = path.resolve(HERE, '..', '..', 'references', 'session-system-prompt.md');
export const PDK = path.resolve(HERE, '..', 'pdk.mjs');
const ROLE = '@pdk_role'; const SHELL = 'shell';
// The input box: a border line (the session name may sit in it), the prompt line, a border line.
const READY = /^[ \t]*─{8,}[^\n]*\n[ \t]*[>❯][^\n]*\n[ \t]*─{8,}|\? for shortcuts/m;
const NOT_READY = /trust this folder|one you trust|trust the files|Do you trust|Enter to confirm|Select login method|Press Enter to continue|Choose the text style/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function tmux(args, { input, check = true } = {}) {
  const r = spawnSync(process.env.PDK_TMUX || 'tmux', args, { encoding: 'utf8', input, timeout: 15_000 });
  if (check && r.status !== 0) throw new Error(`tmux ${args[0]} failed: ${(r.stderr || r.stdout || r.error?.message || '').trim()}`);
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

export function sessions() {
  const r = tmux(['list-sessions', '-F', '#{session_name}\t#{session_attached}'], { check: false });
  if (!r.ok) return null;
  return r.out.split('\n').filter(Boolean).map((l) => { const [name, att] = l.split('\t'); return { name, attached: att && att !== '0' }; });
}

/** The session for item windows: the setting, else the attached session, else the first one. */
export function session() {
  const list = sessions();
  if (!list) throw new Error('no tmux server is running: start tmux (e.g. `tmux new -s work`) and try again');
  const chosen = db.setting('tmuxSession');
  if (chosen) {
    if (!list.some((s) => s.name === chosen)) throw new Error(`tmux session "${chosen}" does not exist (have: ${list.map((s) => s.name).join(', ')}); change it in Settings`);
    return chosen;
  }
  const s = list.find((x) => x.attached) || list[0];
  if (!s) throw new Error('no tmux session found; start tmux first');
  return s.name;
}

// Windows are tagged with the desk and item they belong to: a stored window id can be reused by tmux after a restart.
const ITEM = '@pdk_item';
const CLAUDE = 'claude';
const tagOf = (id) => `${db.HOME}#${id}`;
export function windowAlive(win, id) {
  if (!win || id == null) return false;
  const r = tmux(['list-windows', '-a', '-F', `#{window_id}\t#{${ITEM}}`], { check: false });
  return r.ok && r.out.split('\n').includes(`${win}\t${tagOf(id)}`);
}
const tagWindow = (win, id) => tmux(['set-option', '-w', '-t', win, ITEM, tagOf(id)]);
// A window another tool started, whose Claude has the item's conversation open: the desk uses it but never closes it.
const SHARED = '@pdk_shared';
const isShared = (win) => tmux(['show-options', '-w', '-v', '-t', win, SHARED], { check: false }).out === '1';
function panes(win) {
  const r = tmux(['list-panes', '-t', win, '-F', `#{pane_id}\t#{${ROLE}}`], { check: false });
  return r.ok ? r.out.split('\n').filter(Boolean).map((l) => { const [id, role] = l.split('\t'); return { id, role: role || '' }; }) : [];
}
/** Claude's pane: the one tagged at launch; null when only the shell is left. */
export function claudePane(win) {
  return panes(win).find((x) => x.role === CLAUDE)?.id || null;
}
export function paneText(win, lines = 60) {
  const pane = claudePane(win); if (!pane) return '';
  const r = tmux(['capture-pane', '-p', '-J', '-t', pane, '-S', `-${Number(lines)}`], { check: false });
  return r.ok ? r.out : '';
}
export const claudeReady = (text) => READY.test(text) && !NOT_READY.test(text);

async function waitReady(win, id, timeoutMs = Number(process.env.PDK_CLAUDE_READY_TIMEOUT || 90) * 1000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (!windowAlive(win, id)) return false;
    if (claudeReady(paneText(win))) { await sleep(500); return true; }
    if (Date.now() >= end) return false;
    await sleep(1000);
  }
}

export async function paste(win, text, buffer) {
  const pane = claudePane(win);
  if (!pane) throw new Error(`Claude's pane in tmux window ${win} is closed`);
  tmux(['load-buffer', '-b', buffer, '-'], { input: text });
  tmux(['paste-buffer', '-p', '-d', '-b', buffer, '-t', pane]);
  await sleep(300); // let the TUI take the paste before Enter submits it
  tmux(['send-keys', '-t', pane, 'Enter']);
}

export function focus(win, sess) {
  tmux(['select-window', '-t', win], { check: false });
  if (sess) tmux(['switch-client', '-t', sess], { check: false });
}

/** What a window's shells and Claude see: the item, the engine and the desk's state directory. */
const envArgs = (it) => ['-e', `PDK_ITEM=i${it.id}`, '-e', `PDK=${PDK}`, '-e', `PDK_HOME=${db.HOME}`];
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const windowName = (it) => `${db.short(it)}-${it.branch || 'work'}`.replace(/[^\w.#-]+/g, '-').slice(0, 30);

/**
 * Open a window running claude in the item's worktree. mode: new (a fresh conversation with its own id), resume (the
 * item's conversation), continue (the most recent conversation Claude Code has for the directory, e.g. a worktree
 * registered after working in it).
 */
/**
 * The running claude processes that have this conversation open (resuming it twice would fork it): by Claude Code's
 * record of each process, else by the id on its command line (which is missing with --continue, and old after /clear).
 */
function openPids(sid) {
  if (!sid) return [];
  // Command lines can be long (whole scripts): the default 1 MB would cut the listing short.
  const r = spawnSync('ps', ['-eo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const running = claudeRunning(); const named = new RegExp(`--(resume|session-id)[ =]${sid}\\b`);
  return (r.stdout || '').split('\n').filter((l) => /\bclaude\b/.test(l)).map((l) => [l.trim().split(/\s+/)[0], l])
    .filter(([pid, l]) => (running.has(pid) ? running.get(pid).id === sid : named.test(l))).map(([pid]) => pid);
}
export const openElsewhere = (sid) => openPids(sid)[0] || null;
/** Whether a Claude in some tmux window has the conversation open, by Claude Code's records only (cheap, for views). */
export const openInTmux = (sid, running = claudeRunning()) => !!sid && [...running.values()].some((x) => x.id === sid && x.tmux);
/** The tmux pane that has the conversation open, or null. */
export const paneOfConversation = (sid) => openPids(sid).map(paneOfPid).find(Boolean) || null;

/** The tmux pane a process runs in (its own or an ancestor's pane process), or null when it is not in tmux. */
export function paneOfPid(pid) {
  const r = tmux(['list-panes', '-a', '-F', '#{pane_pid}\t#{pane_id}\t#{window_id}\t#{session_name}'], { check: false });
  if (!r.ok) return null;
  const panes = new Map(r.out.split('\n').filter(Boolean).map((l) => { const [ppid, pane, win, sess] = l.split('\t'); return [ppid, { pane, window: win, session: sess }]; }));
  const parent = new Map((spawnSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout || '').split('\n')
    .map((l) => l.trim().split(/\s+/)).filter((x) => x.length === 2).map(([a, b]) => [a, b]));
  for (let p = String(pid), n = 0; p && p !== '0' && p !== '1' && n < 50; p = parent.get(p), n++) if (panes.has(p)) return panes.get(p);
  return null;
}

/**
 * When the item's conversation is open in a Claude that runs in another tmux window (one another tool started), use
 * that window as the item's: tag it and Claude's pane, mark it shared so the desk never closes it. Null otherwise.
 */
export function adoptOpenWindow(it, sid = it.claude_session) {
  // Every process naming the conversation (a tmux server started with it on its command line names it too).
  const at = paneOfConversation(sid);
  if (!at) return null;
  tagWindow(at.window, it.id);
  tmux(['set-option', '-w', '-t', at.window, SHARED, '1']);
  tmux(['set-option', '-p', '-t', at.pane, ROLE, CLAUDE]);
  db.update('items', it.id, { tmux_session: at.session, tmux_window: at.window, updated_at: db.now(),
    ...(sid === it.claude_session ? {} : { claude_session: sid, claude_cwd: null }) });
  db.event(it.id, `The conversation ${String(sid).slice(0, 8)} is open in tmux window ${at.window} (${at.session}); the desk uses that window and leaves it open when done`);
  return at.window;
}

export function launch(it, { mode = 'new', model = null } = {}) {
  if (!it.worktree || !fs.existsSync(it.worktree)) throw new Error('the item has no worktree yet');
  const sess = session();
  // No --add-dir: an added directory makes Claude ask a trust question on every start, which blocks the initial prompt.
  const claude = [process.env.PDK_CLAUDE || 'claude'];
  let conv = null;
  const notOpen = (sid) => {
    const other = openElsewhere(sid);
    if (other) throw new Error(`the conversation ${sid.slice(0, 8)} is open in another Claude process (pid ${other}); close it there first, or start a new conversation`);
  };
  if (mode === 'resume') {
    if (!claudeSessionExists(it.claude_session)) throw new Error('the earlier conversation was not found');
    notOpen(it.claude_session);
    claude.push('--resume', it.claude_session); conv = it.claude_session;
  }
  else if (mode === 'continue') {
    // By its id rather than --continue, so it is the conversation that was checked.
    conv = claudeConversations(it.worktree, 1)[0]?.id || null;
    if (conv) { notOpen(conv); claude.push('--resume', conv); } else claude.push('--continue');
  }
  else { conv = crypto.randomUUID(); claude.push('--session-id', conv); }
  claude.push('--name', `${db.short(it)} ${it.branch || ''}`.trim());
  // A conversation that lives elsewhere (the session whose subagent made the worktree) resumes in its own directory,
  // with the PR worktree added to it.
  const away = mode === 'resume' && it.claude_cwd && fs.existsSync(it.claude_cwd) ? it.claude_cwd : null;
  if (away) claude.push('--add-dir', it.worktree);
  if (model) claude.push('--model', model);
  let cmd = claude.map(q).join(' ');
  if (fs.existsSync(SYSTEM_PROMPT)) cmd += ` --append-system-prompt "$(cat ${q(SYSTEM_PROMPT)})"`;
  const win = tmux(['new-window', '-d', '-P', '-F', '#{window_id}', '-t', `${sess}:`, '-n', windowName(it), '-c', away || it.worktree,
    ...envArgs(it), cmd]).out;
  tagWindow(win, it.id);
  tmux(['set-option', '-p', '-t', win, ROLE, CLAUDE]);
  db.update('items', it.id, { tmux_session: sess, tmux_window: win, claude_session: conv, claude_mode: mode, claude_cwd: away, launched_at: db.now(), updated_at: db.now() });
  focus(win, sess);
  db.event(it.id, `Claude ${mode === 'new' ? 'started' : mode === 'resume' ? 'resumed' : 'continued'} in tmux window ${windowName(it)} (${away ? `${away}, with the worktree ${it.worktree}` : it.worktree})`);
  return win;
}

/** Type the item's pending prompt into its Claude session once Claude takes input. */
export async function deliver(id, { wait = true } = {}) {
  const it = db.item(id);
  const file = path.join(db.itemDir(id), 'prompt.md');
  if (!fs.existsSync(file)) return 'none';
  if (!windowAlive(it.tmux_window, it.id)) { db.update('items', id, { prompt_state: 'not-ready' }); return 'not-ready'; }
  try {
    if (wait && !(await waitReady(it.tmux_window, it.id))) {
      db.update('items', id, { prompt_state: 'not-ready' });
      db.event(id, 'Claude did not become ready in its tmux window; the initial prompt is waiting for you', { level: 'attention' });
      return 'not-ready';
    }
    await paste(it.tmux_window, fs.readFileSync(file, 'utf8').trim(), `pdk-${id}`);
  } catch (e) {
    db.update('items', id, { prompt_state: 'failed' }); db.event(id, `sending the initial prompt failed: ${e.message}`, { level: 'error' });
    return 'failed';
  }
  fs.renameSync(file, path.join(db.itemDir(id), `prompt-sent-${Date.now()}.md`));
  db.update('items', id, { prompt_state: 'sent' });
  db.event(id, 'the prompt was typed into the Claude session');
  return 'sent';
}

/**
 * Bring the item's Claude window forward; when there is none, start one: resume the item's conversation when it
 * exists, else continue the directory's latest conversation, else a new one. prompt: typed in once Claude is ready.
 */
export async function open(id, { mode = null, prompt = null, model = null, background = false } = {}) {
  let it = db.item(id);
  if (windowAlive(it.tmux_window, it.id) && claudePane(it.tmux_window)) {
    focus(it.tmux_window, it.tmux_session);
    if (prompt) {
      if (!claudeReady(paneText(it.tmux_window, 25))) throw Object.assign(new Error('Claude is not at its input box (a question or a permission prompt is open); answer it in the window, then send again'), { code: 'NOT_READY' });
      await paste(it.tmux_window, prompt, `pdk-${id}`); db.event(id, 'you sent a message to the session');
    }
    return { window: it.tmux_window, started: false };
  }
  const chosen = mode || (claudeSessionExists(it.claude_session) ? 'resume' : 'new');
  // The conversation is open in another tool's tmux window: use that window rather than fork the conversation.
  const wanted = chosen === 'resume' ? it.claude_session : chosen === 'continue' ? claudeConversations(it.worktree, 1)[0]?.id : null;
  const shared = wanted ? adoptOpenWindow(it, wanted) : null;
  if (shared) {
    focus(shared, db.item(id).tmux_session);
    if (!prompt) return { window: shared, started: false, shared: true };
    fs.writeFileSync(path.join(db.itemDir(id), 'prompt.md'), `${prompt.trim()}\n`);
    db.update('items', id, { prompt_state: 'waiting' });
    if (background) { deliver(id).catch((e) => db.event(id, `sending the prompt failed: ${e.message}`, { level: 'error' })); return { window: shared, started: false, shared: true, prompt: 'waiting' }; }
    return { window: shared, started: false, shared: true, prompt: await deliver(id) };
  }
  if (prompt) fs.writeFileSync(path.join(db.itemDir(id), 'prompt.md'), `${prompt.trim()}\n`);
  const win = launch(it, { mode: chosen, model: model || db.setting('sessionModel') || null });
  it = db.item(id);
  let state = 'none';
  if (prompt) {
    db.update('items', id, { prompt_state: 'waiting' });
    // Claude takes a while to show its input box: type the prompt in once it does, without holding the caller.
    if (background) { state = 'waiting'; deliver(id).catch((e) => db.event(id, `sending the prompt failed: ${e.message}`, { level: 'error' })); } else state = await deliver(id);
  }
  return { window: win, started: true, mode: chosen, prompt: state };
}

/** A shell in the worktree, in a pane split off to the right of Claude's; made once, then selected. */
export function shell(id) {
  const it = db.item(id);
  if (!it.worktree || !fs.existsSync(it.worktree)) throw new Error('the item has no worktree');
  let win = it.tmux_window;
  if (!windowAlive(win, id)) {
    // No Claude window: a window with just the shell.
    const sess = session();
    win = tmux(['new-window', '-d', '-P', '-F', '#{window_id}', '-t', `${sess}:`, '-n', windowName(it), '-c', it.worktree, ...envArgs(it)]).out;
    tagWindow(win, id);
    tmux(['set-option', '-p', '-t', win, ROLE, SHELL]);
    db.update('items', id, { tmux_session: sess, tmux_window: win });
    focus(win, sess);
    db.event(id, `opened a shell window in ${it.worktree}`);
    return { pane: win, created: true };
  }
  let pane = panes(win).find((p) => p.role === SHELL)?.id;
  const created = !pane;
  if (created) {
    pane = tmux(['split-window', '-h', '-P', '-F', '#{pane_id}', '-t', claudePane(win) || win, '-c', it.worktree, ...envArgs(it)]).out;
    tmux(['set-option', '-p', '-t', pane, ROLE, SHELL]);
    db.event(id, `opened a shell in the worktree beside Claude (${it.worktree})`);
  }
  tmux(['select-pane', '-t', pane], { check: false });
  focus(win, it.tmux_session);
  return { pane, created };
}

export async function send(id, text, { force = false } = {}) {
  const it = db.item(id);
  text = String(text || '').trim();
  if (!text) throw new Error('nothing to send');
  if (!windowAlive(it.tmux_window, it.id) || !claudePane(it.tmux_window)) return open(id, { prompt: text, background: true });
  // Enter on a permission or trust question would answer it (usually "Yes"): only type into Claude's input box.
  if (!force && !claudeReady(paneText(it.tmux_window, 25))) {
    throw Object.assign(new Error('Claude is not at its input box (a question or a permission prompt is open); answer it in the window, then send again'), { code: 'NOT_READY' });
  }
  await paste(it.tmux_window, text, `pdk-${id}`);
  db.event(id, 'you sent a message to the session');
  return { window: it.tmux_window, started: false };
}

export function peek(id, lines = 80) {
  const it = db.item(id);
  if (!windowAlive(it.tmux_window, it.id)) return { alive: false, text: '' };
  const pane = claudePane(it.tmux_window);
  return { alive: true, claude: !!pane, ready: pane ? claudeReady(paneText(it.tmux_window, 25)) : false, text: pane ? paneText(it.tmux_window, lines) : '' };
}

export function close(id) {
  const it = db.item(id);
  if (windowAlive(it.tmux_window, it.id)) {
    if (isShared(it.tmux_window)) {
      // Another tool's window: only let go of it.
      for (const o of [ITEM, SHARED]) tmux(['set-option', '-w', '-u', '-t', it.tmux_window, o], { check: false });
      db.event(id, `Let go of the shared tmux window ${it.tmux_window} (left open)`);
    } else tmux(['kill-window', '-t', it.tmux_window], { check: false });
  }
  db.update('items', id, { tmux_window: null });
}

export function info(it) {
  const alive = windowAlive(it.tmux_window, it.id);
  return { alive, claude: alive ? !!claudePane(it.tmux_window) : false, shared: alive ? isShared(it.tmux_window) : false, session: it.tmux_session, window: it.tmux_window,
    elsewhere: !(alive && claudePane(it.tmux_window)) && openInTmux(it.claude_session),
    conversation: it.claude_session, resumable: claudeSessionExists(it.claude_session), promptState: it.prompt_state,
    dirConversations: it.worktree ? claudeConversations(it.worktree, 3) : [] };
}
