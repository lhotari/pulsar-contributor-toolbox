#!/usr/bin/env node
// bpt: backport planning and execution engine for apache/pulsar. State: SQLite in $BPT_HOME/database.
// Run `node bpt.mjs help` for the command list.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as db from './lib/db.mjs';
import * as g from './lib/git.mjs';
import * as plan from './lib/plan.mjs';
import * as lane from './lib/lane.mjs';
import * as jobs from './lib/jobs.mjs';
import * as autopilot from './lib/autopilot.mjs';
import * as control from './lib/control.mjs';
import * as review from './lib/review.mjs';
import * as report from './lib/report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILLS = path.resolve(HERE, '..', '..');

const HELP = `bpt — apache/pulsar backport sessions (state: ${db.DB_PATH})

  doctor
  serve [--port 8765] [--open]                      web UI + job runner + autopilot (port and addresses: servers.yaml, see lib/listen.mjs)
  url [--open]                                      the running server's links (one per bound address, with the token)
  session create [<id>] --branches branch-4.2:4.2.6,branch-4.0:4.0.15<branch-4.2 (--since-pr N | --since-sha S) [--title T] [--repo DIR] [--remote NAME] [--scope both|range|labelled]
                                                    (no id: YYYY-mm-dd-backports, then -2, -3 for more sessions that day)
  session create <id> --after <previous-session> [--branches ...] [--title T] [--scope both|range|labelled]
  session create <id> --branches ... --list "27424 #27500 abcdef123" [--instructions T | --instructions-file F] [--title T]   (custom: only the listed master PRs/commits, decided backport)
      --list also works with --since-pr/--since-sha/--after: the listed PRs come on top of the plan (decided backport; older ones pulled in)
  session list-edit <id> [--add "PRs/commits"] [--remove "PRs/commits"]      (any session; run plan discover after adding)
  session instructions <id> (--text T | --file F | --clear)                   (free-text instructions every Claude worker of the session gets)
                                                    continue after the last master commit the previous session evaluated
                                                    (scope: both = PRs after it and PRs labelled release/<version>; range; labelled only)
  session next <previous-session>                   what --after would use: since-commit, branches (released versions bumped), title
  session list [--all] | show <id> | start-backport <id> | config <id> key=value...   (list hides archived sessions unless --all)
  session archive <id> [--reason T] | unarchive <id>   archived: read-only and hidden from the list
  session delete <id>                               delete a session that never started backporting (others: archive)
  plan discover <id> [--no-blame]                   refresh PRs, branch presence, labels, dry runs, dependency hints
  plan triage-export <id> [--all] [--size 25]       batches + BRIEF.md for evaluator subagents (prints JSON)
  plan import <id> <verdicts.json>...
  plan decide <id> <pr> <branch|all> <undecided|backport|skip|defer> [--note T] [--group]   (--group: the whole dependency group)
  plan value <id> <pr> <high|medium|low> [--note T]  value for users/operators (kept across re-imports)
  plan equiv <id> <pr> <branch> [--confirm]        mark a detected branch-specific equivalent as not the same (--confirm undoes)
  plan review <id> <pr>... [--undo]                 accept the rows' decisions (whole dependency groups) and hide them from review
  plan comment <id> <pr> (--text T | --separate-backport | --clear)   queue a comment, posted after every lane is done
  plan comments <id> | post-comments <id>          list queued comments / post them now
  plan recommend <id> [--branch B] [--all]          reset decisions to the recommendations (--all: also your own)
  plan show <id> [--pr N] | report <id> [--out FILE] | labels <id> [--apply] [--removals]
  dep add <id> <pr> <depends-on> [--branch B] [--detail T] | dep set <id> <dep-id> <open|accepted|dismissed>
  lane <start|pick|pick-all|show|push-test|poll|squash|reset|push-final-fix> <id> <branch>
  report <id> <branch> [--out F] [--gist]   the backport report: each cherry-pick with why, adaptation and validation (--gist: a secret gist)
  pick diff <id> <branch> <pr> [--json]    the master commit and the backport, file by file, with the review context
  pick review <id> <branch> <pr> --verdict ok|adapted|concern --summary T [--concerns T]   record a diff review
  pick accept-review <id> <branch> <pr> --reason T   accept a review concern
  pick explain <id> <branch> <pr> (--queue [--question Q] | --file F | --text T)   queue an explain job (read-only Claude worker; with a question it answers that), or record its Markdown write-up
  pick analysis <id> <branch> <pr> --fixes T --relevance T --reason bug|security|divergence|dependency|test|build|other --compat none|behavior|breaking [--compat-note T]
  lane build <id> <branch> <pr>   run the build check (changed modules compile, changed tests, checkstyle) for a committed pick
  lane absorb <id> <branch>       squash fixup! commits into the picks they fix and update the pick shas
  lane resync <id> <branch>       point every pick at its commit again after the lane history was rewritten outside the engine
  lane accept-build <id> <branch> <pr> --reason T   accept a failing build check that is not the pick's fault
  lane resolved <id> <branch> <pr> [--tests A#m1+m2,B] [--result T] [--adaptations T]   after resolving; the tests that validated it, and why it still differs from master where the intent rules check it
  lane accept-intent <id> <branch> <pr> --reason T   (the user's decision) accept the differences from master that fail the intent rules
  pick compare <id> <branch> <pr> [--identical] [--json]   the pick's hunks next to master's: identical, context, modified, master-only, backport-only, and the intent rules
  lane unblock <id> <branch> <pr>  |  lane skip|drop <id> <branch> <pr> --reason T   (drop: also a committed pick; the lane is rebuilt)
  lane add-dep <id> <branch> <pr> <dep> [--detail T]   backport <dep> before <pr>, in master order (rebuilds the lane if needed)
  lane out-of-order <id> <branch> <pr> --reason T      let a late pick go on top instead of in master order
  lane rewind <id> <branch> --before <master-order>    re-apply every pick after that position
  lane pick-on-top <id> <branch> <pr> [--reason T]     a pushed lane: backport <pr> as a new commit on top (cherry-pick -x, build check)
  lane revert <id> <branch> <pr> --reason T            a pushed lane: revert the pick with an ordinary revert commit on top
                                                       (both stay local until push-final-fix; the report lists them)
  decisions <id>                                    what the backport waits for, with the options
  decisions <id> apply <key> <option> [--text T]    choose an option (the UI does the same)
  decisions <id> recommended                        choose the recommended option wherever it needs no input
  decisions <id> ask <key> --question Q             ask a read-only Claude worker about a decision before making it
  decisions <id> answer <job> (--file F | --text T)  (the ask worker) record the answer
  abort <id> [--reason T]                           reset every lane not yet pushed, delete test branches, back to planning
  lane phase <id> <branch> <phase>  |  lane finalize <id> <branch> [--allow-rebase]
  session reopen <id> --reason T                    make a finished (read-only) session editable again (autopilot off)
  ci rerun <id> <branch>
  advance <id> [--force]                            one autopilot step
  job list [--session ID] | show|run|log|cancel <job> | claim [--session ID] [--wait SECONDS]
  job done <job> --summary T | fail <job> --reason T | reply <job> <text>
  job ask <job> --question T [--recommend T] [--propose dep:<pr>:<dep>,drop:<pr>,rerun,reset]   ask the user; proposals and the recommendation become one-click options
`;

