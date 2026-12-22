// Per-repository context for Claude, from the repository's settings: instructions of my own for its PRs (they go
// into the brief, the session prompts and the drafting jobs), and a context command whose output tells Claude more
// about one PR or piece of work (for example by looking it up in another tool). The desk only passes them through.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import * as db from './db.mjs';

const MAX = 24000;
const TIMEOUT = 30000;

export const instructions = (repo) => String(repo?.config?.instructions || '').trim();
export const hasCommand = (repo) => !!String(repo?.config?.contextCommand || '').trim();

/** The environment a context command gets: what identifies the work. */
export function env(it) {
  return { PDK_ITEM: String(it.id), PDK_REPO: it.repo || '', PDK_PR: it.number ? String(it.number) : '', PDK_PR_URL: it.url || '',
    PDK_BRANCH: it.branch || '', PDK_BASE: it.base_ref || '', PDK_HEAD: it.head_sha || '', PDK_WORKTREE: it.worktree || '' };
}

/** Run the repository's context command for an item: { text } (empty when it printed nothing), { error }, or null without one. */
export function run(it, repo = db.repo(it.repo)) {
  const cmd = String(repo?.config?.contextCommand || '').trim();
  if (!cmd) return null;
  const cwd = [it.worktree, repo.checkout].find((d) => d && fs.existsSync(d)) || process.cwd();
  const r = spawnSync('/bin/sh', ['-c', cmd], { cwd, encoding: 'utf8', timeout: TIMEOUT, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, ...env(it) } });
  if (r.error) return { error: r.error.code === 'ETIMEDOUT' ? `timed out after ${TIMEOUT / 1000}s` : r.error.message };
  if (r.status !== 0) return { error: `exit ${r.status}${r.stderr?.trim() ? `: ${r.stderr.trim().slice(0, 400)}` : ''}` };
  let text = String(r.stdout || '').trim();
  if (text.length > MAX) text = `${text.slice(0, MAX)}\n… (cut at ${MAX} characters)`;
  return { text };
}

/**
 * The repository's section for a prompt or brief: its instructions, and the context command's output (command: true)
 * or where to read it (hint: a command line), so prompts typed into a session do not repeat it every time.
 */
export function section(it, { command = true, hint = null } = {}) {
  const repo = db.repo(it.repo);
  const out = [];
  const text = instructions(repo);
  if (text) out.push(`## My instructions for ${it.repo}`, '', 'They apply to all work on this repository and override the general rules where they differ.', '', text);
  if (hasCommand(repo)) {
    if (command) {
      const r = run(it, repo);
      if (r?.error) out.push('', '## Context for this work', '', `(The repository's context command failed: ${r.error}. Tell me; don't work around it.)`);
      else if (r?.text) out.push('', '## Context for this work', '', r.text);
    } else if (hint) out.push('', `More context for this work: \`${hint}\` (read it once if you have not).`);
  }
  return out.join('\n').trim();
}
