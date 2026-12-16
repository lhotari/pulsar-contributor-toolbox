// CI on a PR: "Investigate CI and fix" (one round in the PR's Claude session) and "Take CI to green" (a watch: the
// desk polls the checks, sends each new failure to the session, pushes the small fixes Claude commits, reruns the
// jobs Claude finds flaky, and stops for the human when a fix needs a larger decision). Claude reports each round with
// `pdk ci-report`; pushing and rerunning are the desk's, on the human's click that started the watch.
import fs from 'node:fs';
import * as db from './db.mjs';
import * as desk from './desk.mjs';
import * as git from './git.mjs';
import * as P from './prt.mjs';
import { PDK } from './tmux.mjs';

export const OUTCOMES = ['fixed', 'flaky', 'decide', 'none'];
const SYNC_EVERY = 2 * 60_000;       // how often a watched PR is re-read from GitHub
const SILENT_AFTER = 2 * 3600_000;   // a round Claude has not reported on for this long asks the human

const KEY = (id) => `ci-${id}`;
const blank = () => ({ watch: false, status: 'idle', rounds: 0, log: [] });

/** The CI state of an item: the watch (if any), Claude's latest report, an open question for the human. */
export function get(id) {
  const s = db.J(db.meta(KEY(id)));
  return s ? { ...blank(), ...s } : blank();
}
function put(id, s) {
  s.log = (s.log || []).slice(-30);
  db.meta(KEY(id), JSON.stringify(s));
  return s;
}
function note(id, s, text, level = 'info') {
  s.log = [...(s.log || []), { at: db.now(), text }];
  db.event(id, `CI: ${text}`, { level });
}

/** What the current failures are: a round is sent once per head and set of failing jobs (a rerun makes new jobs). */
function failKey(it) {
  const f = it.facts?.checks?.failing || [];
  const conflict = it.mergeable === 'CONFLICTING';
  if (!f.length && !conflict) return null;
  return `${it.head_sha}|${conflict ? 'conflict|' : ''}${f.map((x) => `${x.name}@${x.url || ''}`).sort().join(',')}`;
}

/** The prompt of a CI round (also the "Investigate and fix the failing CI" preset). */
export function prompt(id, { text = '', watch = null } = {}) {
  const it = db.item(id);
  const f = it.facts?.checks?.failing || [];
  const failing = f.length ? f.map((x) => `- ${x.name}${x.url ? ` ${x.url}` : ''}`).join('\n') : '- none reported as failing right now (look at the PR checks)';
  const conflict = it.mergeable === 'CONFLICTING'
    ? `\nThe PR also conflicts with its base: merge the latest ${db.repo(it.repo).upstream_remote || 'origin'}/${it.base_ref || 'master'} into this branch when the conflicts are mechanical (a merge, never a rebase); else that is a decision for me.` : '';
  const r = (o, what) => `  node ${PDK} ci-report i${id} --outcome ${o} --summary "…"${o === 'decide' ? ' --options "first option|second option"' : ''}   ${what}`;
  const round = watch ? `This is round ${watch.rounds} of taking this PR's CI to green: ${watch.autoPush ? 'the desk pushes the fix commits you report, then watches the checks again' : 'I push the fix commits you report'}${watch.rerunFlaky ? ', and reruns the failed jobs you report as flaky' : ''}.\n\n` : '';
  return `${round}CI fails on ${db.label(it)} (head ${String(it.head_sha || '').slice(0, 10)}):\n${failing}${conflict}

Investigate each failure (the investigate-ci skill downloads the logs and test reports) and decide what it is:
- Caused by this change, with a small and clear fix (a compile error, checkstyle/spotless/license header, a missing import or dependency declaration, a test this change broke where the intent is obvious): fix it here with a new commit (never amend or rewrite pushed commits), after running the failing check's command or the closest tests locally.
- Flaky or unrelated to this change (fails on the base too, a known flaky test, an infrastructure or runner error): don't change code.
- Anything that needs a larger decision: changing the approach or behaviour of the change, a large rework, disabling, skipping or loosening a test, a fix outside this PR's scope, or when you are not sure: don't change code; explain what you found and the options.

Don't push, don't rerun workflows and don't post on GitHub: the desk does that. When you are done, report with one of:
${r('fixed', '(fixes committed, the worktree clean; when other failures were flaky, still "fixed": the push reruns every check)')}
${r('flaky', '(nothing to fix in this change; the failed jobs should be rerun)')}
${r('decide', '(a question for me: what you found and the options)')}
${r('none', '(nothing failing any more, or nothing to do)')}${text?.trim() ? `\n\nMy instructions:\n${text.trim()}` : ''}`;
}

