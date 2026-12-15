// Decisions needed while backporting: every point where the process waits for the user, with the choices that
// carry it on. The UI shows them as one queue; `apply` runs the chosen option. Nothing here pushes to a release
// branch except the Finalize option, which is the same user action as the lane button.
import * as db from './db.mjs';
import * as jobs from './jobs.mjs';
import * as lane from './lane.mjs';
import * as review from './review.mjs';

const attempts = (sid, branch, type, key = {}) => db.all(`SELECT args FROM jobs WHERE session_id = ? AND branch = ? AND type = ? AND status IN ('failed','done','cancelled')`, sid, branch, type)
  .map((j) => db.J(j.args, {})).filter((a) => Object.entries(key).every(([k, v]) => a[k] === v)).length;

/** Jobs on the lane must not be working in the worktree while the lane changes; a waiting question is superseded. */
/**
 * Cancel the jobs working on one pick (a resolve job, queued, running or waiting) before the pick is skipped or
 * dropped. A cancelled resolver's half-done work in the worktree belongs to that pick and is discarded with it.
 */
export function cancelPickJobs(sid, branch, pr, why) {
  const js = db.all(`SELECT id, status FROM jobs WHERE session_id = ? AND branch = ? AND status IN ('queued', 'running', 'waiting')
     AND json_extract(args, '$.pr') = ?`, sid, branch, pr);
  for (const j of js) jobs.cancel(j.id, why);
  if (js.some((j) => j.status === 'running')) {
    const l = db.lane(sid, branch);
    if (l.worktree) { lane.discardWorktreeChanges(l.worktree); db.event(sid, `Discarded the cancelled resolver's uncommitted changes for #${pr}`, { branch, level: 'warn' }); }
  }
  return js.map((j) => j.id);
}

/**
 * The user accepts a pick's adaptation (its differences from master that fail the intent rules). A worker question
 * about that pick is answered by it: the waiting job is finished, so the decision does not stay open.
 */
export function acceptAdaptation(sid, branch, pr, reason) {
  // Without a typed reason, the resolver's recorded explanation of the differences is the reason.
  const p = lane.lanePicks(sid, branch).find((x) => x.pr === pr);
  reason = String(reason || '').trim() || (p?.detail.adaptations?.text ? `accepted as the resolver explained it: ${p.detail.adaptations.text}` : 'accepted by the user');
  lane.acceptIntent(sid, branch, pr, reason);
  const js = db.all(`SELECT id FROM jobs WHERE session_id = ? AND branch = ? AND status = 'waiting' AND json_extract(args, '$.pr') = ?`, sid, branch, pr);
  for (const j of js) jobs.finish(j.id, 'done', { summary: `the user accepted the adaptation: ${reason}` });
  return { answered: js.map((j) => j.id) };
}

/**
 * Whether a user's answer (a reply, instructions, a recommendation they go with) asks to accept the adaptation.
 * Workers cannot accept intent rules, so such an answer sent to a worker only comes back as the same question:
 * the engine accepts it itself.
 */
