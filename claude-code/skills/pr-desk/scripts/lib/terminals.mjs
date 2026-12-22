// Every Claude Code session running in a tmux pane (the desk's own windows and any other), read from its screen: is
// it idle at an empty input box, and does it ask for /restart to apply an installed update. Commands such as /restart
// and /model default are typed only into idle panes, so a draft, a running turn or an open question is never touched.
import * as db from './db.mjs';
import { tmux } from './tmux.mjs';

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