/** Claude's report on a round. */
export function report(id, { outcome, summary = '', options = [] }) {
  if (!OUTCOMES.includes(outcome)) throw new Error(`--outcome is one of ${OUTCOMES.join(', ')}`);
  const it = db.item(id); const s = get(id);
  s.report = { outcome, summary: String(summary || '').trim(), at: db.now(), head: it.head_sha };
  note(id, s, `Claude reports ${outcome}${s.report.summary ? `: ${s.report.summary.split('\n')[0].slice(0, 200)}` : ''}`, outcome === 'decide' ? 'attention' : 'info');
  if (outcome === 'decide') {
    s.question = { text: s.report.summary || 'Claude asks how to go on with CI.', at: db.now(), by: 'claude',
      options: (Array.isArray(options) ? options : String(options || '').split('|')).map((o) => String(o).trim()).filter(Boolean).map((label) => ({ label, action: 'send' })) };
    s.status = 'decision';
  } else if (s.watch) {
    s.question = null;
    s.status = outcome === 'fixed' ? 'push' : outcome === 'flaky' ? (s.rerunFlaky ? 'rerun' : 'decision') : 'ci';
    if (outcome === 'flaky' && !s.rerunFlaky) s.question = { text: `Claude found nothing to fix in this change: ${s.report.summary || 'the failures look flaky or unrelated'}`, at: db.now(), by: 'desk',
      options: [{ label: 'Rerun the failed jobs', action: 'rerun' }, { label: 'Stop watching', action: 'stop' }] };
  } else {
    s.question = null; s.status = 'idle';
  }
  return put(id, s);
}

/** Start taking CI to green (the human's click: it authorizes the pushes and reruns it is set to do). */
export function startWatch(id, { autoPush = true, rerunFlaky = true, maxRounds = 5 } = {}) {
  const it = db.item(id);
  if (!it.number || it.state !== 'OPEN') throw new Error('only an open PR has CI to take to green');
  if (!it.worktree || !fs.existsSync(it.worktree)) throw new Error('the PR needs a worktree first (Branch & CI tab)');
  const s = get(id);
  Object.assign(s, { watch: true, autoPush: !!autoPush, rerunFlaky: !!rerunFlaky, maxRounds: Math.max(1, Number(maxRounds) || 5), rounds: 0,
    since: db.now(), status: 'ci', key: null, question: null, sentAt: null, lastSync: null });
  note(id, s, `Taking CI to green${autoPush ? ', pushing small fixes' : ''}${rerunFlaky ? ', rerunning flaky jobs' : ''} (at most ${s.maxRounds} rounds)`);
  return put(id, s);
}

export function stopWatch(id, why = 'stopped by you') {
  const s = get(id);
  if (!s.watch) return s;
  Object.assign(s, { watch: false, status: 'stopped', question: s.question?.by === 'desk' ? null : s.question });
  note(id, s, `Stopped taking CI to green (${why})`);
  return put(id, s);
}

/** The runs of the failing checks (from their GitHub Actions URLs). */
export function failedRuns(it) {
  return [...new Set((it.facts?.checks?.failing || []).map((c) => /\/actions\/runs\/(\d+)/.exec(c.url || '')?.[1]).filter(Boolean))];
}