export function asksToAccept(text) {
  const t = String(text || '');
  if (/\b(?:not|n't|never|no|without)\s+(?:\w+\s+){0,2}(?:accept|approv)/i.test(t)) return false;
  return /\b(?:accept|approv)\w*\b/i.test(t) || /^\s*(?:lgtm|looks good)\b/i.test(t);
}

/** A pick's failing intent rules the user could accept (from its last build check, or its recorded adaptation). */
const acceptable = (sid, b, pr) => {
  const p = pr && b ? lane.lanePicks(sid, b).find((x) => x.pr === pr) : null;
  if (!p) return false;
  return (p.detail.build?.rules || []).some((r) => r.level === 'fail' && !r.accepted) || (!p.detail.build?.rules && !!p.detail.adaptations && !!p.picked_sha);
};

/** Accept the adaptation when the answer asks for it and there is something to accept; null otherwise. */
const acceptIfAsked = (sid, b, pr, text) => {
  if (!asksToAccept(text) || !acceptable(sid, b, pr)) return null;
  try { return acceptAdaptation(sid, b, pr, text); } catch (e) { if (/no failing intent rule/.test(e.message)) return null; throw e; }
};

export function settle(sid, branch, why, except = null) {
  const run = db.get(`SELECT id, type FROM jobs WHERE session_id = ? AND branch = ? AND status = 'running'`, sid, branch);
  if (run) throw new Error(`job ${run.id} (${run.type}) is running on ${branch}; wait for it or cancel it first`);
  for (const j of db.all(`SELECT id FROM jobs WHERE session_id = ? AND branch = ? AND status IN ('queued', 'waiting') AND id != IFNULL(?, -1)`, sid, branch, except)) {
    jobs.finish(j.id, 'cancelled', { summary: `superseded: ${why}` });
  }
}

const enqueue = (sid, b, type, args) => ({ job: jobs.enqueue(sid, b, type, args) });
const proposalLabel = (p) => ({
  dep: `Backport #${p.dep} before #${p.pr} (master order)`,
  drop: `Drop #${p.pr} from this branch`,
  rerun: 'Re-run the failed CI jobs',
  reset: 'Reset the lane and start it again',
}[p.type] || p.type);

/** Parse `--propose` values: dep:<dep> | dep:<pr>:<dep> | drop:<pr> | rerun | reset, comma separated. */
export function parseProposals(spec, pr) {
  return String(spec || '').split(/[,\s]+/).filter(Boolean).map((x) => {
    const [type, a, b] = x.split(':');
    if (type === 'dep') return b ? { type, pr: Number(a), dep: Number(b) } : { type, pr: Number(pr), dep: Number(a) };
    if (type === 'drop' || type === 'skip') return { type: 'drop', pr: Number(a || pr) };
    if (type === 'rerun' || type === 'reset') return { type };
    throw new Error(`unknown proposal ${x} (dep:<dep> | dep:<pr>:<dep> | drop:<pr> | rerun | reset)`);
  }).map((p) => {
    if ((p.type === 'dep' && (!p.pr || !p.dep)) || (p.type === 'drop' && !p.pr)) throw new Error(`incomplete proposal ${JSON.stringify(p)}`);
    return p;
  });
}

function runProposal(sid, branch, p, job) {
  if (p.type === 'dep') { settle(sid, branch, `#${p.dep} added before #${p.pr}`, job); return lane.addDependency(sid, branch, p.pr, p.dep, 'proposed by a worker, approved by the user'); }
  if (p.type === 'drop') { settle(sid, branch, `#${p.pr} dropped`, job); return lane.dropPick(sid, branch, p.pr, 'proposed by a worker, approved by the user'); }
  if (p.type === 'rerun') return enqueue(sid, branch, 'rerun');
  if (p.type === 'reset') { settle(sid, branch, 'lane reset', job); lane.resetLane(sid, branch, 'reset on a worker\'s proposal'); return {}; }
  throw new Error(`unknown proposal ${p.type}`);
}

/** Everything the session waits for, most specific first. Options carry a `run` (dropped from the JSON). */
export function pending(sid) {
  db.session(sid); const out = [];
  const items = new Map(db.all('SELECT pr, title FROM items WHERE session_id = ?', sid).map((x) => [x.pr, x.title]));
  const title = (pr) => (items.get(pr) || '').replace(/\s*\(#\d+\)\s*$/, '');
  const add = (d) => out.push({ ...d, options: d.options.filter(Boolean) });

  // Questions from workers (job ask), with the actions they propose.
  for (const j0 of db.all(`SELECT id FROM jobs WHERE session_id = ? AND status = 'waiting' ORDER BY id`, sid)) {
    const j = jobs.job(j0.id); const b = j.branch;
    const props = j.result?.proposals || [];
    const done = (label) => { jobs.finish(j.id, 'done', { summary: `the user chose: ${label}` }); if (b) db.updateLane(sid, b, { attention: null }); };
    const rec = j.result?.recommendation || recommendationIn(j.result?.question);
    const canAccept = acceptable(sid, b, j.args.pr);
    const recAccepts = canAccept && asksToAccept(rec);
    add({ key: `job:${j.id}`, kind: 'question', branch: b, pr: j.args.pr || null, job: j.id,
      title: `${j.type}${j.args.pr ? ` #${j.args.pr}` : ''} asks`, text: j.result?.question || '', recommendation: rec,
      options: [
        ...props.map((p, i) => ({ id: `p${i}`, label: proposalLabel(p), recommended: i === 0 && !recAccepts, run: () => { const r = runProposal(sid, b, p, j.id); if (jobs.job(j.id).status === 'waiting') done(proposalLabel(p)); return r; } })),
        ...(rec && !props.length ? [{ id: 'recommendation', label: 'Go with the recommendation', recommended: true,
          run: () => acceptIfAsked(sid, b, j.args.pr, rec) || (jobs.reply(j.id, `Go ahead with your recommendation: ${rec}`), b && db.updateLane(sid, b, { attention: null }), {}) }] : []),
        ...(canAccept ? [{ id: 'accept-intent', label: 'Accept the adaptation', recommended: recAccepts, input: 'Why the difference from master is right for this branch (optional; default: the resolver\'s explanation)', optional: true,
          run: (text) => acceptAdaptation(sid, b, j.args.pr, text) }] : []),
        // A reply that asks to accept the adaptation is the user accepting it: a worker cannot, and would only ask again.
        { id: 'reply', label: 'Reply to the worker', input: 'Your answer; the worker resumes with it', recommended: !props.length && !rec,
          run: (text) => { if (!text) throw new Error('write a reply'); const acc = acceptIfAsked(sid, b, j.args.pr, text); if (acc) return acc; jobs.reply(j.id, text); if (b) db.updateLane(sid, b, { attention: null }); return {}; } },
        { id: 'cancel', label: 'Cancel the job', cls: 'ghost', run: () => { jobs.cancel(j.id); if (b) db.updateLane(sid, b, { attention: null }); return {}; } },
      ] });
  }

  for (const l0 of db.all('SELECT * FROM lanes WHERE session_id = ? ORDER BY seq', sid)) {
    const l = { ...l0, ci: db.J(l0.ci, {}) }; const b = l.branch;
    if (l.phase === 'not-started') continue;
    const active = jobs.activeJob(sid, b);
    const list = lane.lanePicks(sid, b);
    const byPr = new Map(list.map((p) => [p.pr, p]));
    const idle = !active;
    const later = (p) => list.filter((x) => x.seq > p.seq && ['picked', 'needs-fix'].includes(x.status)).map((x) => `#${x.pr}`);

    for (const h of lane.holds(sid, b)) {
      const p = byPr.get(h.pr);
      if (h.kind === 'added') {
        const after = later(p);
        add({ key: `added:${b}:${p.pr}`, kind: 'added', branch: b, pr: p.pr, title: `#${p.pr} ${title(p.pr)} was added after picking finished`,
          text: after.length ? `In master order it goes before ${after.join(', ')}. Re-picking in master order rebuilds the lane from there (resolutions and fixups are kept) and restarts verification and test CI.`
            : 'It comes after every commit in the lane, so it goes on top in master order; verification and test CI run again.',
          options: [
            after.length ? { id: 'repick', label: 'Re-pick in master order', recommended: true, run: () => { settle(sid, b, `#${p.pr} added in master order`); return lane.placeInOrder(sid, b); } }
              : { id: 'pick', label: `Pick #${p.pr} now`, recommended: true, run: () => { settle(sid, b, `#${p.pr} added`); return lane.placeInOrder(sid, b); } },
            after.length ? { id: 'on-top', label: 'Pick on top, out of order', input: 'Why it should not go in master order', run: (text) => { settle(sid, b, `#${p.pr} on top`); lane.pickOutOfOrder(sid, b, p.pr, text); return {}; } } : null,
            { id: 'skip', label: `Leave #${p.pr} out`, cls: 'ghost', run: () => { lane.skipPick(sid, b, p.pr, 'left out after picking finished'); return {}; } },
          ] });
      } else {
        add({ key: `unwanted:${b}:${p.pr}`, kind: 'unwanted', branch: b, pr: p.pr, title: `#${p.pr} ${title(p.pr)} is no longer decided "backport"`,
          text: `It is already picked as ${(p.picked_sha || '').slice(0, 11)}. Dropping it rebuilds the lane from that commit.`,
          options: [
            { id: 'drop', label: `Drop #${p.pr}`, recommended: true, run: () => { settle(sid, b, `#${p.pr} dropped`); return lane.dropPick(sid, b, p.pr, 'decision changed to skip'); } },
            { id: 'keep', label: 'Keep it (decide "backport" again)', run: () => {
              db.run(`UPDATE targets SET decision = 'backport', decision_source = 'user', decision_note = 'kept while backporting', decided_at = ? WHERE session_id = ? AND pr = ? AND branch = ?`, db.now(), sid, p.pr, b);
              return {}; } },
          ] });
      }
    }

    for (const p of list) {
      if (p.status === 'blocked' && idle) {
        const unmet = p.detail.unmet || [];
        const deps = db.all(`SELECT id, depends_on, source FROM deps WHERE session_id = ? AND pr = ? AND (branch IS NULL OR branch = ?) AND status != 'dismissed'`, sid, p.pr, b);
        const ids = (dep) => deps.filter((d) => d.depends_on === dep).map((d) => d.id);
        add({ key: `blocked:${b}:${p.pr}`, kind: 'blocked', branch: b, pr: p.pr, title: `#${p.pr} ${title(p.pr)} needs a dependency decision`,
          text: unmet.map((u) => `#${u.depends_on} ${title(u.depends_on)} (${u.source}${u.detail ? `: ${u.detail}` : ''}; plan decision ${u.decision || 'none'})`).join('\n'),
          options: [
            ...unmet.map((u, i) => ({ id: `add:${u.depends_on}`, label: `Backport #${u.depends_on} first`, recommended: i === 0,
              run: () => (ids(u.depends_on).length ? lane.acceptDeps(sid, b, ids(u.depends_on)) : lane.addDependency(sid, b, p.pr, u.depends_on, u.detail || 'accepted while backporting')) })),
            { id: 'dismiss', label: `Pick #${p.pr} without ${unmet.length > 1 ? 'them' : 'it'}`, run: () => { for (const u of unmet) for (const id of ids(u.depends_on)) lane.setDep(sid, id, 'dismissed'); lane.unblock(sid, b, p.pr);
              // setDep already unblocks the pick when its last dependency is dismissed.
              return { ok: lane.lanePicks(sid, b).find((x) => x.pr === p.pr)?.status !== 'blocked' }; } },
            { id: 'skip', label: `Leave #${p.pr} out`, cls: 'ghost', run: () => { lane.skipPick(sid, b, p.pr, 'left out: dependency not wanted'); return {}; } },
          ] });
      }
      if (['conflict', 'needs-fix'].includes(p.status) && idle) {
        const tries = lane.resolveAttempts(sid, b, p.pr);
        const bf = p.status === 'needs-fix' && p.detail.build && !p.detail.build.ok ? p.detail.build : null;
        const earlier = (bf?.suspects || []).filter((x) => x.pr && x.pr !== p.pr).slice(0, 3);
        const uniq = (p.detail.conflictDeps || []).filter((c, i, a) => a.findIndex((x) => x.depends_on === c.depends_on) === i);
        // A PR the user left out in review is not offered again: the pick is resolved without it.
        const left = uniq.filter((c) => c.excluded || lane.excludedInReview(sid, b, c.depends_on));
        const hints = uniq.filter((c) => !left.includes(c)).slice(0, 3);
        add({ key: `${p.status}:${b}:${p.pr}`, kind: p.status, branch: b, pr: p.pr,
          title: `#${p.pr} ${title(p.pr)} ${p.status === 'conflict' ? `conflicts in ${(p.detail.conflicts || []).map((f) => f.split('/').pop()).join(', ')}`
            : bf ? `fails the build check (${bf.stage})` : 'needs a fix after the post-pick check'}`,
          text: [tries ? `${tries} resolve attempt(s) did not finish it.` : '', hints.length ? `Missing master commits that touched these files: ${hints.map((c) => `#${c.depends_on} (${c.decision})`).join(', ')}.` : '',
            left.length ? `Resolved without ${left.map((c) => `#${c.depends_on}`).join(', ')}, left out in review.` : '',
            bf?.stage?.startsWith('intent') ? `${bf.output}${p.detail.adaptations?.sha === p.picked_sha ? `\n\nThe resolver kept these differences: ${p.detail.adaptations.text}` : ''}\n\nCompare shows the hunks.`
              : bf ? `Modules ${bf.modules.join(', ')}${bf.tests ? `, tests ${bf.tests}` : ''}; log ${bf.log}` : '',
            earlier.length ? `The failing lines come from earlier picks: ${earlier.map((x) => `#${x.pr} (${x.file.split('/').pop()}:${x.line})`).join(', ')}. Fix that pick, drop it, or backport what it is missing.` : ''].filter(Boolean).join(' '),
          options: [
            // Instructions that ask to accept the adaptation are the user accepting it (a worker cannot).
            { id: 'resolve', label: tries ? 'Resolve with Claude again' : 'Resolve with Claude', recommended: true, input: tries ? 'Instructions for the worker (optional)' : null, optional: true,
              run: (text) => acceptIfAsked(sid, b, p.pr, text) || enqueue(sid, b, 'resolve', { pr: p.pr, instructions: text || undefined }) },
            ...hints.map((c) => ({ id: `add:${c.depends_on}`, label: `Backport #${c.depends_on} first`, run: () => { settle(sid, b, `#${c.depends_on} added before #${p.pr}`); return lane.addDependency(sid, b, p.pr, c.depends_on, `also changed ${c.file}, which conflicts`); } })),
            { id: 'resolved', label: 'I resolved it in the worktree', run: () => lane.markResolved(sid, b, p.pr) },
            ...earlier.map((x) => ({ id: `drop:${x.pr}`, label: `Drop #${x.pr} (the failing lines come from it)`, cls: 'ghost', confirm: `Drop #${x.pr}? The lane is rebuilt without it from its commit.`,
              run: () => { settle(sid, b, `#${x.pr} dropped`); return lane.dropPick(sid, b, x.pr, `its code fails the build check of #${p.pr}`); } })),
            ...(bf?.rules || []).some((r) => r.level === 'fail' && !r.accepted) ? [{ id: 'accept-intent', label: 'Accept the adaptation', input: 'Why the difference from master is right for this branch (optional; default: the resolver\'s explanation)', optional: true,
              run: (text) => acceptAdaptation(sid, b, p.pr, text) }] : [],
            bf && !bf.stage?.startsWith('intent') ? { id: 'accept-build', label: 'Accept the failing check', input: 'Why it is not this pick (e.g. it fails on the branch too)', run: (text) => { if (!text) throw new Error('say why'); lane.acceptBuild(sid, b, p.pr, text); return {}; } } : null,
            { id: 'skip', label: `Leave #${p.pr} out`, cls: 'ghost', run: () => { if (p.status === 'needs-fix') return lane.dropPick(sid, b, p.pr, 'left out: could not be fixed'); lane.skipPick(sid, b, p.pr, 'left out: conflict'); return {}; } },
          ] });
      }
    }

    // A diff review concern: fix it in the pick, accept it, or drop the pick.
    if (idle && db.session(sid).config.diffReview !== false) {
      for (const p of review.concerns(sid, b)) {
        const r = p.detail.review;
        add({ key: `review:${b}:${p.pr}`, kind: 'review', branch: b, pr: p.pr, title: `#${p.pr} ${title(p.pr)}: the diff review found a problem`,
          text: `${r.concerns}\n\nReview: ${r.summary}`, recommendation: 'Fix it in the pick with Claude',
          options: [
            { id: 'fix', label: 'Fix it with Claude', recommended: true, input: 'Instructions for the worker (optional)', optional: true,
              run: (text) => enqueue(sid, b, 'resolve', { pr: p.pr, concerns: r.concerns, instructions: text || undefined }) },
            { id: 'accept', label: 'Accept as is', input: 'Why the backport is right as it is', run: (text) => { if (!text) throw new Error('say why'); review.accept(sid, b, p.pr, text); return {}; } },
            { id: 'drop', label: `Drop #${p.pr}`, cls: 'ghost', confirm: `Drop #${p.pr} from ${b}? The lane is rebuilt from its commit.`,
              run: () => { settle(sid, b, `#${p.pr} dropped`); return lane.dropPick(sid, b, p.pr, 'dropped after the diff review'); } },
          ] });
      }
    }

    if (!idle) continue;
    const lastJob = db.get(`SELECT id, type, runner, status, result FROM jobs WHERE session_id = ? AND branch = ? ORDER BY id DESC LIMIT 1`, sid, b);
    const lr = db.J(lastJob?.result, {});
    // A finalize that a changed reused pick refused: retrying cannot help; the reused decision below is the way on.
    const reuseRefused = lastJob?.type === 'finalize' && /^not yet: .* changed on /.test(String(lr.error || '')) && lane.staleReused(sid, b).length;
    if (lastJob?.status === 'failed' && !lr.ack && !['resolve'].includes(lastJob.type) && !reuseRefused) {
      add({ key: `failed:${b}:${lastJob.id}`, kind: 'failed', branch: b, title: `${lastJob.type} failed on ${b}`, text: String(lr.error || '').slice(0, 600),
        options: [
          { id: 'retry', label: 'Retry', recommended: true, run: () => { const j = jobs.job(lastJob.id); return enqueue(sid, b, j.type, { ...j.args, reply: undefined }); } },
          { id: 'ack', label: 'Dismiss', cls: 'ghost', run: () => { db.run('UPDATE jobs SET result = ? WHERE id = ?', db.S({ ...lr, ack: true }), lastJob.id); db.updateLane(sid, b, { attention: null }); return {}; } },
        ] });
      continue;
    }
    if (l.phase === 'verifying' && attempts(sid, b, 'verify') >= 2) {
      add({ key: `verify:${b}`, kind: 'verify', branch: b, title: `Verifying ${b} did not succeed twice`, text: 'Look at the verify job logs. Drop the pick that does not build from the picks tab, or try again.',
        options: [
          { id: 'verify', label: 'Verify with Claude again', recommended: true, input: 'Instructions for the worker (optional)', optional: true, run: (text) => enqueue(sid, b, 'verify', { instructions: text || undefined }) },
          { id: 'mark', label: 'Mark verified', confirm: 'Mark the lane verified without a passing Claude build check?', run: () => { lane.setPhase(sid, b, 'verified', 'marked by the user'); return {}; } },
        ] });
    }
    if (['ci-failed', 'final-ci-failed'].includes(l.phase)) {
      const kind = l.phase === 'final-ci-failed' ? 'final' : 'test'; const c = l.ci[kind] || {};
      if (attempts(sid, b, 'fix-ci', { kind, sha: c.sha }) >= 1) {
        add({ key: `ci:${b}:${c.sha}`, kind: 'ci', branch: b, title: `${kind === 'final' ? b : 'The test branch'} CI still fails after a fix attempt`,
          text: `${(c.failed || []).map((f) => f.name).slice(0, 6).join(', ')}${c.reruns ? ` · ${c.reruns} rerun(s)` : ''}. ${kind === 'test' ? 'A pick that cannot be made to work can be dropped from the picks tab.' : ''}`,
          options: [
            { id: 'fix', label: 'Fix with Claude again', recommended: true, input: 'Instructions for the worker (optional)', optional: true, run: (text) => enqueue(sid, b, 'fix-ci', { kind, sha: c.sha, instructions: text || undefined }) },
            { id: 'rerun', label: 'Re-run failed jobs', run: () => enqueue(sid, b, 'rerun') },
          ] });
      }
    }
    if (l.phase === 'ready' && !lane.holds(sid, b).length && !lane.reuseHold(sid, b)) {
      add({ key: `ready:${b}`, kind: 'ready', branch: b, title: `${b} is tested and squashed`, text: l.ci.rebase ? `${b} moved since testing; the rebased batch is untested.` : `Finalize fast-forwards the local ${b} to the tested commits, pushes it and dispatches CI.`,
        options: [
          { id: 'finalize', label: `Finalize: fast-forward ${b}`, recommended: true, confirm: `Fast-forward the local ${b} to the tested commits, push it to apache/pulsar (fast-forward only) and dispatch CI?`, run: () => enqueue(sid, b, 'finalize', { allowRebase: false }) },
          l.ci.rebase ? { id: 'rebased', label: 'Push rebased (untested)', cls: 'danger', confirm: `${b} moved since testing. Push the rebased batch without testing that combination?`, run: () => enqueue(sid, b, 'finalize', { allowRebase: true }) } : null,
        ] });
    }
    const stale = l.reuse_from && ['ready', 'ci-green', 'testing', 'ci-failed', 'verified'].includes(l.phase) ? lane.staleReused(sid, b) : [];
    if (stale.length) {
      const prs = stale.map((x) => `#${x.pr}`).join(', ');
      add({ key: `reused:${b}:${stale.map((x) => `${x.pr}@${x.now.slice(0, 10)}`).join(',')}`, kind: 'reused', branch: b,
        title: `${stale.length} reused pick(s) changed on ${l.reuse_from}`,
        text: `${prs} changed on ${l.reuse_from} (an amended pick, a squashed fix) after ${b} reused ${stale.length > 1 ? 'them' : 'it'}. ${b} keeps its own versions, which its own build checks and CI tested; Finalize waits until you keep them or reset ${b}.`,
        options: [
          { id: 'keep', label: `Keep ${b}'s versions and continue`, recommended: true, input: 'Reason (optional)', optional: true,
            confirm: `Keep ${b}'s versions of ${prs}? The changes made to them on ${l.reuse_from} are not carried over.`,
            run: (text) => { const r = lane.acceptReused(sid, b, { reason: text }); if (/^finalize failed: not yet/.test(l.attention || '')) db.updateLane(sid, b, { attention: null }); return r; } },
          { id: 'reset', label: `Reset ${b}`, cls: 'danger', confirm: `Reset ${b}? Its worktree and picks are discarded and it starts again from ${l.reuse_from}'s current commits.`,
            run: () => { lane.resetLane(sid, b, `reset: reused picks changed on ${l.reuse_from}`); return {}; } },
        ] });
    }
    if (l.phase === 'needs-attention' && l.attention && !list.some((p) => ['conflict', 'needs-fix', 'blocked'].includes(p.status))) {
      add({ key: `attention:${b}`, kind: 'attention', branch: b, title: `${b} waits`, text: l.attention,
        options: [{ id: 'continue', label: 'Continue picking', recommended: true, run: () => { db.updateLane(sid, b, { phase: 'picking', attention: null }); return enqueue(sid, b, 'pick-all'); } }] });
    }
  }
  return out;
}

/** Run the chosen option of a pending decision. */
export function apply(sid, key, option, text) {
  const d = pending(sid).find((x) => x.key === key);
  if (!d) throw new Error('that decision is no longer pending; refresh');
  const o = d.options.find((x) => x.id === option);
  if (!o) throw new Error(`no option ${option} for ${key}`);
  const r = o.run(text) || {};
  db.event(sid, `Decision: ${d.title} → ${o.label}${text ? ` (${String(text).slice(0, 200)})` : ''}`, { branch: d.branch || null });
  return r;
}

/** A worker that did not pass --recommend often ends its question with "I recommend ..."; use that sentence. */
export function recommendationIn(text) {
  const m = String(text || '').match(/(?:^|[.?!]\s+)((?:I(?:'d| would)? recommend|I suggest|Recommendation:)[^]*?)(?:[.!](?:\s|$)|$)/i);
  return m ? m[1].replace(/^(I(?:'d| would)? recommend(?: that)?|I suggest|Recommendation:)\s*/i, '').replace(/^./, (c) => c.toUpperCase()).trim() || null : null;
}

/**
 * Unattended mode (session config `autoDecide`, with autopilot on): take every open decision as the user would
 * by clicking its recommended option, so a backport runs overnight without anyone answering. Guards:
 * - Finalize is never decided here (autoFinalize pushes release branches; it stays a separate setting), nor is any
 *   option that asks for confirmation or a required answer.
 * - A worker question whose recommended answer is a typed reply gets an "unattended" reply telling the worker to
 *   decide itself or propose leaving the pick out.
 * - The same decision (kind, branch, PR) is taken at most `autoDecideMax` times (default 2), and a PR gets at most
 *   `autoDecidePerPr` automatic decisions of any kind (default 6). After that it falls back to leaving the PR out of
 *   the branch (`autoDecideFallback`: 'leave-out', the default, or 'wait'), so one stuck pick cannot loop all night
 *   or hold up the rest of the lane. Decisions with nothing to leave out wait.
 * - No pick/drop loops: a PR that was left out of a lane (by anyone, at any time) is never brought back in by
 *   autopilot (re-pick, pick on top, keep, backport it as a dependency). The blocked pick goes on without it, or
 *   the PR stays out. Leaving out is final for autopilot, so every PR changes direction at most once.
 * - One decision per lane per tick, and none while the lane has a queued or running job.
 * Every decision taken is an event with `data.autoDecision`, listed by `autoDecisions(sid)`.
 */
export const UNATTENDED_REPLY = 'Nobody can answer right now: this is an unattended run. Decide yourself, taking the most conservative choice that keeps the intent of the master change and the rules of your job (never weaken a test, never push). If the pick cannot be finished without a decision only the user can make, end with job ask and --propose (drop:<pr> to leave it out, or dep:<pr>:<dep>), so the engine can take the proposal.';

const autoKey = (d) => `${d.kind}:${d.branch || ''}:${d.pr ?? d.key}`;
const autoCount = (sid, k) => db.get(`SELECT COUNT(*) n FROM events WHERE session_id = ? AND json_extract(data, '$.autoDecision') = ?`, sid, k).n;

function leaveOutOption(d) {
  if (!d.pr) return null;
  return d.options.find((o) => ['skip', 'drop'].includes(o.id))
    || d.options.find((o) => /^p\d+$/.test(o.id) && o.label === `Drop #${d.pr} from this branch`)
    || null;
}

/** What an option does to the lane: brings a PR in (pick, re-pick, backport a dependency) or leaves one out. */
export function effectOf(d, o) {
  let m;
  if ((m = o.id.match(/^add:(\d+)$/))) return { pr: Number(m[1]), dir: 'in' };
  if ((m = o.id.match(/^drop:(\d+)$/))) return { pr: Number(m[1]), dir: 'out' };
  if (['repick', 'pick', 'on-top', 'keep'].includes(o.id) && d.pr) return { pr: d.pr, dir: 'in' };
  if (['skip', 'drop'].includes(o.id) && d.pr) return { pr: d.pr, dir: 'out' };
  if ((m = String(o.label).match(/^Backport #(\d+) (?:before|first)/))) return { pr: Number(m[1]), dir: 'in' };
  if ((m = String(o.label).match(/^Drop #(\d+)\b/))) return { pr: Number(m[1]), dir: 'out' };
  return null;
}

/**
 * PRs left out of a lane at any point of the session, by anyone: skipped or dropped picks, now or earlier (a PR
 * re-picked since still counts). Autopilot never brings one of them back in by itself: picked → left out →
 * picked again is the loop unattended mode must not run.
 */
export function leftOut(sid, branch) {
  const out = new Set(lane.lanePicks(sid, branch).filter((p) => p.status === 'skipped').map((p) => p.pr));
  for (const e of db.all('SELECT message, data FROM events WHERE session_id = ? AND branch = ?', sid, branch)) {
    const eff = db.J(e.data, {})?.effect;
    if (eff?.dir === 'out') out.add(eff.pr);
    for (const m of e.message.matchAll(/^#(\d+) skipped:/g)) out.add(Number(m[1]));
    const dropped = e.message.match(/\bdropped ((?:#\d+(?:, )?)+)/);
    if (dropped) for (const m of dropped[1].matchAll(/#(\d+)/g)) out.add(Number(m[1]));
  }
  return out;
}

export function autoDecide(sid) {
  const cfg = db.session(sid).config;
  if (!cfg.autoDecide) return [];
  const num = (v, dflt) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : dflt);
  const max = num(cfg.autoDecideMax, 2); const perPr = num(cfg.autoDecidePerPr, 6);
  const fallback = cfg.autoDecideFallback || 'leave-out';
  const out = []; const touched = new Set();
  const busy = (b) => !!db.get(`SELECT 1 FROM jobs WHERE session_id = ? AND IFNULL(branch, '') = IFNULL(?, '') AND status IN ('queued', 'running')`, sid, b || null);
  for (const d0 of pending(sid)) {
    // An earlier choice may have settled this one already (a rebuilt lane, an answered question).
    const d = pending(sid).find((x) => x.key === d0.key);
    if (!d || d.kind === 'ready' || d.kind === 'reused') continue;
    // One decision per lane per tick, and none while the lane works: a second one could supersede the job the first
    // started (a rebuild cancels queued jobs). The next tick sees the lane as that work left it.
    if (touched.has(d.branch || '') || busy(d.branch)) continue;
    // Someone is asking about this decision: they are deciding it themselves.
    if (db.get(`SELECT 1 FROM jobs WHERE session_id = ? AND type = 'ask' AND status IN ('queued', 'running') AND json_extract(args, '$.key') = ?`, sid, d.key)) continue;
    const k = autoKey(d); const n = autoCount(sid, k);
    const prN = d.pr ? db.get(`SELECT COUNT(*) n FROM events WHERE session_id = ? AND branch IS ? AND json_extract(data, '$.autoDecision') IS NOT NULL AND json_extract(data, '$.pr') = ?`, sid, d.branch || null, d.pr).n : 0;
    const gone = d.branch ? leftOut(sid, d.branch) : new Set();
    // No loops: never bring back in a PR that was left out of this lane.
    const allowed = (o) => { const e = effectOf(d, o); return !(e?.dir === 'in' && gone.has(e.pr)); };
    let o = null; let text; let why;
    if (n < max && prN < perPr) {
      const rec = d.options.find((x) => x.recommended);
      if (rec && !allowed(rec)) {
        const e = effectOf(d, rec);
        // A dependency that was left out: pick without it; anything else that was left out: leave it out again.
        o = d.options.find((x) => x.id === 'dismiss') || (e.pr !== d.pr && d.options.find((x) => x.id === 'reply')) || leaveOutOption(d);
        if (o?.id === 'reply') text = `#${e.pr} was left out of ${d.branch} earlier and stays out (unattended run). Finish #${d.pr} without it, or end with job ask --propose drop:${d.pr}.`;
        why = `#${e.pr} was left out of ${d.branch} before; not bringing it back (no pick/drop loop)`;
      } else if (rec && !rec.confirm && (!rec.input || rec.optional)) { o = rec; why = 'recommended'; }
      else if (rec?.id === 'reply') { o = rec; text = UNATTENDED_REPLY; why = 'unattended reply'; }
    } else if (fallback === 'leave-out') {
      o = leaveOutOption(d);
      why = n >= max ? `taken ${n} time(s) already; leaving #${d.pr} out` : `${prN} automatic decisions on #${d.pr} already; leaving it out`;
    }
    if (!o || !allowed(o)) continue;
    const effect = effectOf(d, o);
    try {
      touched.add(d.branch || '');
      apply(sid, d.key, o.id, text);
      db.event(sid, `Autopilot decided: ${d.title} → ${o.label} (${why})`, { branch: d.branch || null, level: 'warn', data: { autoDecision: k, option: o.id, pr: d.pr || null, effect } });
      out.push({ key: d.key, option: o.label, why });
    } catch (e) {
      db.event(sid, `Autopilot could not decide ${d.title} → ${o.label}: ${e.message}`, { branch: d.branch || null, level: 'error', data: { autoDecision: k, option: o.id, pr: d.pr || null, error: true } });
      out.push({ key: d.key, error: e.message });
    }
  }
  return out;
}

/** The decisions autopilot took (unattended mode), oldest first: for the morning after. */
export function autoDecisions(sid) {
  return db.all(`SELECT ts, branch, level, message FROM events WHERE session_id = ? AND json_extract(data, '$.autoDecision') IS NOT NULL ORDER BY id`, sid);
}

/** Apply the recommended option of every decision that needs no typed input or confirmation. */
export function applyRecommended(sid) {
  const done = []; const left = [];
  for (const d of pending(sid)) {
    const o = d.options.find((x) => x.recommended);
    if (!o || (o.input && !o.optional) || o.confirm) { left.push(d.key); continue; }
    // An earlier choice may have settled this one already (a rebuilt lane, an unblocked pick).
    if (!pending(sid).some((x) => x.key === d.key)) continue;
    try { apply(sid, d.key, o.id); done.push({ key: d.key, option: o.label }); } catch (e) { left.push(d.key); done.push({ key: d.key, error: e.message }); }
  }
  return { done, left };
}

/** Questions asked about decisions (ask jobs), by decision key, oldest first. */
export function asks(sid) {
  const by = new Map();
  for (const x of db.all(`SELECT id, status, args, result, created_at FROM jobs WHERE session_id = ? AND type = 'ask' ORDER BY id`, sid)) {
    const a = db.J(x.args, {}); const r = db.J(x.result, {}) || {};
    if (!by.has(a.key)) by.set(a.key, []);
    by.get(a.key).push({ job: x.id, status: x.status, question: a.question, answer: a.answer || null, summary: r.summary || r.error || null, at: a.answeredAt || x.created_at });
  }
  return by;
}

/**
 * Ask a read-only Claude worker about a decision before making it. The decision stays open; the answer shows with
 * it, and a follow-up question gets the earlier questions and answers.
 */
export function askAbout(sid, key, question) {
  question = String(question || '').trim();
  if (!question) throw new Error('write a question');
  const d = list(sid).find((x) => x.key === key);
  if (!d) throw new Error('that decision is no longer pending; refresh');
  const decision = { title: d.title, text: d.text, recommendation: d.recommendation || null, job: d.job || null,
    options: d.options.map(({ id, label, recommended, input, confirm }) => ({ id, label, recommended: !!recommended, input: input || null, confirm: confirm || null })) };
  return { job: jobs.enqueue(sid, null, 'ask', { key, branch: d.branch || null, pr: d.pr || null, question, decision }) };
}

/** JSON for the UI and the CLI (without the run functions), with the questions asked about each decision. */
export function list(sid) {
  const qa = asks(sid);
  return pending(sid).map((d) => ({ ...d, options: d.options.map(({ run, ...o }) => o), asks: qa.get(d.key) || [] }));
}