function parse(argv) {
  const pos = []; const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2); const n = argv[i + 1];
      if (n === undefined || n.startsWith('--')) opt[k] = true; else { opt[k] = n; i++; }
    } else pos.push(a);
  }
  return { pos, opt };
}
const out = (o) => console.log(typeof o === 'string' ? o : JSON.stringify(o, null, 2));
const need = (v, what) => { if (v === undefined || v === true) throw new Error(`missing ${what}`); return v; };

/** Context a worker needs, in one JSON document. */
function jobContext(id) {
  const j = jobs.job(id); const s = db.session(j.session_id);
  const ctx = { job: j, session: { id: s.id, title: s.title, repo: s.config.repo, source: s.config.source, sinceSha: s.config.sinceSha },
    skills: { cherryPick: path.join(SKILLS, 'pulsar-cherry-pick', 'SKILL.md'), investigateCi: path.join(SKILLS, 'investigate-ci', 'SKILL.md') } };
  if (j.branch) {
    const l = db.lane(j.session_id, j.branch);
    ctx.lane = { branch: l.branch, release: l.release, phase: l.phase, worktree: l.worktree, base: l.base_sha, head: l.head_sha,
      testBranch: l.test_branch, testPr: l.test_pr_url, ci: l.ci, attention: l.attention, reuseFrom: l.reuse_from };
    const items = new Map(plan.planView(j.session_id).items.map((it) => [it.pr, it]));
    const brief = (p) => {
      const it = items.get(p.pr) || {}; const t = it.targets?.[j.branch] || {};
      return { pr: p.pr, status: p.status, title: it.title, master: p.detail.master || p.source_sha, source: p.source_sha, picked: p.picked_sha,
        note: t.note, adapt: t.adapt, decisionNote: t.decision_note, detail: p.detail };
    };
    const picks = lane.lanePicks(j.session_id, j.branch);
    if (j.args.pr) {
      const p = picks.find((x) => x.pr === j.args.pr);
      const it = items.get(j.args.pr);
      ctx.pick = { ...brief(p), assessment: it?.assessment, deps: it?.deps, labels: it?.labels };
      if (j.type === 'resolve' && p) ctx.pick.tests = lane.changedTests(j.session_id, j.branch, p);
      if (p) {
        // PRs this pick builds on or conflicts with that the user left out in review: resolve without them.
        const cand = [...lane.unmetDeps(j.session_id, j.branch, p).map((d) => d.depends_on), ...(p.detail.conflictDeps || []).map((c) => c.depends_on)];
        ctx.pick.excludedInReview = [...new Set(cand)].filter((d) => lane.excludedInReview(j.session_id, j.branch, d))
          .map((d) => ({ pr: d, title: items.get(d)?.title, note: items.get(d)?.targets?.[j.branch]?.decision_note }));
      }
    }
    ctx.picks = picks.map((p) => ({ pr: p.pr, status: p.status, title: items.get(p.pr)?.title, picked: p.picked_sha, master: p.detail.master || p.source_sha,
      adapt: items.get(p.pr)?.targets?.[j.branch]?.adapt }));
    if (j.type === 'verify' && l.worktree) {
      const files = g.git(l.worktree, ['diff', '--name-only', `${l.base_sha}..HEAD`]).split('\n').filter(Boolean);
      ctx.modules = [...new Set(files.map((f) => f.split('/src/')[0]).filter((m) => m && !m.includes('.')))].sort();
    }
  }
  if (['triage-batch', 'triage-import'].includes(j.type)) ctx.planSkill = path.join(SKILLS, 'pulsar-backport-plan', 'SKILL.md');
  return ctx;
}

