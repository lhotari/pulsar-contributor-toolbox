// The lane state machine: decides the next job for each lane. Called by the server's tick when autopilot is on,
// and by the "Next step" button. It pushes to a real release branch only when the session has autoFinalize on
// (finalize a tested lane, push a final-CI fix); otherwise that stays a user action.
import * as db from './db.mjs';
import * as jobs from './jobs.mjs';
import * as lane from './lane.mjs';
import * as plan from './plan.mjs';
import * as review from './review.mjs';
import * as control from './control.mjs';

const POLL_MS = Number(process.env.BPT_POLL_MS || 5 * 60 * 1000);
const REVIEWS = ['picked', 'verified', 'testing', 'ci-failed', 'ci-green'];

function attemptsFor(sid, branch, type, key) {
  return db.all(`SELECT args FROM jobs WHERE session_id = ? AND branch = ? AND type = ? AND status IN ('failed','done','cancelled')`, sid, branch, type)
    .map((j) => db.J(j.args, {})).filter((a) => !key || Object.entries(key).every(([k, v]) => a[k] === v)).length;
}

/** One step for every lane of the session. Returns what was done, for the UI. */
export function advance(sid, { force = false } = {}) {
  const s = db.session(sid); const cfg = s.config;
  if (s.status === 'finished') return [{ note: 'the session is finished (read-only)' }];
  if (cfg.archived) return [{ note: 'the session is archived (read-only)' }];
  if (s.status !== 'backporting') return [{ note: 'the session is still planning; start backporting first' }];
  const steps = [];
  // Unattended mode: the open decisions are taken first (recommended option, capped, then leave the PR out).
  if (cfg.autoDecide) for (const x of control.autoDecide(sid)) steps.push({ branch: null, note: x.error ? `could not decide ${x.key}: ${x.error}` : `decided ${x.key} → ${x.option} (${x.why})` });
  const lanes = db.all('SELECT * FROM lanes WHERE session_id = ? ORDER BY seq', sid).map((l) => ({ ...l, ci: db.J(l.ci, {}) }));
  for (const l of lanes) {
    const b = l.branch;
    if (jobs.activeJob(sid, b)) continue;
    const say = (note) => steps.push({ branch: b, note });
    // Past picking, a pick added late or a pick no longer wanted needs the user's decision before anything moves on.
    if (lane.POST_PICK.includes(l.phase)) {
      const hold = lane.holds(sid, b);
      if (hold.length) { say(`waits for a decision on ${hold.map((x) => `#${x.pr}`).join(', ')}`); continue; }
    }
    // Diff review: once picking is done, every committed pick is compared with its master commit (Claude review jobs,
    // a batch at a time), before verification and, for picks changed later, before the squash.
    if (REVIEWS.includes(l.phase) && cfg.diffReview !== false) {
      const rv = review.unreviewed(sid, b); const an = cfg.analysis === false ? [] : review.unanalyzed(sid, b);
      const order = new Map(lane.lanePicks(sid, b).map((p, i) => [p.pr, i]));
      const todo = [...new Set([...rv, ...an])].sort((x, y) => order.get(x) - order.get(y));
      if (todo.length) {
        const prs = todo.slice(0, cfg.reviewBatch || 8);
        jobs.enqueue(sid, b, 'review', { prs, review: prs.filter((x) => rv.includes(x)), analyze: prs.filter((x) => an.includes(x)) });
        say(`review/analysis of ${prs.map((x) => `#${x}`).join(', ')}${todo.length > prs.length ? ` (${todo.length - prs.length} more after)` : ''}`); continue;
      }
    }
    switch (l.phase) {
      case 'not-started': {
        if (l.reuse_from) {
          const src = lanes.find((x) => x.branch === l.reuse_from);
          if (!src || !lane.reusable(cfg, src.phase)) { say(`waits for ${l.reuse_from} to ${cfg.reuseAfter === 'ready' ? 'pass CI' : 'reach test CI'}`); break; }
        }
        jobs.enqueue(sid, b, 'start-lane'); say('start lane'); break;
      }
      case 'picking': jobs.enqueue(sid, b, 'pick-all'); say('pick'); break;
      case 'needs-attention': {
        const all = lane.lanePicks(sid, b);
        // A pick that belongs before committed ones (a dependency just added) goes in first: the lane is rebuilt in
        // master order before a stuck pick is resolved against a history that lacks it.
        const early = all.find((x) => x.status === 'pending' && !x.detail.outOfOrder && all.some((y) => y.seq > x.seq && ['picked', 'needs-fix', 'conflict'].includes(y.status)));
        if (early) { lane.setPhase(sid, b, 'picking', `#${early.pr} goes in first, in master order`); jobs.enqueue(sid, b, 'pick-all'); say(`pick #${early.pr} first (master order)`); break; }
        const p = all.find((x) => ['conflict', 'needs-fix'].includes(x.status));
        if (!p) {
          if (lane.releaseBlocked(sid, b).length) { lane.setPhase(sid, b, 'picking'); jobs.enqueue(sid, b, 'pick-all'); say('pick'); break; }
          const blocked = lane.lanePicks(sid, b).find((x) => x.status === 'blocked');
          // A lane reusing another lane's commits follows the dependency decisions made there (followSourceDecisions).
          if (blocked && cfg.followSourceDecisions !== false) {
            const note = lane.followSource(sid, b, blocked.pr);
            if (note) { say(note); if (db.lane(sid, b).phase !== 'picking') lane.setPhase(sid, b, 'picking'); jobs.enqueue(sid, b, 'pick-all'); break; }
          }
          say(blocked ? `#${blocked.pr} waits for a dependency decision` : (l.attention || 'waits for the user'));
          if (!blocked && !l.attention) { lane.setPhase(sid, b, 'picking'); }
          break;
        }
        if (lane.resolveAttempts(sid, b, p.pr) >= 2 && !force) { say(`#${p.pr}: two resolve attempts failed; waits for the user`); break; }
        jobs.enqueue(sid, b, 'resolve', { pr: p.pr }); say(`resolve #${p.pr}`); break;
      }
      case 'picked': lane.setPhase(sid, b, 'verifying'); jobs.enqueue(sid, b, 'verify'); say('verify build'); break;
      case 'verifying':
        if (attemptsFor(sid, b, 'verify') >= 2 && !force) { say('verification failed twice; waits for the user'); break; }
        jobs.enqueue(sid, b, 'verify'); say('verify build'); break;
      case 'verified':
        if (!cfg.autoPushTest && !force) { db.updateLane(sid, b, { attention: 'Verified locally. Push the test branch from the UI' }); say('waits for push'); break; }
        jobs.enqueue(sid, b, 'push-test'); say('push test branch'); break;
      case 'testing': case 'final-ci': {
        const kind = l.phase === 'final-ci' ? 'final' : 'test';
        const last = Date.parse(l.ci[kind]?.polledAt || 0);
        if (force || Date.now() - last > POLL_MS) {
          try { const r = lane.pollCi(sid, b); say(`CI ${r.state}`); } catch (e) { say(`CI poll failed: ${e.message}`); }
        }
        break;
      }
      case 'ci-failed': case 'final-ci-failed': {
        const kind = l.phase === 'final-ci-failed' ? 'final' : 'test';
        const sha = l.ci[kind]?.sha;
        // autoFinalize: a fix committed on top of the pushed head goes out like the "Push fix" click.
        if (kind === 'final' && cfg.autoFinalize && lane.pendingFinalPush(sid, b)) {
          if (attemptsFor(sid, b, 'push-final-fix') >= (cfg.maxAutoFinalFixes ?? 2)) { say('pushed final-CI fixes twice already; waits for the user to push the next one'); break; }
          jobs.enqueue(sid, b, 'push-final-fix'); say(`push the final-CI fix to ${b} (autoFinalize)`); break;
        }
        if (attemptsFor(sid, b, 'fix-ci', { kind, sha }) >= 1 && !force) { say('a CI fix attempt for this commit already ran; waits for the user'); break; }
        jobs.enqueue(sid, b, 'fix-ci', { kind, sha }); say(`investigate ${kind} CI failure`); break;
      }
      case 'ci-green': {
        const open = cfg.diffReview === false ? [] : review.concerns(sid, b);
        if (open.length) { say(`waits for the review concerns of ${open.map((x) => `#${x.pr}`).join(', ')}`); break; }
        jobs.enqueue(sid, b, 'squash'); say('squash fixups'); break;
      }
      case 'ready': {
        const rh = lane.reuseHold(sid, b);
        if (rh) { say(`waits: ${rh}`); break; }
        if (!cfg.autoFinalize) { say('ready to finalize (user action)'); break; }
        // The branch moved since testing: the rebased batch is untested, so pushing it stays the user's call.
        if (l.ci.rebase) { say(`${b} moved since testing; push the rebased batch from the UI`); break; }
        if (attemptsFor(sid, b, 'finalize') >= 1) { say('finalize did not go through; waits for the user'); break; }
        jobs.enqueue(sid, b, 'finalize', { allowRebase: false }); say(`finalize ${b} (autoFinalize)`); break;
      }
      case 'done':
        // A backport or revert added on top after the push (autoFinalize): pushed like the "Push fix" click.
        if (cfg.autoFinalize && lane.pendingFinalPush(sid, b)) { jobs.enqueue(sid, b, 'push-final-fix'); say(`push the commits added on top to ${b} (autoFinalize)`); }
        break;
      default: break;
    }
  }
  // Every lane pushed and green: post the comments queued during planning (e.g. "needs a separate backport").
  if (lanes.length && lanes.every((l) => db.get('SELECT phase FROM lanes WHERE session_id = ? AND branch = ?', sid, l.branch).phase === 'done')
      && plan.pendingComments(sid).some((c) => c.state.status === 'pending') && !jobs.activeJob(sid, null)) {
    jobs.enqueue(sid, null, 'post-comments'); steps.push({ note: 'post queued PR comments' });
  }
  // Nothing left to do: every lane is done, nothing runs, every queued comment is posted. The session is finished
  // and read-only from now on (a comment whose post failed keeps it open until it is posted or cleared).
  const allDone = lanes.length && db.all('SELECT phase FROM lanes WHERE session_id = ?', sid).every((l) => l.phase === 'done');
  if (allDone && !db.get(`SELECT 1 FROM jobs WHERE session_id = ? AND status IN ('queued','running','waiting')`, sid)) {
    const left = plan.pendingComments(sid);
    if (!left.length) { plan.finishSession(sid, 'every lane is done and every queued PR comment is posted'); steps.push({ note: 'session finished' }); }
    else if (left.every((c) => c.state.status === 'failed')) steps.push({ note: `waits: posting the comment on ${left.map((c) => `#${c.pr}`).join(', ')} failed; post it again or clear it` });
  }
  return steps;
}

/** Start queued jobs, respecting the Claude worker limit. */
export function dispatch(running) {
  const queued = db.all(`SELECT * FROM jobs WHERE status = 'queued' ORDER BY id`);
  const started = [];
  for (const j0 of queued) {
    const j = jobs.job(j0.id); const cfg = db.session(j.session_id).config;
    if (j.runner === 'claude') {
      if (cfg.runner === 'interactive') continue;
      // Triage batches have their own limit (they are short and independent); other workers share maxClaudeWorkers.
      const batch = jobs.SIDE.includes(j.type);
      const busy = db.get(`SELECT COUNT(*) n FROM jobs WHERE runner = 'claude' AND status = 'running' AND claimed_by = 'server' AND (type IN (${jobs.SIDE.map(() => '?').join(',')})) = ?`, ...jobs.SIDE, batch ? 1 : 0).n;
      if (busy >= (batch ? cfg.maxTriageWorkers || 4 : cfg.maxClaudeWorkers || 1)) continue;
    }
    if (j.branch && db.get(`SELECT 1 FROM jobs WHERE session_id = ? AND branch = ? AND status = 'running' AND id != ?`, j.session_id, j.branch, j.id)) continue;
    const child = jobs.launch(j, cfg);
    if (child) { running.set(j.id, child); started.push(j.id); }
  }
  return started;
}

/** Jobs left "running" by a server that died. */
export function recover() {
  for (const j of db.all(`SELECT id, pid, claimed_by FROM jobs WHERE status = 'running' AND claimed_by = 'server'`)) {
    let alive = false; try { if (j.pid) { process.kill(j.pid, 0); alive = true; } } catch { /* gone */ }
    if (!alive) jobs.finish(j.id, 'failed', { error: 'the server restarted while the job was running' });
  }
}
