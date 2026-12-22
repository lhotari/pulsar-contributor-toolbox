// Every Claude Code session running in a tmux pane (the desk's own windows and any other), read from its screen: is
// it idle at an empty input box, and does it ask for /restart to apply an installed update. Commands such as /restart
// and /model default are typed only into idle panes, so a draft, a running turn or an open question is never touched.
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import * as db from './db.mjs';
import { tmux, openElsewhere, paneOfConversation } from './tmux.mjs';
import { claudeRunning } from './git.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BORDER = /^[ \t]*─{8,}/;
const PROMPT = /^[ \t]*[>❯]/;
const NOT_READY = /trust this folder|one you trust|trust the files|Do you trust|Enter to confirm|Select login method|Press Enter to continue|Choose the text style/i;
// "✽ Booping… (28s · ↓ 2.4k tokens)", "· Compacting conversation…": a turn in progress. "✻ Cooked for 3m" is done.
const BUSY = /^[ \t]*\S[ \t]+[^\n]*…[ \t]*(\(|$)|esc to interrupt/m;
const RESTART = /\/restart to (apply|update|finish)|restart to apply|restart required/i;
// The claude binary shows as `claude`, as its version (2.1.346) or as node.
const CLAUDE_CMD = /^(claude|node|\d+\.\d+\.\d+)$/;
export const COMMANDS = { restart: '/restart', 'model-default': '/model default' };

/** One screen line's text, without what is drawn dim or grey (placeholder hints in the input box). */
function visible(line, { ghost = false } = {}) {
  let out = ''; let dim = false; let grey = false;
  const re = /\x1b\[([0-9;]*)m|\x1b\][^\x07]*\x07|\x1b[^[\]]/g; let last = 0; let m;
  const take = (s) => { if (!ghost || !(dim || grey)) out += s; };
  while ((m = re.exec(line))) {
    take(line.slice(last, m.index)); last = re.lastIndex;
    if (m[1] === undefined) continue;
    const p = m[1] === '' ? [0] : m[1].split(';').map(Number);
    for (let i = 0; i < p.length; i++) {
      const c = p[i];
      if (c === 0) { dim = false; grey = false; } else if (c === 2) dim = true; else if (c === 22) dim = false;
      else if (c === 39) grey = false; else if (c === 90 || c === 37) grey = true; else if ((c >= 30 && c <= 36) || (c >= 91 && c <= 97)) grey = false;
      else if (c === 38 && p[i + 1] === 5) { const n = p[i + 2]; grey = n === 8 || (n >= 239 && n <= 250); i += 2; }
      else if (c === 38 && p[i + 1] === 2) { const [r, g, b] = p.slice(i + 2, i + 5); grey = r === g && g === b && r >= 80 && r <= 170; i += 4; }
    }
  }
  take(line.slice(last));
  return out;
}

/**
 * What a captured screen (with escapes, tmux capture-pane -e) shows: state is idle (an empty input box, no turn
 * running), typing (text in the input box), busy (a turn running), question (a prompt or menu instead of the input
 * box) or unknown; restart is true when the status line asks for /restart.
 */
export function screenState(raw) {
  const lines = String(raw || '').replace(/\s+$/, '').split('\n');
  const plain = lines.map((l) => visible(l));
  let bottom = -1;
  for (let i = plain.length - 1; i > 0; i--) if (BORDER.test(plain[i])) { bottom = i; break; }
  let top = -1;
  for (let i = bottom - 1; i >= 0; i--) if (BORDER.test(plain[i])) { top = i; break; }
  const restart = RESTART.test(plain.slice(Math.max(0, bottom)).join('\n'));
  if (bottom < 0 || top < 0 || !PROMPT.test(plain[top + 1] || '')) return { state: NOT_READY.test(plain.join('\n')) ? 'question' : 'unknown', restart };
  if (NOT_READY.test(plain.slice(Math.max(0, top - 15)).join('\n'))) return { state: 'question', restart };
  const input = lines.slice(top + 1, bottom).map((l) => visible(l, { ghost: true })).join('\n').replace(/^[ \t]*[>❯]/, '').replace(/[\s\u00a0]+/g, '');
  const above = plain.slice(Math.max(0, top - 8), top).join('\n');
  const state = BUSY.test(above) ? 'busy' : input ? 'typing' : 'idle';
  return { state, restart };
}

const capture = (pane) => { const r = tmux(['capture-pane', '-p', '-e', '-J', '-t', pane], { check: false }); return r.ok ? r.out : null; };

/** Every tmux pane that runs Claude Code, with its screen state; item is set for the desk's own windows. */
export function list() {
  const r = tmux(['list-panes', '-a', '-F', ['#{pane_id}', '#{window_id}', '#{session_name}', '#{window_index}', '#{window_name}', '#{pane_current_command}', '#{@pdk_item}', '#{pane_current_path}'].join('\t')], { check: false });
  if (!r.ok) return [];
  const own = `${db.HOME}#`;
  const out = [];
  for (const l of r.out.split('\n').filter(Boolean)) {
    const [pane, win, session, index, name, cmd, tag, cwd] = l.split('\t');
    if (!CLAUDE_CMD.test(cmd)) continue;
    const raw = capture(pane); if (raw == null) continue;
    const s = screenState(raw);
    if (s.state === 'unknown' && cmd === 'node') continue; // some other node program
    out.push({ pane, window: win, session, target: `${session}:${index}`, name, cwd, item: tag?.startsWith(own) ? Number(tag.slice(own.length)) : null, ...s });
  }
  return out;
}

const paneId = (pane) => { if (!/^%\d+$/.test(String(pane))) throw new Error(`not a tmux pane id: ${pane}`); return String(pane); };

/** Bring a pane forward in tmux: its window, the pane itself, and its session in the attached client. */
export function show(pane) {
  pane = paneId(pane);
  const r = tmux(['display-message', '-p', '-t', pane, '#{session_name}\t#{window_id}'], { check: false });
  if (!r.ok || !r.out) throw new Error(`the pane ${pane} is closed`);
  const [session, win] = r.out.split('\t');
  tmux(['select-window', '-t', win], { check: false });
  tmux(['select-pane', '-t', pane], { check: false });
  tmux(['switch-client', '-t', session], { check: false });
  return { pane, window: win, session };
}

// The worktree shell panes the desks split beside Claude (pr-desk and other tools tag them the same way).
const SHELL_ROLES = ['@pdk_role', '@psec_role'];

/**
 * The conversation a pane's Claude has open: Claude Code's record of the running process (sessions/<pid>.json, which
 * follows /clear and /resume), else the --resume or --session-id it was started with. Null when neither is found.
 */
export function conversationOf(pane) {
  const pid = tmux(['display-message', '-p', '-t', pane, '#{pane_pid}'], { check: false }).out;
  if (!pid) return null;
  const ps = spawnSync('ps', ['-eo', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).stdout || '';
  const procs = ps.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: m[1], ppid: m[2], cmd: m[3] }));
  // The pane's process and the processes below it, nearest first.
  const tree = [pid]; for (let i = 0; i < tree.length && tree.length < 200; i++) for (const p of procs) if (p.ppid === tree[i]) tree.push(p.pid);
  const running = claudeRunning();
  for (const p of tree) if (running.has(p)) { const { id, cwd, title } = running.get(p); return { id, cwd, title }; }
  for (const p of tree) {
    const m = /\bclaude\b.*--(?:resume|session-id)[ =]([0-9a-f-]{36})\b/.exec(procs.find((x) => x.pid === p)?.cmd || '');
    if (m) return { id: m[1], cwd: null, title: null };
  }
  return null;
}

