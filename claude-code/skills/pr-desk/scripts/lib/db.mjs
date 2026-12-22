// SQLite state for the PR desk: my pull requests (and local work that has no PR yet), the review feedback on them,
// the reply drafts I post, their worktrees and tmux sessions, and Claude jobs.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const HOME = process.env.PDK_HOME || path.join(os.homedir(), '.claude', 'pr-desk');
export const DB_PATH = process.env.PDK_DB || path.join(HOME, 'desk.sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
-- A repository whose PRs (authored by me) the desk follows, and the local clone that holds their worktrees.
CREATE TABLE IF NOT EXISTS repos (
  slug TEXT PRIMARY KEY,
  checkout TEXT,                        -- main clone; worktrees are added to it
  upstream_remote TEXT,                 -- remote that points at slug (fetch base branches from it)
  push_remote TEXT,                     -- remote new branches are pushed to (my fork); NULL: upstream_remote
  enabled INTEGER NOT NULL DEFAULT 1,
  config TEXT NOT NULL DEFAULT '{}',    -- worktreeRoot, baseBranch, ignoreAuthors, instructions, contextCommand
  synced_at TEXT, sync_error TEXT,
  created_at TEXT NOT NULL
);
-- One piece of my work: an open (or recently closed) PR, or a local branch in a worktree that has no PR yet.
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo TEXT NOT NULL,
  number INTEGER,                       -- NULL while local-only
  title TEXT NOT NULL,
  url TEXT,
  state TEXT NOT NULL DEFAULT 'LOCAL',  -- LOCAL | OPEN | CLOSED | MERGED
  draft INTEGER NOT NULL DEFAULT 0,
  branch TEXT,                          -- head branch name
  head_repo TEXT,                       -- owner/name the head branch lives in
  base_ref TEXT,
  head_sha TEXT,
  ci TEXT,                              -- SUCCESS | FAILURE | ERROR | PENDING | EXPECTED | NULL
  review_decision TEXT,                 -- APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | NULL
  mergeable TEXT,                       -- MERGEABLE | CONFLICTING | UNKNOWN
  facts TEXT NOT NULL DEFAULT '{}',     -- checks, reviewers, labels, sizes, last push
  lane TEXT NOT NULL DEFAULT 'waiting',
  hold TEXT, hold_until TEXT, hold_mark TEXT,
  note TEXT,                            -- private
  prompt TEXT,                          -- initial prompt of new work (local items)
  worktree TEXT,
  worktree_owned INTEGER NOT NULL DEFAULT 0, -- the desk created it (it may remove it)
  tmux_session TEXT, tmux_window TEXT,
  claude_session TEXT, claude_mode TEXT, -- mode: new | resume | continue | adopted (found, not yet resumed by the desk)
  claude_cwd TEXT,                      -- where the conversation lives when not in the worktree (a subagent's parent)
  prompt_state TEXT,                    -- waiting | sent | not-ready | failed
  launched_at TEXT,
  pr_updated_at TEXT, synced_at TEXT, seen_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS items_pr ON items (repo, number) WHERE number IS NOT NULL;
-- Review feedback on a PR: a review thread, a review's body, or a conversation comment by someone else. The reply
-- draft lives here until I post it from the web UI.
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL,
  kind TEXT NOT NULL,                   -- thread | review | comment
  gh_id TEXT NOT NULL,                  -- thread node id, review node id, comment node id
  first_db_id INTEGER,                  -- thread: REST id of its first comment (replies go there)
  path TEXT, line INTEGER, url TEXT,
  start_line INTEGER, side TEXT,         -- thread: first line of a range; LEFT (the base's lines) | RIGHT
  line_commit TEXT,                     -- thread: the commit its lines refer to when outdated (NULL: the PR head)
  author TEXT,                          -- who started it
  last_author TEXT, last_id TEXT, last_at TEXT,
  resolved INTEGER NOT NULL DEFAULT 0, outdated INTEGER NOT NULL DEFAULT 0,
  review_state TEXT,                    -- review: APPROVED | CHANGES_REQUESTED | COMMENTED
  conversation TEXT NOT NULL DEFAULT '[]', -- [{author, body, at, url, id}]
  needs TEXT NOT NULL DEFAULT 'none',   -- answer | waiting | none (after my "handled" mark)
  gh_needs TEXT NOT NULL DEFAULT 'none',-- the same, from GitHub alone
  handled_mark TEXT,                    -- last_id when I marked it handled without replying
  reply TEXT, reply_by TEXT,            -- me | claude | session
  reply_base TEXT,                      -- last_id the reply answers
  reply_at TEXT,                        -- when the reply text was last written (newer commits may outdate it)
  resolve INTEGER NOT NULL DEFAULT 0,   -- resolve the thread after posting
  assessment TEXT,                      -- JSON {verdict, plan, evidence} from Claude
  instructions TEXT,                    -- my instructions to Claude for this piece (private; sent with its prompts)
  instructions_sent TEXT,               -- the instructions a prompt carried, until Claude drafts the reply
  instructions_log TEXT,                -- JSON [{text, at, by}]: earlier instructions, archived once Claude drafted on them
  posted_url TEXT, posted_at TEXT, error TEXT,
  gone INTEGER NOT NULL DEFAULT 0,      -- no longer on GitHub
  seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (item_id, gh_id)
);
-- My comments on the local changes of an item (the diff of its worktree against the PR head, before they are
-- committed and pushed). Sent to the item's Claude session, which revises the changes and marks each one done.
CREATE TABLE IF NOT EXISTS change_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  side TEXT NOT NULL DEFAULT 'RIGHT',   -- RIGHT: the worktree's line; LEFT: the old line (a removed one)
  line INTEGER,                         -- NULL: about the whole file
  start_line INTEGER,                   -- a range start_line..line
  code TEXT,                            -- the commented diff lines when the comment was made ("+ text" / "- text" / "  text")
  body TEXT NOT NULL,
  scope TEXT,                           -- the diff it was made on: local | uncommitted | base
  state TEXT NOT NULL DEFAULT 'draft',  -- draft | sent | done
  note TEXT,                            -- Claude's note when it marks the comment done
  sent_at TEXT, done_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL,
  type TEXT NOT NULL,                   -- answers | ask
  status TEXT NOT NULL DEFAULT 'queued',-- queued | running | done | failed | cancelled
  args TEXT NOT NULL DEFAULT '{}',
  result TEXT,
  dir TEXT, pid INTEGER, claude_session TEXT, log_path TEXT,
  created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  item_id INTEGER, job INTEGER,
  level TEXT NOT NULL DEFAULT 'info',   -- info | warn | error | attention
  message TEXT NOT NULL
);
`;

let handle = null;
export function open() {
  if (handle) return handle;
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  handle = new DatabaseSync(DB_PATH);
  handle.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  handle.exec(SCHEMA);
  // Columns added after the first release.
  const cols = new Set(handle.prepare('PRAGMA table_info(items)').all().map((c) => c.name));
  if (!cols.has('claude_cwd')) handle.exec('ALTER TABLE items ADD COLUMN claude_cwd TEXT');
  const fcols = new Set(handle.prepare('PRAGMA table_info(feedback)').all().map((c) => c.name));
  for (const [c, t] of [['instructions', 'TEXT'], ['instructions_sent', 'TEXT'], ['instructions_log', 'TEXT'], ['reply_at', 'TEXT'], ['start_line', 'INTEGER'], ['side', 'TEXT'], ['line_commit', 'TEXT']]) if (!fcols.has(c)) handle.exec(`ALTER TABLE feedback ADD COLUMN ${c} ${t}`);
  return handle;
}

export const now = () => new Date().toISOString();
export const S = (v) => JSON.stringify(v ?? null);
export function J(s, dflt = null) { if (s == null) return dflt; try { return JSON.parse(s); } catch { return dflt; } }
export const all = (sql, ...a) => open().prepare(sql).all(...a);
export const get = (sql, ...a) => open().prepare(sql).get(...a);
export const run = (sql, ...a) => open().prepare(sql).run(...a);
export function tx(fn) {
  const d = open(); d.exec('BEGIN IMMEDIATE');
  try { const r = fn(); d.exec('COMMIT'); return r; } catch (e) { d.exec('ROLLBACK'); throw e; }
}

export function event(itemId, message, { level = 'info', job = null } = {}) {
  run('INSERT INTO events (at, item_id, job, level, message) VALUES (?,?,?,?,?)', now(), itemId ?? null, job, level, String(message));
}

export function meta(key, value) {
  if (value === undefined) return get('SELECT value FROM meta WHERE key = ?', key)?.value ?? null;
  if (value === null) { run('DELETE FROM meta WHERE key = ?', key); return null; }
  run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));
  return value;
}

/** Desk-wide settings: tmux session, worker model, ... */
export function setting(key, value) {
  return value === undefined ? meta(`setting:${key}`) : meta(`setting:${key}`, value === '' ? null : value);
}

export function repo(slug) {
  const r = get('SELECT * FROM repos WHERE slug = ?', slug);
  if (!r) throw new Error(`repository ${slug} is not on the desk; add it: pdk repo add ${slug} --checkout <clone>`);
  return { ...r, config: J(r.config, {}) };
}
export const repos = () => all('SELECT * FROM repos ORDER BY slug').map((r) => ({ ...r, config: J(r.config, {}) }));

export function item(id) {
  const i = get('SELECT * FROM items WHERE id = ?', Number(id));
  if (!i) throw new Error(`no item ${id}`);
  return { ...i, facts: J(i.facts, {}), hold_mark: J(i.hold_mark) };
}
export function itemByPr(repoSlug, number) {
  const i = get('SELECT id FROM items WHERE repo = ? AND number = ?', repoSlug, Number(number));
  return i ? item(i.id) : null;
}
export function itemByBranch(repoSlug, branch) {
  const i = get(`SELECT id FROM items WHERE repo = ? AND branch = ? ORDER BY (state = 'OPEN') DESC, (state = 'LOCAL') DESC, id DESC LIMIT 1`, repoSlug, branch);
  return i ? item(i.id) : null;
}

export function feedback(id) {
  const f = get('SELECT * FROM feedback WHERE id = ?', Number(id));
  if (!f) throw new Error(`no feedback ${id}`);
  return { ...f, conversation: J(f.conversation, []), assessment: J(f.assessment), instructions_log: J(f.instructions_log, []) };
}
export const feedbackOf = (itemId, { gone = false } = {}) =>
  all(`SELECT id FROM feedback WHERE item_id = ? ${gone ? '' : 'AND gone = 0'} ORDER BY seq, id`, itemId).map((r) => feedback(r.id));

export function update(table, id, fields) {
  const keys = Object.keys(fields); if (!keys.length) return;
  run(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => fields[k]), Number(id));
}

/** Scratch directory of an item: job dirs, briefs, prompts. */
export function itemDir(id) {
  const d = path.join(HOME, 'items', String(id));
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export const label = (it) => (it.number ? `${it.repo}#${it.number}` : `${it.repo} ${it.branch || `L${it.id}`}`);
export const short = (it) => (it.number ? `#${it.number}` : `L${it.id}`);