/** Rerun the failed jobs of the failing checks' workflow runs. A run still in progress cannot be rerun yet. */
export async function rerun(id) {
  const it = db.item(id);
  const runs = failedRuns(it);
  if (!runs.length) throw new Error('no failing GitHub Actions runs to rerun');
  const done = []; const errors = [];
  for (const r of runs) {
    try { await P.gh(['run', 'rerun', r, '--failed', '-R', it.repo], { attempts: 1 }); done.push(r); } catch (e) { errors.push(`${r}: ${e.message.split('\n')[0]}`); }
  }
  if (done.length) db.event(id, `CI: reran the failed jobs of run${done.length > 1 ? 's' : ''} ${done.join(', ')}`);
  return { done, errors };
}

/** The human answers the open question: a desk action, or text for the session. */
export async function answer(id, { action = 'send', text = '' }, { send }) {
  const s = get(id);
  if (action === 'stop') { s.question = null; put(id, s); return stopWatch(id); }
  if (action === 'more') { Object.assign(s, { question: null, maxRounds: s.rounds + 2, status: 'ci', key: null }); note(id, s, 'Two more rounds'); return put(id, s); }
  if (action === 'wait') { Object.assign(s, { question: null, status: 'fixing', sentAt: db.now() }); return put(id, s); }
  if (action === 'rerun') {
    const r = await rerun(id);
    if (!r.done.length) throw new Error(`nothing reran: ${r.errors.join('; ')}`);
    Object.assign(s, { question: null, status: s.watch ? 'ci' : 'idle' });
    return put(id, s);
  }
  const msg = String(text || '').trim();
  if (!msg) throw new Error('write the answer, or pick an option');
  await send({ id, text: `My decision on the CI question: ${msg}\n\nGo ahead with that, then report again with \`node ${PDK} ci-report i${id} --outcome …\` as before.` });
  Object.assign(s, { question: null, status: s.watch ? 'fixing' : 'idle', sentAt: db.now() });
  note(id, s, `Answered: ${msg.split('\n')[0].slice(0, 200)}`);
  return put(id, s);
}

/** A one-off "Investigate CI and fix" went to the session (from the send dialog): its report shows on the CI panel. */
export function markInvestigating(id) {
  const s = get(id);
  if (s.watch) return s;
  Object.assign(s, { status: 'investigating', question: null, sentAt: db.now() });
  note(id, s, 'Asked the Claude session to investigate the failing CI');
  return put(id, s);
}

const running = new Set();

/**
 * One step of a watch: re-read the PR every few minutes and act on what changed. `send` types a prompt into the PR's
 * Claude session (starting it when needed).
 */
export async function tick(id, { send, force = false }) {
  if (running.has(id)) return get(id);
  running.add(id);
  try { return await step(id, { send, force }); } finally { running.delete(id); }
}