/** Engine jobs. Output goes to the job log; the summary goes to the job row. */
function runEngineJob(id) {
  const j = jobs.job(id); const sid = j.session_id; const b = j.branch;
  db.run(`UPDATE jobs SET status = 'running', started_at = COALESCE(started_at, ?), pid = ? WHERE id = ?`, db.now(), process.pid, id);
  try {
    let summary;
    switch (j.type) {
      case 'discover': { const r = plan.discover(sid); summary = `round ${r.round}: ${r.total} PRs, ${r.added} new`; break; }
      case 'triage': {
        // One worker per batch, in parallel; the import is queued when the last one finishes (jobs.finish).
        const t = plan.exportTriage(sid, { all: !!j.args.all, size: Number(j.args.size || 25), briefTemplate: path.join(SKILLS, 'pulsar-backport-plan', 'references', 'triage-brief.md') });
        const round = db.session(sid).config.round;
        const queued = t.batches.map((x) => jobs.enqueue(sid, null, 'triage-batch', { batch: x.name, file: x.file, out: x.out, brief: t.brief, dir: t.dir, round, count: x.count, instructions: j.args.instructions }));
        summary = t.batches.length ? `${t.total} PRs in ${t.batches.length} batches: ${t.batches.map((x) => `${x.name} (${x.count})`).join(', ')}; worker jobs ${queued.join(', ')}` : 'nothing to triage';
        break;
      }
      case 'start-lane': lane.startLane(sid, b); // fall through: picking starts right away
      case 'pick-all': { const r = lane.pickAll(sid, b); summary = `${r.results.filter((x) => x.status === 'picked').length} picked, stopped at ${r.last.status}${r.last.pr ? ` #${r.last.pr}` : ''}`; break; }
      case 'push-test': { const r = lane.pushTest(sid, b); summary = `pushed ${r.testBranch}, dispatched ${r.dispatched.join(', ') || 'no workflow'}`; break; }
      case 'rerun': { const r = lane.rerunFailed(sid, b); summary = `re-ran ${r.runs.length} run(s)`; break; }
      case 'squash': { const r = lane.squash(sid, b); summary = `squashed to ${g.short(r.squashed)}`; break; }
      case 'finalize': { const r = lane.finalize(sid, b, { allowRebase: !!j.args.allowRebase }); summary = r.status; break; }
      case 'push-final-fix': lane.pushFinalFix(sid, b); summary = 'pushed'; break;
      case 'post-comments': { const r = plan.postComments(sid); summary = `${r.posted} posted, ${r.failed} failed`; if (r.failed) throw new Error(summary); break; }
      case 'apply-labels': { const r = plan.applyLabels(sid, { removals: !!j.args.removals }); summary = `${r.added} added, ${r.removed} removed`; break; }
      case 'abort': { const r = lane.abortBackport(sid, { reason: j.args.reason || undefined, cancel: (jid) => jobs.cancel(jid) }); summary = `reset ${r.reset.join(', ') || 'nothing'}${r.kept.length ? `; kept ${r.kept.join(', ')}` : ''}`; break; }
      default: throw new Error(`not an engine job: ${j.type}`);
    }
    jobs.finish(id, 'done', { summary });
  } catch (e) {
    console.error(e.stack || e.message);
    jobs.finish(id, 'failed', { error: e.message });
    if (b) db.updateLane(sid, b, { attention: `${j.type} failed: ${e.message.slice(0, 300)}` });
    process.exitCode = 1;
  }
}

/**
 * The session a command changes, or null when it only reads (or names no session). A finished session refuses
 * every change; its plan, picks, diffs and reports (files and gists) stay readable.
 */
function sessionChangedBy(cmd, sub, pos, opt) {
  const readOnly = {
    session: ['list', 'create', 'show', 'reopen', 'next', 'archive', 'unarchive', 'delete'], plan: ['show', 'report', 'comments', ...(opt.apply ? [] : ['labels'])],
    lane: ['show'], pick: ['diff', 'compare', 'explain'], report: true, decisions: pos[0] === undefined, job: true,
  }[cmd];
  if (readOnly === true || (Array.isArray(readOnly) && readOnly.includes(sub))) return null;
  if (['session', 'plan', 'dep', 'lane', 'pick', 'ci'].includes(cmd)) return pos[0] || null;
  if (['decisions', 'advance', 'abort'].includes(cmd)) return sub || null;
  return null;
}

async function main() {
  const [cmd, sub, ...rest] = process.argv.slice(2);
  const { pos, opt } = parse(rest);
  const changes = sessionChangedBy(cmd, sub, pos, opt);
  if (changes && db.get('SELECT 1 FROM sessions WHERE id = ?', changes)) db.assertEditable(changes);
  switch (cmd) {
    case undefined: case 'help': case '--help': return out(HELP);
    case 'doctor': {
      db.open();
      const repo = plan.DEFAULT_REPO;
      const checks = { db: db.DB_PATH, node: process.version, git: g.GIT, repo, remote: null, gh: null, claude: null };
      try { checks.remote = g.remoteFor(repo, 'apache/pulsar'); } catch (e) { checks.remote = `ERROR ${e.message}`; }
      const { spawnSync } = await import('node:child_process');
      const gh = spawnSync('gh', ['auth', 'status'], { encoding: 'utf8' }); checks.gh = gh.status === 0 ? 'ok' : (gh.stderr || '').trim();
      const cl = spawnSync(process.env.BPT_CLAUDE || 'claude', ['--version'], { encoding: 'utf8' }); checks.claude = cl.status === 0 ? cl.stdout.trim() : 'not found';
      checks.cherryPickSkill = fs.existsSync(path.join(SKILLS, 'pulsar-cherry-pick', 'SKILL.md'));
      const s = (await import('./lib/server.mjs')).serverInfo(); checks.server = s ? `running (pid ${s.pid}) ${s.urls.join(' ')}` : 'not running (bpt serve)';
      return out(checks);
    }
    case 'url': {
      db.open();
      const s = (await import('./lib/server.mjs')).serverInfo();
      if (!s) { console.error('bpt server is not running; start it with: bpt serve [--port 8765]'); process.exit(1); }
      if (opt.open) (await import('node:child_process')).spawn('open', [s.url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
      console.log(s.urls.join('\n')); return;
    }
    case 'serve': {
      const { serve } = await import('./lib/server.mjs');
      return serve({ port: opt.port ? Number(opt.port) : null, open: !!opt.open });
    }
    case 'session': {
      if (sub === 'list') {
        return out(db.all('SELECT id, title, status, config, updated_at FROM sessions ORDER BY updated_at DESC')
          .map(({ config, ...x }) => ({ ...x, archived: db.J(config, {}).archived?.at || null })).filter((x) => opt.all || !x.archived));
      }
      if (sub === 'create') {
        const s = plan.createSession({ id: pos[0] || plan.proposeSessionId(), title: opt.title, repo: opt.repo || plan.DEFAULT_REPO,
          branches: opt.branches ? plan.parseBranches(opt.branches) : opt.after ? null : need(opt.branches, '--branches'),
          sincePr: opt['since-pr'] && Number(opt['since-pr']), sinceSha: opt['since-sha'], remote: opt.remote || null,
          scope: opt.scope || 'both', after: opt.after || null, list: typeof opt.list === 'string' ? opt.list : null,
          instructions: typeof opt.instructions === 'string' ? opt.instructions : opt['instructions-file'] ? fs.readFileSync(opt['instructions-file'], 'utf8') : null });
        return out({ id: s.id, sinceSha: s.config.sinceSha, scope: s.config.scope, after: s.config.after, lanes: s.config.branches,
          ...(s.config.list ? { list: s.config.list.map((x) => ({ ref: x.ref, pr: x.pr, sha: x.sha.slice(0, 12) })) } : {}), instructions: s.config.instructions || null });
      }
      const sid = need(pos[0], 'session id');
      if (sub === 'next') return out(plan.nextSession(sid));
      if (sub === 'archive') return out(plan.archiveSession(sid, true, typeof opt.reason === 'string' ? opt.reason : null) ? 'archived' : 'already archived');
      if (sub === 'unarchive') return out(plan.archiveSession(sid, false) ? 'unarchived' : 'not archived');
      if (sub === 'delete') { plan.deleteSession(sid); return out('deleted'); }
      if (sub === 'show') return out({ ...db.session(sid), lanes: db.all('SELECT branch, release, phase, attention, test_pr_url FROM lanes WHERE session_id = ? ORDER BY seq', sid) });
      if (sub === 'list-edit') return out(plan.editList(sid, { add: opt.add || null, remove: opt.remove || null }));
      if (sub === 'instructions') return out({ instructions: plan.setInstructions(sid, opt.clear ? null : typeof opt.text === 'string' ? opt.text : opt.file ? fs.readFileSync(opt.file, 'utf8') : need(null, '--text, --file or --clear')) });
      if (sub === 'reopen') { plan.reopenSession(sid, need(opt.reason, '--reason')); return out('ok'); }
      if (sub === 'start-backport') { db.run(`UPDATE sessions SET status = 'backporting', updated_at = ? WHERE id = ?`, db.now(), sid); db.event(sid, 'Backporting started'); return out('ok'); }
      if (sub === 'config') {
        const patch = {};
        for (const kv of pos.slice(1)) { const [k, ...v] = kv.split('='); const s = v.join('='); patch[k] = s === 'true' ? true : s === 'false' ? false : /^\d+$/.test(s) ? Number(s) : s === 'null' ? null : s; }
        return out(plan.saveConfig(sid, patch));
      }
      break;
    }
    case 'plan': {
      const sid = need(pos[0], 'session id');
      if (sub === 'discover') return out(plan.discover(sid, { blame: !opt['no-blame'] }));
      if (sub === 'triage-export') return out(plan.exportTriage(sid, { all: !!opt.all, size: Number(opt.size || 25), briefTemplate: path.join(SKILLS, 'pulsar-backport-plan', 'references', 'triage-brief.md') }));
      if (sub === 'import') { const r = pos.slice(1).map((f) => plan.importVerdicts(sid, f)); return out(r); }
      if (sub === 'decide') {
        const [, pr, branch, decision] = pos;
        const branches = branch === 'all' ? db.all('SELECT branch FROM lanes WHERE session_id = ?', sid).map((l) => l.branch) : [branch];
        return out(plan.setDecisions(sid, branches.map((b) => ({ pr: Number(pr), branch: b, decision, note: typeof opt.note === 'string' ? opt.note : null })), { group: !!opt.group }));
      }
      if (sub === 'value') { plan.setValue(sid, Number(pos[1]), pos[2], typeof opt.note === 'string' ? opt.note : undefined); return out('ok'); }
      if (sub === 'equiv') { plan.rejectEquivalent(sid, Number(pos[1]), need(pos[2], 'branch'), !opt.confirm); return out('ok'); }
      if (sub === 'review') return out(plan.setReviewed(sid, pos.slice(1).map(Number), !opt.undo));
      if (sub === 'comment') {
        const pr = Number(need(pos[1], 'pr'));
        const text = opt.clear ? '' : opt['separate-backport'] ? plan.separateBackportText(sid, pr) : need(opt.text, '--text');
        plan.setComment(sid, pr, text); return out(text ? { pr, comment: text } : 'removed');
      }
      if (sub === 'comments') return out(plan.pendingComments(sid));
      if (sub === 'post-comments') return out(plan.postComments(sid));
      if (sub === 'recommend') return out(plan.applyRecommendations(sid, { branch: opt.branch || null, all: !!opt.all }));
      if (sub === 'show') { const v = plan.planView(sid); return out(opt.pr ? v.items.find((x) => x.pr === Number(opt.pr)) : v); }
      if (sub === 'report') { const md = plan.report(sid); if (opt.out) { fs.writeFileSync(opt.out, md); return out(opt.out); } return out(md); }
      if (sub === 'labels') return out(opt.apply ? plan.applyLabels(sid, { removals: !!opt.removals }) : plan.labelPlan(sid));
      break;
    }
    case 'dep': {
      // A dependency merged before the plan's range joins the plan (and the started lanes' picks).
      const pullIn = (sid) => {
        const p = plan.pullInDependencies(sid);
        if (p.added.length) for (const l of db.all(`SELECT branch FROM lanes WHERE session_id = ? AND phase != 'not-started'`, sid)) lane.syncPicks(sid, l.branch);
        return p.added.length || p.missing.length ? { ok: true, pulledIn: p.added, notOnMaster: p.missing } : 'ok';
      };
      const sid = need(pos[0], 'session id');
      if (sub === 'add') {
        const [, pr, dep] = pos.map(Number);
        db.run(`INSERT OR IGNORE INTO deps (session_id, pr, depends_on, branch, source, detail, phase, created_at) VALUES (?,?,?,?,?,?,?,?)`,
          sid, pr, dep, opt.branch || null, 'manual', opt.detail || null, 'backport', db.now());
        db.event(sid, `Dependency recorded: #${pr} needs #${dep}${opt.detail ? ` (${opt.detail})` : ''}`, { branch: opt.branch || null, level: 'attention' });
        return out(pullIn(sid));
      }
      if (sub === 'set') { lane.setDep(sid, Number(pos[1]), pos[2]); return out(pullIn(sid)); }
      break;
    }
    case 'report': {
      const [sid, branch] = [need(sub, 'session id'), need(pos[0], 'branch')];
      if (opt.gist) return out(report.createGist(sid, branch));
      if (opt.out) { fs.writeFileSync(opt.out, report.laneReport(sid, branch)); return out({ file: opt.out }); }
      console.log(report.laneReport(sid, branch)); return;
    }
    case 'pick': {
      const [sid, branch, pr] = [need(pos[0], 'session id'), need(pos[1], 'branch'), Number(need(pos[2], 'pr'))];
      switch (sub) {
        case 'diff': { const d = review.pickDiffs(sid, branch, pr); if (opt.json) return out(d); console.log(review.diffText(d)); return; }
        case 'compare': { const c = review.comparePickHunks(sid, branch, pr, { identical: !!opt.identical }); if (opt.json) return out(c); console.log(review.compareText(c)); return; }
        case 'review': return out(review.record(sid, branch, pr, { verdict: need(opt.verdict, '--verdict'), summary: typeof opt.summary === 'string' ? opt.summary : null,
          concerns: typeof opt.concerns === 'string' ? opt.concerns : null, job: process.env.BPT_JOB ? Number(process.env.BPT_JOB) : null }));
        case 'accept-review': review.accept(sid, branch, pr, need(opt.reason, '--reason')); return out('ok');
        case 'explain': {
          if (opt.queue) return out({ job: jobs.enqueue(sid, null, 'explain', { branch, pr, question: typeof opt.question === 'string' ? opt.question : undefined }) });
          const text = typeof opt.file === 'string' ? fs.readFileSync(opt.file, 'utf8') : typeof opt.text === 'string' ? opt.text : null;
          return out(review.recordExplanation(sid, branch, pr, need(text, '--file or --text'), process.env.BPT_JOB ? Number(process.env.BPT_JOB) : null));
        }
        case 'analysis': return out(review.recordAnalysis(sid, branch, pr, { fixes: typeof opt.fixes === 'string' ? opt.fixes : null,
          relevance: typeof opt.relevance === 'string' ? opt.relevance : null, reason: opt.reason, compat: opt.compat,
          compatNote: typeof opt['compat-note'] === 'string' ? opt['compat-note'] : null, job: process.env.BPT_JOB ? Number(process.env.BPT_JOB) : null }));
      }
      break;
    }
    case 'lane': {
      const [sid, branch, arg] = [need(pos[0], 'session id'), need(pos[1], 'branch'), pos[2]];
      switch (sub) {
        case 'start': return out(lane.startLane(sid, branch));
        case 'pick': return out(lane.pickNext(sid, branch));
        case 'pick-all': return out(lane.pickAll(sid, branch).last);
        case 'show': return out({ ...db.lane(sid, branch), picks: lane.lanePicks(sid, branch) });
        case 'build': { const p = lane.lanePicks(sid, branch).find((x) => x.pr === Number(need(arg, 'pr'))); if (!p?.picked_sha) throw new Error('not a committed pick'); return out(lane.buildPick(sid, branch, p)); }
        case 'absorb': return out(lane.absorbFixups(sid, branch));
        case 'resync': return out(lane.resyncPicks(sid, branch));
        case 'accept-build': lane.acceptBuild(sid, branch, Number(need(arg, 'pr')), need(opt.reason, '--reason')); return out('ok');
        case 'resolved': return out(lane.markResolved(sid, branch, Number(need(arg, 'pr')), { tests: typeof opt.tests === 'string' ? opt.tests : null, result: typeof opt.result === 'string' ? opt.result : null,
          adaptations: typeof opt.adaptations === 'string' ? opt.adaptations : null }));
        case 'accept-intent': lane.acceptIntent(sid, branch, Number(need(arg, 'pr')), need(opt.reason, '--reason')); return out('ok');
        case 'unblock': return out(lane.unblock(sid, branch, Number(need(arg, 'pr'))));
        case 'skip': lane.skipPick(sid, branch, Number(need(arg, 'pr')), need(opt.reason, '--reason')); return out('ok');
        case 'drop': return out(lane.dropPick(sid, branch, Number(need(arg, 'pr')), need(opt.reason, '--reason')));
        case 'add-dep': return out(lane.addDependency(sid, branch, Number(need(arg, 'pr')), Number(need(pos[3], 'dependency PR')), typeof opt.detail === 'string' ? opt.detail : undefined));
        case 'out-of-order': lane.pickOutOfOrder(sid, branch, Number(need(arg, 'pr')), need(opt.reason, '--reason')); return out('ok');
        case 'rewind': return out(lane.rewind(sid, branch, { before: Number(need(opt.before, '--before')), reason: typeof opt.reason === 'string' ? opt.reason : 'rewound from the CLI' }));
        case 'phase': lane.setPhase(sid, branch, need(arg, 'phase'), opt.note); return out('ok');
        case 'push-test': return out(lane.pushTest(sid, branch));
        case 'poll': return out(lane.pollCi(sid, branch));
        case 'squash': return out(lane.squash(sid, branch));
        case 'finalize': return out(lane.finalize(sid, branch, { allowRebase: !!opt['allow-rebase'] }));
        case 'push-final-fix': lane.pushFinalFix(sid, branch); return out('ok');
        case 'pick-on-top': return out(lane.pickOnTop(sid, branch, Number(need(arg, 'pr')), { reason: typeof opt.reason === 'string' ? opt.reason : null }));
        case 'revert': return out(lane.revertOnTop(sid, branch, Number(need(arg, 'pr')), { reason: need(opt.reason, '--reason') }));
        case 'reset': lane.resetLane(sid, branch); return out('ok');
      }
      break;
    }
    case 'ci': {
      if (sub === 'rerun') {
        const [sid, branch] = pos; const l = db.lane(sid, branch); const cfg = db.session(sid).config;
        const kind = l.phase.startsWith('final') ? 'final' : 'test';
        if ((l.ci[kind]?.reruns || 0) >= (cfg.maxReruns || 3)) throw new Error(`rerun limit (${cfg.maxReruns || 3}) reached for this commit; ask the user`);
        return out(lane.rerunFailed(sid, branch));
      }
      break;
    }
    case 'advance': return out(autopilot.advance(need(sub, 'session id'), { force: !!opt.force }));
    case 'decisions': {
      const sid = need(sub, 'session id');
      if (pos[0] === 'recommended') return out(control.applyRecommended(sid));
      if (pos[0] === 'apply') return out(control.apply(sid, need(pos[1], 'decision key'), need(pos[2], 'option'), typeof opt.text === 'string' ? opt.text : undefined));
      if (pos[0] === 'ask') return out(control.askAbout(sid, need(pos[1], 'decision key'), need(typeof opt.question === 'string' ? opt.question : null, '--question')));
      if (pos[0] === 'answer') {
        const text = typeof opt.file === 'string' ? fs.readFileSync(opt.file, 'utf8') : typeof opt.text === 'string' ? opt.text : null;
        jobs.recordAnswer(Number(need(pos[1], 'job id')), need(text, '--file or --text')); return out('ok');
      }
      return out(control.list(sid));
    }
    case 'abort': {
      const sid = need(sub, 'session id');
      return out(lane.abortBackport(sid, { reason: typeof opt.reason === 'string' ? opt.reason : undefined, cancel: (jid) => jobs.cancel(jid) }));
    }
    case 'job': {
      switch (sub) {
        case 'list': return out(db.all(`SELECT id, session_id, branch, type, runner, status, created_at, finished_at FROM jobs ${opt.session ? 'WHERE session_id = ?' : ''} ORDER BY id DESC LIMIT 50`, ...(opt.session ? [opt.session] : [])));
        case 'show': return out(jobContext(Number(need(pos[0], 'job id'))));
        case 'run': return runEngineJob(Number(need(pos[0], 'job id')));
        case 'log': return out(jobs.readLog(Number(need(pos[0], 'job id'))).lines.map((l) => `[${l.kind}] ${l.text}`).join('\n'));
        case 'cancel': jobs.cancel(Number(pos[0])); return out('ok');
        case 'claim': {
          const until = Date.now() + Number(opt.wait || 0) * 1000;
          for (;;) {
            const j = jobs.claim(opt.session || null);
            if (j) return out(jobContext(j.id));
            if (Date.now() >= until) return out({ job: null });
            await new Promise((r) => setTimeout(r, 5000));
          }
        }
        case 'done': jobs.finish(Number(pos[0]), 'done', { summary: need(opt.summary, '--summary') }); return out('ok');
        case 'fail': jobs.finish(Number(pos[0]), 'failed', { error: need(opt.reason, '--reason') }); return out('ok');
        case 'ask': {
          const id = Number(pos[0]); const j = jobs.job(id);
          const all = control.parseProposals(opt.propose === true ? '' : opt.propose, j.args.pr);
          // A dependency the user left out in review is not asked about again.
          const left = j.branch ? all.filter((p) => p.type === 'dep' && lane.excludedInReview(j.session_id, j.branch, p.dep)) : [];
          const proposals = all.filter((p) => !left.includes(p));
          if (left.length && !proposals.length) {
            // Answered here: the question is not sent and the job stays with the worker.
            const prs = left.map((p) => `#${p.dep}`).join(', '); const them = left.length > 1 ? 'them' : 'it'; const pr = left[0].pr;
            db.event(j.session_id, `Job ${id} asked for ${prs}, left out in review; told it to go on without ${them}`, { branch: j.branch, job: id });
            return out(`NOT ASKED. The user left ${prs} out of ${j.branch} in plan review (decision skip), so ${them} will not be backported. `
              + `This job is still yours: make #${pr} work without ${them}, adapting the change to the code the branch has${j.type === 'resolve' ? ', and finish with lane resolved' : ''}. `
              + `Only if #${pr} cannot work at all without ${prs}, ask with --propose drop:${pr}.`);
          }
          const recommendation = typeof opt.recommend === 'string' ? opt.recommend : null;
          const question = need(opt.question, '--question') + (left.length ? `\n(Not offered: ${left.map((p) => `#${p.dep}`).join(', ')}, left out in review.)` : '');
          jobs.finish(id, 'waiting', { question, proposals, recommendation });
          if (j.branch) db.updateLane(j.session_id, j.branch, { attention: `Job ${id} asks a question (Decisions needed)` });
          return out('ok');
        }
        case 'reply': jobs.reply(Number(pos[0]), pos.slice(1).join(' ')); return out('ok');
      }
      break;
    }
  }
  throw new Error(`unknown command: ${[cmd, sub].filter(Boolean).join(' ')}\n\n${HELP}`);
}

main().catch((e) => { console.error(`bpt: ${e.message}`); process.exit(1); });