// Sessions closed from Terminals, newest first, so they can be resumed.
const CLOSED = 'terminalsClosed';
export const closedList = () => db.J(db.meta(CLOSED), []);
const saveClosed = (list) => db.meta(CLOSED, JSON.stringify(list.slice(0, 20)));
export function forgetClosed(at) { saveClosed(closedList().filter((e) => e.at !== at)); }

/**
 * Resume a closed session that belongs to no desk item: claude --resume in a new tmux window in its directory. The
 * desk's own items are resumed through their Start button instead (the server's terminal-resume does that).
 */
export function resume(e, { session = null } = {}) {
  if (!e.conversation) throw new Error('the closed session\'s conversation is not known; start Claude in its directory yourself');
  // Opened again in the meantime: switch to it rather than fork the conversation.
  const at = paneOfConversation(e.conversation);
  if (at) { show(at.pane); forgetClosed(e.at); return { window: at.window, started: false, resumed: e.conversation }; }
  const other = openElsewhere(e.conversation);
  if (other) throw new Error(`the conversation ${e.conversation.slice(0, 8)} is already open in another Claude process (pid ${other})`);
  const dir = e.cwd && fs.existsSync(e.cwd) ? e.cwd : os.homedir();
  const sess = session || (tmux(['has-session', '-t', e.session], { check: false }).ok ? e.session : null);
  const cmd = [process.env.PDK_CLAUDE || 'claude', '--resume', e.conversation].map((s) => `'${String(s).replace(/'/g, `'\\''`)}'`).join(' ');
  const win = tmux(['new-window', '-P', '-F', '#{window_id}', ...(sess ? ['-t', `${sess}:`] : []), '-n', e.name || 'claude', '-c', dir, cmd]).out;
  if (sess) tmux(['switch-client', '-t', sess], { check: false });
  forgetClosed(e.at);
  return { window: win, started: true, resumed: e.conversation };
}

/**
 * End the Claude session in a pane (its conversation is kept and can be resumed). The whole window goes when nothing
 * but a tagged worktree shell is left in it. A session that is not idle (working, text typed, a question open) is
 * closed only with force.
 */
export function close(pane, { force = false } = {}) {
  pane = paneId(pane);
  const r = tmux(['display-message', '-p', '-t', pane, '#{window_id}\t#{window_name}\t#{@pdk_item}'], { check: false });
  if (!r.ok || !r.out) throw new Error(`the pane ${pane} is closed`);
  const [win, name, tag] = r.out.split('\t');
  const now = screenState(capture(pane)).state;
  if (now !== 'idle' && !force) throw Object.assign(new Error(`the session is not idle (${now}); close it anyway?`), { code: 'NOT_IDLE' });
  const fmt = ['#{pane_id}', ...SHELL_ROLES.map((o) => `#{${o}}`)].join('\t');
  const others = tmux(['list-panes', '-t', win, '-F', fmt], { check: false }).out.split('\n').filter(Boolean)
    .map((l) => l.split('\t')).filter(([id]) => id !== pane);
  const whole = others.every(([, ...roles]) => roles.includes('shell'));
  const conv = conversationOf(pane);
  const own = `${db.HOME}#`;
  const item = tag?.startsWith(own) ? Number(tag.slice(own.length)) : null;
  const where = tmux(['display-message', '-p', '-t', pane, '#{session_name}\t#{window_index}\t#{pane_current_path}'], { check: false }).out.split('\t');
  saveClosed([{ at: db.now(), name, session: where[0], target: `${where[0]}:${where[1]}`, cwd: conv?.cwd || where[2] || null,
    conversation: conv?.id || null, title: conv?.title || null, item }, ...closedList()]);
  tmux(whole ? ['kill-window', '-t', win] : ['kill-pane', '-t', pane]);
  if (item) db.event(item, `closed the Claude session in tmux (${whole ? `window ${name}` : `pane ${pane}`}) from Terminals`);
  return { pane, window: win, closed: whole ? 'window' : 'pane', state: now };
}

/** What a pane shows, with some scrollback. */
export function peek(pane, lines = 150) {
  pane = paneId(pane);
  const r = tmux(['capture-pane', '-p', '-J', '-t', pane, '-S', `-${Number(lines) || 150}`], { check: false });
  return r.ok ? { alive: true, text: r.out } : { alive: false, text: '' };
}

/**
 * Type a command into idle Claude panes: kind restart goes only to the panes that ask for /restart, model-default to
 * every idle one; panes narrows it to the given pane ids. Each pane is checked again just before typing.
 */
export async function send(kind, { panes = null } = {}) {
  const text = COMMANDS[kind];
  if (!text) throw new Error(`unknown command ${kind}`);
  const sent = []; const skipped = [];
  for (const p of list()) {
    if (panes && !panes.includes(p.pane)) continue;
    if (kind === 'restart' && !p.restart) continue;
    const now = screenState(capture(p.pane));
    if (now.state !== 'idle') { skipped.push({ ...p, why: now.state }); continue; }
    const buf = `pdk-term-${p.pane.replace(/\W/g, '')}`;
    tmux(['load-buffer', '-b', buf, '-'], { input: text });
    tmux(['paste-buffer', '-p', '-d', '-b', buf, '-t', p.pane]);
    await sleep(300);
    tmux(['send-keys', '-t', p.pane, 'Enter']);
    sent.push(p);
    if (p.item) db.event(p.item, `typed ${text} into the Claude session`);
  }
  return { command: text, sent: sent.map((p) => ({ pane: p.pane, target: p.target, name: p.name })), skipped: skipped.map((p) => ({ pane: p.pane, target: p.target, name: p.name, why: p.why })) };
}