async function step(id, { send, force }) {
  let s = get(id);
  if (!s.watch) return s;
  let it = db.item(id);
  if (it.state !== 'OPEN') return stopWatch(id, `the PR is ${String(it.state).toLowerCase()}`);
  if (s.status === 'decision') return s;
  if (s.status === 'fixing') {
    if (Date.now() - Date.parse(s.sentAt || 0) > SILENT_AFTER) {
      s.status = 'decision';
      s.question = { text: 'The Claude session has not reported on this CI round for two hours (look at its window).', at: db.now(), by: 'desk',
        options: [{ label: 'Keep waiting', action: 'wait' }, { label: 'Stop watching', action: 'stop' }] };
      note(id, s, 'No report from Claude for two hours', 'attention');
      put(id, s);
    }
    return s;
  }
  if (s.status === 'push') {
    const st = git.status(db.repo(it.repo), it);
    if (st.dirtyCount) return ask(id, s, `Claude reported a fix, but the worktree has ${st.dirtyCount} uncommitted change(s): commit them (or ask Claude to), then continue.`,
      [{ label: 'Continue', action: 'more' }, { label: 'Stop watching', action: 'stop' }]);
    if (st.behind) return ask(id, s, `The worktree is ${st.behind} commit(s) behind the PR head (pushed from elsewhere): fast-forward or merge, then continue.`,
      [{ label: 'Continue', action: 'more' }, { label: 'Stop watching', action: 'stop' }]);
    if (st.ahead > 0 && s.autoPush) {
      try {
        const r = await desk.pushItem(id);
        note(id, s, `Pushed the fix ${r.sha.slice(0, 10)}`);
        Object.assign(s, { status: 'ci', key: null, lastSync: db.now() });
        return put(id, s);
      } catch (e) {
        return ask(id, s, `Pushing the fix failed: ${e.message}`, [{ label: 'Try again', action: 'more' }, { label: 'Stop watching', action: 'stop' }]);
      }
    }
    if (st.ahead > 0) { s.status = 'push'; return put(id, s); }  // waits for my Push click
    s.status = 'ci';
  }
  if (force || !s.lastSync || Date.now() - Date.parse(s.lastSync) >= SYNC_EVERY) {
    s.lastSync = db.now(); put(id, s);
    it = await desk.syncItem(id).catch(() => db.item(id));
    s = get(id);
    if (!s.watch || s.status === 'decision' || s.status === 'fixing') return s;
  }
  if (it.state !== 'OPEN') return stopWatch(id, `the PR is ${String(it.state).toLowerCase()}`);
  const c = it.facts?.checks || {};
  // Right after a push GitHub can still report the previous head's checks: wait for the pushed head's.
  if (c.sha && it.head_sha && c.sha !== it.head_sha) return put(id, s);
  if (s.status === 'rerun') {
    const runs = failedRuns(it);
    if (!runs.length) { s.status = 'ci'; return put(id, s); }
    const r = await rerun(id);
    if (r.done.length) { s.status = 'ci'; s.key = failKey(it); note(id, s, 'Reran the failed jobs; watching again'); }
    else if (!s.rerunWait) { s.rerunWait = true; note(id, s, `The failed jobs cannot be rerun yet (${r.errors[0] || 'the run is still in progress'}); trying again`); }
    if (r.done.length) s.rerunWait = false;
    return put(id, s);
  }
  const key = failKey(it);
  if (!key) {
    if (!c.pending && c.total && (it.ci === 'SUCCESS' || !it.ci)) {
      Object.assign(s, { watch: false, status: 'green', question: null });
      note(id, s, `Green on ${String(it.head_sha).slice(0, 10)} after ${s.rounds} round(s)`, 'attention');
    }
    return put(id, s);
  }
  if (key === s.key) return put(id, s);  // these failures were handled; waiting for the push or rerun to show
  if (s.rounds >= s.maxRounds) {
    return ask(id, s, `CI still fails after ${s.rounds} round(s): ${(c.failing || []).map((x) => x.name).join(', ') || 'conflicts with the base'}.`,
      [{ label: 'Two more rounds', action: 'more' }, { label: 'Stop watching', action: 'stop' }]);
  }
  s.rounds += 1;
  Object.assign(s, { key, status: 'fixing', sentAt: db.now() });
  put(id, s);
  try {
    await send({ id, text: prompt(id, { watch: s }) });
    note(id, s, `Round ${s.rounds}: sent ${(c.failing || []).length} failing check(s) to the Claude session`);
  } catch (e) {
    return ask(id, s, `Sending the failures to the Claude session failed: ${e.message}`, [{ label: 'Try again', action: 'more' }, { label: 'Stop watching', action: 'stop' }]);
  }
  return put(id, s);
}

function ask(id, s, text, options) {
  Object.assign(s, { status: 'decision', question: { text, options, at: db.now(), by: 'desk' } });
  note(id, s, text, 'attention');
  return put(id, s);
}

/** Every watched item (the server's loop). */
export async function tickAll({ send }) {
  for (const r of db.all(`SELECT key FROM meta WHERE key LIKE 'ci-%'`)) {
    const id = Number(r.key.slice(3));
    if (!Number.isInteger(id) || !get(id).watch) continue;
    await tick(id, { send }).catch((e) => console.error(`ci ${id}: ${e.message}`));
  }
}
