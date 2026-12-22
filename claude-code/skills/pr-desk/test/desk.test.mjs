// End to end against a fake `gh` and real temporary git repositories: sync my PRs, find the worktrees I already have
// for them, derive who has the last word, draft and post replies (with the staleness and unpushed-commit checks),
// start new work, register a worktree, push.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pdk-test-')));
const BIN = path.join(TMP, 'bin'); fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(HERE, 'fake-gh.mjs')}" "$@"\n`, { mode: 0o755 });
process.env.PATH = `${BIN}:${process.env.PATH}`;
process.env.PDK_HOME = path.join(TMP, 'home');
process.env.FAKE_GH_STATE = path.join(TMP, 'gh.json');
process.env.GIT_CONFIG_GLOBAL = path.join(TMP, 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = master\n');

const sh = (cwd, ...a) => { const r = spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); return r.stdout.trim(); };
// upstream (o/r), my fork (me/r), and my clone with both as remotes.
const UP = path.join(TMP, 'up.git'); const FORK = path.join(TMP, 'fork.git'); const CO = path.join(TMP, 'clone');
spawnSync('git', ['init', '--bare', '-q', UP]); spawnSync('git', ['init', '--bare', '-q', FORK]);
spawnSync('git', ['clone', '-q', UP, CO]);
fs.writeFileSync(path.join(CO, 'a.txt'), 'one\n'); sh(CO, 'add', '.'); sh(CO, 'commit', '-qm', 'base'); sh(CO, 'push', '-q', 'origin', 'master');
sh(CO, 'remote', 'set-url', 'origin', 'https://github.com/o/r.git'); sh(CO, 'config', 'remote.origin.pushurl', UP); sh(CO, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
// git fetches from the URL: point https URLs at the local bare repos.
fs.appendFileSync(process.env.GIT_CONFIG_GLOBAL, `[url "${UP}"]\n\tinsteadOf = https://github.com/o/r.git\n[url "${FORK}"]\n\tinsteadOf = https://github.com/me/r.git\n`);
sh(CO, 'remote', 'add', 'forked', 'https://github.com/me/r.git');
// PR 1: branch feat-one, already in a Claude Code worktree under another branch name that pushes to it.
sh(CO, 'checkout', '-qb', 'feat-one'); fs.writeFileSync(path.join(CO, 'a.txt'), 'one\ntwo\n'); sh(CO, 'commit', '-qam', 'feat one');
sh(CO, 'push', '-q', 'forked', 'feat-one'); const HEAD1 = sh(CO, 'rev-parse', 'HEAD'); sh(CO, 'checkout', '-q', 'master');
sh(CO, 'branch', '-q', 'claude-local', 'feat-one'); sh(CO, 'branch', '-q', '--set-upstream-to=forked/feat-one', 'claude-local');
const CLAUDE_WT = path.join(CO, '.claude', 'worktrees', 'agent-x');
sh(CO, 'worktree', 'add', '-q', CLAUDE_WT, 'claude-local');
// PR 2: branch feat-two, no worktree.
sh(CO, 'checkout', '-qb', 'feat-two'); fs.writeFileSync(path.join(CO, 'b.txt'), 'b\n'); sh(CO, 'add', '.'); sh(CO, 'commit', '-qm', 'feat two');
sh(CO, 'push', '-q', 'forked', 'feat-two'); const HEAD2 = sh(CO, 'rev-parse', 'HEAD'); sh(CO, 'checkout', '-q', 'master'); sh(CO, 'branch', '-qD', 'feat-two');

const at = (h) => new Date(Date.now() - h * 3600_000).toISOString();
const c = (id, author, body, hoursAgo) => ({ id: `N${id}`, databaseId: id, author: { login: author }, body, createdAt: at(hoursAgo), url: `u${id}` });
const pr = (number, branch, head, extra = {}) => ({ id: `PR${number}`, number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, state: 'OPEN', isDraft: false, merged: false,
  updatedAt: at(1), createdAt: at(50), additions: 1, deletions: 0, changedFiles: 1, headRefName: branch, headRefOid: head, baseRefName: 'master', mergeable: 'MERGEABLE',
  reviewDecision: null, headRepository: { nameWithOwner: 'me/r' }, repository: { nameWithOwner: 'o/r' }, author: { login: 'me' }, labels: { nodes: [] },
  commits: { nodes: [{ commit: { oid: head, committedDate: at(5), statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] },
  reviewRequests: { nodes: [] }, latestOpinionatedReviews: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: [] }, reviewThreads: { nodes: [] }, ...extra });
fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify({ prs: {
  1: pr(1, 'feat-one', HEAD1, {
    reviewThreads: { nodes: [
      { id: 'T1', isResolved: false, isOutdated: false, path: 'a.txt', line: 2, comments: { nodes: [c(101, 'rev', 'Why two?', 10)] } },
      { id: 'T2', isResolved: false, isOutdated: false, path: 'a.txt', line: 1, comments: { nodes: [c(201, 'rev', 'nit', 10), c(202, 'me', 'done', 9)] } },
      { id: 'T3', isResolved: true, isOutdated: false, path: 'a.txt', line: 1, comments: { nodes: [c(301, 'rev', 'old', 20)] } },
      { id: 'T4', isResolved: false, isOutdated: false, path: 'a.txt', line: 1, comments: { nodes: [c(401, 'me', 'note to self', 20)] } },
    ] },
    reviews: { nodes: [
      { id: 'R1', databaseId: 1, author: { login: 'rev' }, state: 'CHANGES_REQUESTED', body: 'first concern', submittedAt: at(30), url: 'r1' },
      { id: 'R2', databaseId: 2, author: { login: 'rev' }, state: 'CHANGES_REQUESTED', body: 'remaining concern', submittedAt: at(10), url: 'r2' },
      { id: 'R3', databaseId: 3, author: { login: 'other' }, state: 'APPROVED', body: 'LGTM', submittedAt: at(8), url: 'r3' },
    ] },
    comments: { nodes: [c(501, 'github-actions[bot]', 'CI report', 3), c(502, 'other', 'When will this land?', 2)] },
  }),
  2: pr(2, 'feat-two', HEAD2, { mergeable: 'CONFLICTING' }),
} }));
const gh = () => JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, 'utf8'));

const db = await import('../scripts/lib/db.mjs');
const desk = await import('../scripts/lib/desk.mjs');
const git = await import('../scripts/lib/git.mjs');
const work = await import('../scripts/lib/work.mjs');
const G = await import('../scripts/lib/github.mjs');
const tmux = await import('../scripts/lib/tmux.mjs');
const { addRepo } = await import('../scripts/lib/repos.mjs');
const CHANGES = await import('../scripts/lib/changes.mjs');

test('add the repo: upstream and fork remotes come from the clone', async () => {
  const r = await addRepo('o/r', { checkout: CO });
  assert.equal(r.upstream_remote, 'origin');
  assert.equal(r.push_remote, 'forked');
});

test('sync: lanes, feedback with the last word, and the Claude worktree found for a new PR', async () => {
  await desk.sync('o/r');
  const one = db.itemByPr('o/r', 1); const two = db.itemByPr('o/r', 2);
  assert.equal(one.worktree, CLAUDE_WT, 'the worktree whose branch tracks the PR branch is attached');
  assert.equal(one.lane, 'answer');
  assert.equal(two.lane, 'fix', 'conflicts');
  assert.equal(two.worktree, null);
  const by = Object.fromEntries(db.feedbackOf(one.id).map((f) => [f.gh_id, f.needs]));
  assert.deepEqual(by, { T1: 'answer', T2: 'waiting', T3: 'none', T4: 'none', R1: 'none', R2: 'answer', R3: 'none', N502: 'answer' },
    'superseded review, approval, bot comment and my own note need no answer');
});

test('findPrWorktree prefers the branch, then tracking, then a worktree at the PR head', () => {
  assert.equal(git.findPrWorktree(CO, { branch: 'feat-one', head_sha: HEAD1 }).why.includes('tracks'), true);
  const detached = path.join(TMP, 'det'); sh(CO, 'worktree', 'add', '-q', '--detach', detached, HEAD2);
  const w = git.findPrWorktree(CO, { branch: 'feat-two', head_sha: HEAD2 });
  assert.equal(w.path, detached); assert.match(w.why, /PR head/);
  sh(CO, 'worktree', 'remove', detached);
});

test('reply drafts: autosaved text, "no reply needed", and posting with the checks', async () => {
  const one = db.itemByPr('o/r', 1);
  const fb = Object.fromEntries(db.feedbackOf(one.id).map((f) => [f.gh_id, f]));
  desk.setReply(fb.T1.id, { reply: 'Because of X.', resolve: true });
  desk.setReply(fb.N502.id, { reply: 'Next week.' });
  desk.markHandled(fb.R2.id);
  assert.equal(db.feedback(fb.R2.id).needs, 'none');
  // An unpushed commit in the worktree must be acknowledged first.
  fs.writeFileSync(path.join(CLAUDE_WT, 'a.txt'), 'one\ntwo\nthree\n'); sh(CLAUDE_WT, 'commit', '-qam', 'local');
  await assert.rejects(desk.post(one.id, [fb.T1.id, fb.N502.id]), (e) => e.code === 'ACK' && e.lint[0].label === 'unpushed');
  // A reply drafted before the reviewer wrote again is held back.
  const s = gh(); s.prs[1].comments.nodes.push(c(503, 'other', 'Also: ping', 1)); fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(s));
  const r = await desk.post(one.id, [fb.T1.id, fb.N502.id], { ack: ['unpushed'] });
  assert.ok(r.results.find((x) => x.id === fb.T1.id).url);
  assert.match(r.results.find((x) => x.id === fb.N502.id)?.error || '', /wrote again|no longer/);
  const w = gh().writes;
  assert.deepEqual(w.map((x) => Object.keys(x)[0]), ['reply', 'resolve']);
  assert.equal(w[0].reply, 101, 'replies go to the thread\'s first comment');
  const t1 = db.feedback(fb.T1.id);
  assert.equal(t1.resolved, 1); assert.equal(t1.needs, 'none', 'resolved after the reply'); assert.equal(t1.reply, null, 'a posted draft is cleared');
});

test('a conversation reply quotes what it answers', async () => {
  const one = db.itemByPr('o/r', 1);
  const f = db.feedbackOf(one.id).find((x) => x.gh_id === 'N503');
  desk.setReply(f.id, { reply: 'Pong.' });
  await desk.post(one.id, [f.id], { ack: ['unpushed'] });
  const last = gh().writes.at(-1);
  assert.match(last.body, /^@other\s*\n> Also: ping\n\nPong\.$/);
});

test('push: to the PR branch from a differently named branch; never a base branch', () => {
  const one = db.itemByPr('o/r', 1);
  const r = git.push(db.repo('o/r'), one);
  assert.equal(r.branch, 'feat-one'); assert.equal(r.remote, 'forked');
  assert.equal(sh(FORK, 'rev-parse', 'refs/heads/feat-one'), sh(CLAUDE_WT, 'rev-parse', 'HEAD'));
  assert.throws(() => git.push(db.repo('o/r'), { ...one, branch: 'master' }), /base branch/);
});

test('the PR worktree is created from the PR head when there is none', async () => {
  const two = db.itemByPr('o/r', 2);
  const w = git.ensurePrWorktree(db.repo('o/r'), two);
  assert.equal(w.created, true);
  assert.equal(sh(w.path, 'branch', '--show-current'), 'feat-two');
  assert.equal(sh(w.path, 'rev-parse', 'HEAD'), HEAD2);
  assert.equal(sh(w.path, 'rev-parse', '--abbrev-ref', '@{u}'), 'forked/feat-two');
});

test('new work: a topic branch from the latest base, pushing to my fork; links to its PR later', async () => {
  const r = await work.newWork({ repo: 'o/r', branch: 'feat-three', title: 'Third', prompt: 'Do it' });
  const it = db.item(r.id);
  assert.equal(it.state, 'LOCAL'); assert.equal(it.lane, 'local');
  assert.equal(sh(it.worktree, 'config', 'branch.feat-three.pushRemote'), 'forked');
  assert.match(work.preset(r.id, 'new'), /Do it/);
  await assert.rejects(work.newWork({ repo: 'o/r', branch: 'master' }), /base branch|already/);
  fs.writeFileSync(path.join(it.worktree, 'c.txt'), 'c\n'); sh(it.worktree, 'add', '.'); sh(it.worktree, 'commit', '-qm', 'three');
  const p = git.push(db.repo('o/r'), it); assert.equal(p.remote, 'forked');
  const s = gh(); s.prs[3] = pr(3, 'feat-three', sh(it.worktree, 'rev-parse', 'HEAD')); fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(s));
  await desk.sync('o/r');
  const now = db.item(r.id);
  assert.equal(now.number, 3); assert.equal(now.state, 'OPEN');
});

test('register: an existing worktree without a PR becomes local work', async () => {
  const wt = path.join(TMP, 'wip'); sh(CO, 'worktree', 'add', '-q', '-b', 'wip-x', wt, 'master');
  assert.ok(work.discover().some((d) => d.path === wt));
  const r = await work.register({ path: wt });
  assert.equal(db.item(r.id).state, 'LOCAL');
  assert.ok(!work.discover().some((d) => d.path === wt));
});

test('merged PRs move to done', async () => {
  const s = gh(); s.prs[2].state = 'MERGED'; s.prs[2].merged = true; fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(s));
  await desk.sync('o/r');
  assert.equal(db.itemByPr('o/r', 2).lane, 'done');
});

test('Claude is ready when its input box shows, also with the session name in the border', () => {
  assert.ok(tmux.claudeReady('──────── #1 feat ─\n❯ \n────────────\n'));
  assert.ok(!tmux.claudeReady('────────────\n ❯ No, start without it\n Enter to confirm'));
});

test('deriveFeedback ignores bots and configured authors', () => {
  const p = { reviewThreads: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: [c(1, 'codecov', 'x', 1), c(2, 'noisy', 'y', 1), c(3, 'human', 'z', 1)] } };
  assert.deepEqual(G.deriveFeedback(p, 'me', { ignore: ['noisy'] }).map((f) => f.author), ['human']);
});

// --- regressions from the reviews ---

test('a second reply to the same thread posts; a draft changed after the preview does not', async () => {
  const one = db.itemByPr('o/r', 1);
  const s = gh(); const t = s.prs[1].reviewThreads.nodes.find((x) => x.id === 'T2');
  t.comments.nodes.push(c(203, 'rev', 'one more thing', 0.5)); fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(s));
  await desk.syncItem(one.id);
  const f = db.feedbackOf(one.id).find((x) => x.gh_id === 'T2');
  assert.equal(f.needs, 'answer');
  desk.setReply(f.id, { reply: 'First.' });
  await desk.post(one.id, [f.id], { ack: ['unpushed'] });
  const again = gh(); again.prs[1].reviewThreads.nodes.find((x) => x.id === 'T2').comments.nodes.push(c(204, 'rev', 'and?', 0.1));
  fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(again));
  await desk.syncItem(one.id);
  desk.setReply(f.id, { reply: 'Second.' });
  await assert.rejects(desk.post(one.id, [f.id], { ack: ['unpushed'], texts: { [f.id]: { reply: 'Something else.' } } }), /changed after the preview/);
  const r = await desk.post(one.id, [f.id], { ack: ['unpushed'], texts: { [f.id]: { reply: 'Second.', resolve: false } } });
  assert.ok(r.results[0].url, 'the second reply posts');
  assert.equal(gh().writes.at(-1).body, 'Second.');
});

test('a review body is settled by a later approval from the same reviewer', () => {
  const p = { reviewThreads: { nodes: [] }, comments: { nodes: [] }, reviews: { nodes: [
    { id: 'A', author: { login: 'rev' }, state: 'CHANGES_REQUESTED', body: 'fix X', submittedAt: at(5) },
    { id: 'B', author: { login: 'rev' }, state: 'APPROVED', body: '', submittedAt: at(1) }] } };
  assert.equal(G.deriveFeedback(p, 'me').find((f) => f.gh_id === 'A').needs, 'none');
});

test('long threads: the root comment is kept for replies, the latest decides the last word', () => {
  const p = { reviews: { nodes: [] }, comments: { nodes: [] }, reviewThreads: { nodes: [{ id: 'TL', isResolved: false, path: 'a', root: { nodes: [c(1, 'rev', 'root', 9)] },
    comments: { nodes: [c(60, 'me', 'answer', 3), c(61, 'rev', 'follow-up', 1)] } }] } };
  const f = G.deriveFeedback(p, 'me')[0];
  assert.equal(f.first_db_id, 1); assert.equal(f.last_id, 'N61'); assert.equal(f.needs, 'answer');
});

test('a stacked branch is not attached to its parent PR, and pushing from another branch that tracks elsewhere is refused', () => {
  const base = path.join(TMP, 'stack');
  sh(CO, 'worktree', 'add', '-q', '-b', 'child', base, HEAD2);
  fs.writeFileSync(path.join(base, 'd.txt'), 'd\n'); sh(base, 'add', '.'); sh(base, 'commit', '-qm', 'child');
  sh(base, 'push', '-q', 'forked', 'child'); sh(base, 'branch', '-q', '--set-upstream-to=forked/child');
  assert.notEqual(git.findPrWorktree(CO, { branch: 'nope', head_sha: HEAD2 })?.path, base, 'a worktree merely ahead of the PR head is not attached');
  assert.throws(() => git.push(db.repo('o/r'), { id: 0, number: 9, branch: 'feat-two', head_repo: 'me/r', base_ref: 'master', head_sha: HEAD2, worktree: base }), /tracks forked\/child/);
  sh(CO, 'worktree', 'remove', '--force', base);
});

test('an old merged PR on a reused branch name is not linked to new local work', async () => {
  const s = gh(); s.prs[8] = pr(8, 'reused', HEAD1, { state: 'MERGED', merged: true, createdAt: at(1000) }); fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(s));
  assert.equal(await G.prForBranch('o/r', 'reused', 'me', new Date().toISOString()), null);
  assert.equal((await G.prForBranch('o/r', 'reused', 'me', at(2000)))?.number, 8);
});

test('answers drafted in the PR session: the prompt pipes JSON into job import; my own drafts stay', async () => {
  const jobs = await import('../scripts/lib/jobs.mjs');
  const one = db.itemByPr('o/r', 1);
  const fb = db.feedbackOf(one.id).filter((f) => !f.gone).slice(0, 2);
  desk.setReply(fb[0].id, { reply: 'Mine.' });
  const jid = jobs.enqueue(one.id, 'answers', { ids: fb.map((f) => f.id), where: 'session' });
  const p = jobs.sessionPrompt(jobs.job(jid));
  assert.match(p, new RegExp(`job import ${jid} --file - <<'JSON'`));
  assert.match(p, /do not change files, commit, push or post/);
  const r = spawnSync(process.execPath, [path.join(HERE, '../scripts/pdk.mjs'), 'job', 'import', String(jid), '--file', '-'], {
    input: JSON.stringify({ answers: fb.map((f) => ({ feedbackId: f.id, verdict: 'EXPLAIN', reply: `From the session ${f.id}` })) }), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(db.feedback(fb[0].id).reply, 'Mine.');
  assert.match(db.feedback(fb[0].id).assessment.suggested, /From the session/);
  assert.equal(db.feedback(fb[1].id).reply_by, 'session');
  jobs.dispatch(new Map()); assert.equal(jobs.job(jid).status, 'queued', 'session jobs never take a headless worker');
});

test('attaching a Claude worktree resumes its earlier conversation (own, or the one whose subagent made it)', () => {
  const cfg = path.join(TMP, 'claude-config'); process.env.CLAUDE_CONFIG_DIR = cfg;
  const enc = (p) => p.replace(/[^A-Za-z0-9]/g, '-');
  // A subagent's worktree: its history is with the parent conversation, which ran elsewhere.
  const agentWt = path.join(CO, '.claude', 'worktrees', 'agent-abc123');
  sh(CO, 'worktree', 'add', '-q', '-b', 'worktree-agent-abc123', agentWt, 'master');
  const parentCwd = path.join(TMP, 'parent-cwd'); fs.mkdirSync(parentCwd);
  const pd = path.join(cfg, 'projects', enc(parentCwd)); const sid = '11111111-2222-3333-4444-555555555555';
  fs.mkdirSync(path.join(pd, sid, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(pd, `${sid}.jsonl`), `{"type":"mode"}\n{"type":"user","cwd":${JSON.stringify(parentCwd)}}\n`);
  fs.writeFileSync(path.join(pd, sid, 'subagents', 'agent-abc123.meta.json'), JSON.stringify({ worktreePath: agentWt, description: 'Fix it' }));
  const c = git.previousConversation(agentWt);
  assert.equal(c.id, sid); assert.equal(c.cwd, parentCwd); assert.match(c.why, /subagent/);
  const r = db.run(`INSERT INTO items (repo, title, state, branch, worktree, created_at, updated_at) VALUES ('o/r','x','LOCAL','worktree-agent-abc123',?,?,?)`, agentWt, db.now(), db.now());
  const id = Number(r.lastInsertRowid);
  desk.adoptConversation(id);
  const it = db.item(id);
  assert.equal(it.claude_session, sid); assert.equal(it.claude_mode, 'adopted'); assert.equal(it.claude_cwd, parentCwd);
  assert.match(work.preset(id, 'adopted'), new RegExp(`worktree is ${agentWt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  // A worktree with its own conversation resumes that one, in place.
  const own = path.join(cfg, 'projects', enc(CLAUDE_WT)); fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'aaaaaaaa-0000-0000-0000-000000000000.jsonl'), '{}\n');
  assert.deepEqual([git.previousConversation(CLAUDE_WT).id, git.previousConversation(CLAUDE_WT).cwd], ['aaaaaaaa-0000-0000-0000-000000000000', CLAUDE_WT]);
  delete process.env.CLAUDE_CONFIG_DIR;
});

test('changes: the local diff (unpushed, uncommitted, untracked), comments on its lines, and the session marking them done', () => {
  const changes = CHANGES;
  const one = db.itemByPr('o/r', 1); const repo = db.repo('o/r');
  const before = fs.readFileSync(path.join(CLAUDE_WT, 'a.txt'), 'utf8');
  fs.appendFileSync(path.join(CLAUDE_WT, 'a.txt'), 'uncommitted line\n');
  fs.writeFileSync(path.join(CLAUDE_WT, 'fresh.txt'), 'brand new\n');
  try {
    const local = changes.localDiff(repo, one, 'local');
    assert.equal(local.base, HEAD1, 'against the PR head');
    assert.deepEqual(local.files.map((f) => [f.path, f.untracked]), [['a.txt', false], ['fresh.txt', true]]);
    const added = local.files[0].hunks.flatMap((hk) => hk.lines).filter((l) => l.kind === '+').map((l) => l.text);
    assert.ok(added.includes('three'), 'the unpushed commit is in it'); assert.ok(added.includes('uncommitted line'));
    const unc = changes.localDiff(repo, one, 'uncommitted');
    const uncAdded = unc.files.find((f) => f.path === 'a.txt').hunks.flatMap((hk) => hk.lines).filter((l) => l.kind === '+').map((l) => l.text);
    assert.deepEqual(uncAdded, ['uncommitted line'], 'only what is not committed');
    const line = local.files[0].hunks.flatMap((hk) => hk.lines).find((l) => l.text === 'uncommitted line');

    const c = changes.save({ id: one.id, path: 'a.txt', side: 'RIGHT', line: line.newNo, code: '+ uncommitted line', body: 'Say why.', scope: 'local' });
    const p = work.preset(one.id, 'revisit', { ids: [c.id] });
    assert.match(p, new RegExp(`### Comment ${c.id}: a\\.txt:${line.newNo}`));
    assert.match(p, /\+ uncommitted line/); assert.match(p, /leave your revisions uncommitted/); assert.match(p, /comment-done <id>/);
    changes.markSent([c.id]);
    assert.equal(changes.comment(c.id).state, 'sent');
    assert.match(work.brief(one.id), /comments on the local changes not addressed yet: 1 \(1 sent to you\)/);
    const r = spawnSync(process.execPath, [path.join(HERE, '../scripts/pdk.mjs'), 'comment-done', String(c.id), '--note', 'Explained in the commit.'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([changes.comment(c.id).state, changes.comment(c.id).note], ['done', 'Explained in the commit.']);
    assert.throws(() => work.preset(one.id, 'revisit', { ids: [] }), /no comments to send/, 'done comments are not sent again');
    // Editing an addressed comment makes it a draft again.
    assert.equal(changes.save({ cid: c.id, body: 'Say why, in the code.' }).state, 'draft');
    assert.equal(changes.clearDone(one.id), 0);
    changes.remove(c.id);
  } finally {
    fs.writeFileSync(path.join(CLAUDE_WT, 'a.txt'), before); fs.rmSync(path.join(CLAUDE_WT, 'fresh.txt'));
  }
});

test('instructions for one piece of feedback reach the address prompt, pdk feedback and the drafting job', async () => {
  const jobs = await import('../scripts/lib/jobs.mjs');
  const one = db.itemByPr('o/r', 1);
  const [f, g] = db.feedbackOf(one.id).filter((x) => !x.gone);
  desk.setReply(f.id, { instructions: 'Keep the ack for corrupt payloads.' });
  assert.equal(db.feedback(f.id).instructions, 'Keep the ack for corrupt payloads.');
  assert.match(work.preset(one.id, 'address', { ids: [f.id, g.id], text: 'Check the base first.' }), /My instructions for this one: Keep the ack for corrupt payloads\.[\s\S]*My instructions:\nCheck the base first\.$/);
  assert.match(work.feedbackText(one.id, { ids: [f.id] }), /My instructions for this one: Keep the ack/);
  const jid = jobs.enqueue(one.id, 'answers', { ids: [f.id, g.id], where: 'session' });
  const ctx = jobs.context(jid);
  assert.equal(ctx.feedback.find((x) => x.id === f.id).myInstructions, 'Keep the ack for corrupt payloads.');
  assert.equal(ctx.feedback.find((x) => x.id === g.id).myInstructions, null);
  assert.match(jobs.sessionPrompt(jobs.job(jid)), /"myInstructions"/);
  jobs.cancel(jid);
  desk.setReply(f.id, { instructions: '  ' });
  assert.equal(db.feedback(f.id).instructions, null, 'blank clears');
});

test('a review thread shows its lines at the PR head and where they are in the worktree now', () => {
  const one = db.itemByPr('o/r', 1); const repo = db.repo('o/r');
  const t1 = db.feedbackOf(one.id).find((f) => f.gh_id === 'T1');
  const s = CHANGES.threadSnippets(repo, one)[t1.id];
  assert.equal(s.from, `the PR head ${HEAD1.slice(0, 10)}`);
  assert.deepEqual(s.lines.map((l) => [l.no, l.text]).slice(0, 2), [[1, 'one'], [2, 'two']]);
  assert.deepEqual([s.start, s.end, s.local], [2, 2, { at: 2 }]);
  const file = path.join(CLAUDE_WT, 'a.txt'); const before = fs.readFileSync(file, 'utf8');
  try {
    fs.writeFileSync(file, `zero\n${before}`);
    assert.deepEqual(CHANGES.threadSnippets(repo, one)[t1.id].local, { at: 3 }, 'moved down by a line added above');
    fs.writeFileSync(file, before.replace('two', 'TWO'));
    assert.deepEqual(CHANGES.threadSnippets(repo, one)[t1.id].local, { changed: true });
  } finally { fs.writeFileSync(file, before); }
});

test('"update drafts to the changes": the prompt lists the selected drafts with when they were written', () => {
  const one = db.itemByPr('o/r', 1);
  const [f, g] = db.feedbackOf(one.id).filter((x) => !x.gone);
  desk.setReply(f.id, { reply: 'I will rename it.' });
  const at = db.feedback(f.id).reply_at;
  assert.ok(at, 'the draft time is kept');
  desk.setReply(f.id, { resolve: true });
  assert.equal(db.feedback(f.id).reply_at, at, 'only a text change moves it');
  desk.setReply(g.id, { reply: '' });
  const p = work.preset(one.id, 'refresh-replies', { ids: [f.id, g.id], text: 'Mention the test.' });
  assert.match(p, new RegExp(`- ${f.id}: .* drafted ${at.slice(0, 16).replace('T', ' ')} UTC by me: "I will rename it\\."`));
  assert.doesNotMatch(p, new RegExp(`- ${g.id}:`), 'a piece without a draft is left out');
  assert.match(p, /git log --since="/); assert.match(p, /Don't change code, commit, push or post\.\n\nMy instructions:\nMention the test\.$/);
  assert.throws(() => work.preset(one.id, 'refresh-replies', { ids: [g.id] }), /no reply draft|none of the selected/);
  desk.setReply(f.id, { reply: '' });
  assert.equal(db.feedback(f.id).reply_at, null);
});

test('a piece\'s instructions are archived once Claude drafts on them; a revisit sees the earlier draft', () => {
  const jobsP = import('../scripts/lib/jobs.mjs');
  return jobsP.then((jobs) => {
    const one = db.itemByPr('o/r', 1);
    const [f, g] = db.feedbackOf(one.id).filter((x) => !x.gone);
    desk.setReply(f.id, { reply: 'First take.', by: 'session' });
    desk.setReply(f.id, { instructions: 'Say it shorter.' });
    // The prompt carries them; then Claude drafts (as `pdk reply` from the session does).
    desk.markInstructionsSent([f.id, g.id]);
    assert.equal(db.feedback(f.id).instructions_sent, 'Say it shorter.');
    assert.equal(db.feedback(g.id).instructions_sent, null, 'nothing to send for a piece without instructions');
    const jid = jobs.enqueue(one.id, 'answers', { ids: [f.id], where: 'session' });
    const ctx = jobs.context(jid);
    assert.equal(ctx.feedback[0].currentDraft, 'First take.', 'the revisit sees the earlier draft');
    assert.equal(ctx.feedback[0].myInstructions, 'Say it shorter.');
    assert.match(jobs.sessionPrompt(jobs.job(jid)), /"currentDraft".*revisit it/);
    desk.setReply(f.id, { instructions: 'Say it shorter.\nAnd cite the test.' });  // typed after the prompt went out
    jobs.importAnswers(jid, { answers: [{ feedbackId: f.id, verdict: 'EXPLAIN', reply: 'Shorter.' }] });
    let now = db.feedback(f.id);
    assert.equal(now.reply, 'Shorter.');
    assert.deepEqual(now.instructions_log.map((e) => [e.text, e.by]), [['Say it shorter.', 'session']]);
    assert.equal(now.instructions, 'Say it shorter.\nAnd cite the test.', 'text typed after sending stays');
    assert.equal(now.instructions_sent, null);
    jobs.cancel(jid);
    // Sent and drafted again with nothing new typed: the box is left empty, and nothing old goes out again.
    desk.markInstructionsSent([f.id]);
    const r = spawnSync(process.execPath, [path.join(HERE, '../scripts/pdk.mjs'), 'reply', String(f.id), '--body', 'Shorter, with the test.'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    now = db.feedback(f.id);
    assert.equal(now.instructions, null);
    assert.equal(now.instructions_log.length, 2);
    assert.doesNotMatch(work.feedbackText(one.id, { ids: [f.id] }), /My instructions for this one/);
    desk.setReply(f.id, { reply: '' });
  });
});

test('after a push the Branch tab no longer offers Push, though GitHub still reports the old head', async () => {
  const { ACTIONS } = await import('../scripts/lib/server.mjs');
  const one = db.itemByPr('o/r', 1);
  const wt = one.worktree; const before = sh(wt, 'rev-parse', 'HEAD'); const known = one.head_sha;
  fs.writeFileSync(path.join(wt, 'pushed.txt'), 'x\n'); sh(wt, 'add', 'pushed.txt'); sh(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'more');
  const head = sh(wt, 'rev-parse', 'HEAD');
  db.update('items', one.id, { head_sha: before });
  assert.equal(git.status(db.repo('o/r'), db.item(one.id)).ahead, 1);
  await ACTIONS.push({ id: one.id });  // its sync reads the fake GitHub, which never learns the new head
  assert.equal(db.item(one.id).head_sha, head);
  assert.equal(git.status(db.repo('o/r'), db.item(one.id)).ahead, 0, 'nothing left to push');
  sh(wt, 'reset', '-q', '--hard', before); sh(FORK, 'update-ref', 'refs/heads/feat-one', before); db.update('items', one.id, { head_sha: known });
});

test('posting can push the unpushed commits first, and request a re-review from the people answered', async () => {
  const one = db.itemByPr('o/r', 1);
  const wt = one.worktree;
  fs.writeFileSync(path.join(wt, 'b.txt'), 'b\n'); sh(wt, 'add', 'b.txt'); sh(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'fix for the review');
  const head = sh(wt, 'rev-parse', 'HEAD');
  const f = db.feedbackOf(one.id).find((x) => !x.gone && x.kind === 'thread' && !x.resolved && x.author !== 'me');
  desk.setReply(f.id, { reply: `Done in ${head.slice(0, 7)}.` });
  assert.ok(desk.postProblems(one.id, []).find((p) => p.label === 'unpushed')?.pushable);
  const r = await desk.post(one.id, [f.id], { push: true, rereview: [f.author, 'someone-not-answered', 'me', 'ci[bot]'] });
  assert.equal(r.pushed.sha, head);
  assert.equal(sh(FORK, 'rev-parse', `refs/heads/${r.pushed.branch}`), head, 'pushed before posting');
  assert.ok(r.results[0].url);
  assert.deepEqual(r.rereviewed, { requested: [f.author] }, 'only the people whose reply posted; not me, not bots');
  assert.deepEqual(gh().writes.at(-1), { rereview: 1, reviewers: [f.author] });
  // A refused re-review request is reported; the replies stay posted.
  desk.setReply(f.id, { reply: 'One more.' });
  const s = gh(); for (const x of s.prs[1].reviewThreads.nodes) for (const cm of x.comments.nodes) if (cm.author.login === f.author) cm.author.login = 'nobody';
  fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(s)); await desk.syncItem(one.id);
  const f2 = db.feedback(f.id);
  assert.equal(f2.author, 'nobody'); assert.equal(f2.reply, 'One more.');
  const r2 = await desk.post(one.id, [f.id], { rereview: ['nobody'] });
  assert.ok(r2.results[0].url); assert.match(r2.rereviewed.error, /collaborators/);
});

test('uncommitted changes refuse posting; "commit and push first" commits them, pushes, then posts', async () => {
  const one = db.itemByPr('o/r', 1);
  const wt = one.worktree;
  fs.appendFileSync(path.join(wt, 'b.txt'), 'changed\n'); fs.writeFileSync(path.join(wt, 'new-file.txt'), 'new\n');
  const f = db.feedbackOf(one.id).find((x) => !x.gone && x.author !== 'me');
  desk.setReply(f.id, { reply: 'Fixed as suggested.' });
  const writes = gh().writes.length;
  const p = desk.postProblems(one.id, []).find((x) => x.label === 'uncommitted');
  assert.ok(p.blocking && p.committable); assert.deepEqual(p.files.map((l) => l.trim().split(/\s+/).pop()).sort(), ['b.txt', 'new-file.txt']);
  await assert.rejects(desk.post(one.id, [f.id], { ack: ['uncommitted', 'unpushed'] }), (e) => e.code === 'ACK' && e.lint.some((x) => x.label === 'uncommitted'),
    'no acknowledgement posts past uncommitted changes');
  assert.equal(gh().writes.length, writes, 'nothing posted');
  const r = await desk.post(one.id, [f.id], { commit: 'Address review comments' });
  assert.equal(sh(wt, 'status', '--porcelain'), '', 'everything committed, untracked files too');
  assert.equal(sh(wt, 'log', '-1', '--format=%s'), 'Address review comments');
  assert.equal(r.committed.sha, sh(wt, 'rev-parse', 'HEAD'));
  assert.equal(r.pushed.sha, r.committed.sha);
  assert.equal(sh(FORK, 'rev-parse', `refs/heads/${r.pushed.branch}`), r.committed.sha);
  assert.ok(r.results[0].url);
});

test('taking CI to green: a failure goes to the session, the reported fix is pushed, flaky jobs rerun, a decision waits for me', async () => {
  const ci = await import('../scripts/lib/ci.mjs');
  const one = db.itemByPr('o/r', 1); const wt = one.worktree;
  const setChecks = (head, nodes, state) => {
    const s = gh(); s.prs[1].headRefOid = head; s.prs[1].updatedAt = new Date().toISOString();
    s.prs[1].commits.nodes[0].commit = { oid: head, committedDate: at(0), statusCheckRollup: { state, contexts: { nodes } } };
    fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(s));
  };
  const run = (name, conclusion, runId, job) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, detailsUrl: `https://github.com/o/r/actions/runs/${runId}/job/${job}` });
  let head = sh(wt, 'rev-parse', 'HEAD');
  db.meta(`pushed-${one.id}`, null);
  setChecks(head, [run('unit', 'FAILURE', 77, 1), run('lint', 'SUCCESS', 77, 2)], 'FAILURE');
  await desk.syncItem(one.id);
  const sent = []; const send = async (a) => { sent.push(a.text); return {}; };

  // Start: the failure goes to the session once, as round 1.
  ci.startWatch(one.id, { autoPush: true, rerunFlaky: true, maxRounds: 3 });
  let s = await ci.tick(one.id, { send, force: true });
  assert.equal(s.status, 'fixing'); assert.equal(s.rounds, 1); assert.equal(sent.length, 1);
  assert.match(sent[0], /round 1 of taking this PR's CI to green/); assert.match(sent[0], /unit https:\/\/github.com\/o\/r\/actions\/runs\/77/);
  assert.match(sent[0], /ci-report i\d+ --outcome fixed/); assert.match(sent[0], /Don't push/);
  s = await ci.tick(one.id, { send, force: true });
  assert.equal(sent.length, 1, 'no second prompt while Claude works on it');

  // Claude commits a fix and reports it: the desk pushes it, and waits for the pushed head's checks.
  fs.writeFileSync(path.join(wt, 'ci-fix.txt'), 'fix\n'); sh(wt, 'add', 'ci-fix.txt'); sh(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'Fix the unit test');
  const fix = sh(wt, 'rev-parse', 'HEAD');
  const r = spawnSync(process.execPath, [path.join(HERE, '../scripts/pdk.mjs'), 'ci-report', `i${one.id}`, '--outcome', 'fixed', '--summary', 'The test expected the old message.'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /pushes the fix/);
  s = await ci.tick(one.id, { send });
  assert.equal(s.status, 'ci');
  assert.equal(sh(FORK, 'rev-parse', 'refs/heads/feat-one'), fix, 'the fix was pushed to the PR branch');
  s = await ci.tick(one.id, { send, force: true });
  assert.equal(sent.length, 1, 'the old head\'s failure (GitHub not caught up) is not a new round');

  // The new head fails in another job; Claude finds it flaky: the desk reruns it (once the run can be rerun).
  setChecks(fix, [run('unit', 'SUCCESS', 78, 3), run('integration', 'FAILURE', 78, 4)], 'FAILURE');
  s = await ci.tick(one.id, { send, force: true });
  assert.equal(s.rounds, 2); assert.equal(sent.length, 2); assert.match(sent[1], /integration/);
  ci.report(one.id, { outcome: 'flaky', summary: 'Timeout in an unrelated test.' });
  let g = gh(); g.runBusy = true; fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(g));
  s = await ci.tick(one.id, { send });
  assert.equal(s.status, 'rerun', 'a run in progress is retried later');
  g = gh(); g.runBusy = false; fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(g));
  s = await ci.tick(one.id, { send });
  assert.equal(s.status, 'ci'); assert.deepEqual(gh().writes.at(-1), { rerun: '78', failed: true });
  s = await ci.tick(one.id, { send, force: true });
  assert.equal(sent.length, 2, 'the same failed jobs are not sent again');

  // The rerun fails again: Claude asks; the watch waits for my answer, which goes to the session.
  setChecks(fix, [run('unit', 'SUCCESS', 78, 3), run('integration', 'FAILURE', 78, 5)], 'FAILURE');
  s = await ci.tick(one.id, { send, force: true });
  assert.equal(s.rounds, 3);
  ci.report(one.id, { outcome: 'decide', summary: 'The test is wrong about ordering.', options: 'Fix the test|Change the code' });
  s = await ci.tick(one.id, { send, force: true });
  assert.equal(s.status, 'decision'); assert.deepEqual(s.question.options.map((o) => o.label), ['Fix the test', 'Change the code']);
  s = await ci.answer(one.id, { action: 'send', text: 'Fix the test' }, { send });
  assert.equal(s.status, 'fixing'); assert.match(sent.at(-1), /My decision on the CI question: Fix the test/);

  // Still failing after the last round: the desk asks before going on.
  ci.report(one.id, { outcome: 'none' });
  setChecks(fix, [run('unit', 'SUCCESS', 78, 3), run('integration', 'FAILURE', 79, 6)], 'FAILURE');
  s = await ci.tick(one.id, { send, force: true });
  assert.equal(s.status, 'decision'); assert.match(s.question.text, /still fails after 3 round/);
  s = await ci.answer(one.id, { action: 'more' }, { send });
  s = await ci.tick(one.id, { send, force: true });
  assert.equal(s.rounds, 4); assert.equal(s.status, 'fixing');

  // Green: the watch ends.
  ci.report(one.id, { outcome: 'none' });
  setChecks(fix, [run('unit', 'SUCCESS', 80, 7), run('integration', 'SUCCESS', 80, 8)], 'SUCCESS');
  s = await ci.tick(one.id, { send, force: true });
  assert.equal(s.status, 'green'); assert.equal(s.watch, false);
  assert.equal(work.preset(one.id, 'ci').includes('ci-report'), true, 'the one-off preset asks for the same report');
  db.meta(`ci-${one.id}`, null);
});

test('commits brought in by merging the base are counted apart from the ones to push', async () => {
  const one = db.itemByPr('o/r', 1); const wt = one.worktree; const before = sh(wt, 'rev-parse', 'HEAD');
  db.update('items', one.id, { head_sha: before });
  // Two commits land on the base; the branch merges it and adds a fix.
  sh(CO, 'checkout', '-q', 'master'); for (const n of ['m1', 'm2']) { fs.writeFileSync(path.join(CO, `${n}.txt`), n); sh(CO, 'add', '.'); sh(CO, 'commit', '-qm', n); }
  sh(CO, 'push', '-q', 'origin', 'master'); sh(wt, 'fetch', '-q', 'origin');
  sh(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-edit', 'origin/master');
  fs.writeFileSync(path.join(wt, 'own.txt'), 'x'); sh(wt, 'add', 'own.txt'); sh(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'own fix');
  const st = git.status(db.repo('o/r'), db.item(one.id));
  assert.equal(st.ahead, 4); assert.equal(st.aheadFromBase, 2, 'm1 and m2 are on the base');
  assert.match(desk.postProblems(one.id, []).find((p) => p.label === 'unpushed').text, /^2 commit\(s\) \(and 2 from the base, merged in\)/);
  sh(wt, 'reset', '-q', '--hard', before);
});

test('a thread can be resolved, and unresolved, without posting a reply', async () => {
  const one = db.itemByPr('o/r', 1);
  const f = db.feedbackOf(one.id).find((x) => !x.gone && x.kind === 'thread' && !x.resolved && x.author !== 'me');
  const writes = gh().writes.length;
  let r = await desk.resolveThread(f.id, true);
  assert.equal(r.resolved, 1); assert.equal(r.needs, 'none');
  assert.deepEqual(gh().writes.slice(writes), [{ resolve: f.gh_id }], 'nothing posted, only resolved');
  assert.equal(gh().prs[1].reviewThreads.nodes.find((t) => t.id === f.gh_id).isResolved, true);
  r = await desk.resolveThread(f.id, false);
  assert.equal(r.resolved, 0);
  assert.deepEqual(gh().writes.at(-1), { unresolve: f.gh_id });
  await assert.rejects(desk.resolveThread(db.feedbackOf(one.id).find((x) => x.kind !== 'thread').id), /only a review thread/);
});

test('two repositories share a checkout: a branch belongs to the one its remote is; each has its own instructions and context', async () => {
  const PRIV = path.join(TMP, 'priv.git'); spawnSync('git', ['init', '--bare', '-q', PRIV]);
  fs.appendFileSync(process.env.GIT_CONFIG_GLOBAL, `[url "${PRIV}"]\n\tinsteadOf = https://github.com/o/r-private.git\n`);
  sh(CO, 'remote', 'add', 'priv', 'https://github.com/o/r-private.git');
  const priv = await addRepo('o/r-private', { checkout: CO });
  assert.deepEqual([priv.upstream_remote, priv.push_remote], ['priv', 'priv'], 'no fork of the private repository: its own remote');
  const wt = path.join(TMP, 'shared-fix'); sh(CO, 'worktree', 'add', '-q', '-b', 'align-checks', wt, 'master');
  const pub = path.join(TMP, 'shared-pub'); sh(CO, 'worktree', 'add', '-q', '-b', 'pub-work', pub, 'master');
  try {
    // Nothing says where align-checks goes yet: the first repository. Once it is pushed to priv, it is the private one's.
    assert.equal(work.repoOfDir(wt).slug, 'o/r');
    sh(wt, 'push', '-q', 'priv', 'align-checks');
    assert.equal(work.repoOfDir(wt).slug, 'o/r-private');
    sh(CO, 'config', 'branch.pub-work.pushRemote', 'forked');
    assert.equal(work.repoOfDir(pub).slug, 'o/r');
    const found = work.discover().filter((d) => d.path === wt);
    assert.deepEqual(found.map((d) => d.repo), ['o/r-private'], 'listed once, under its own repository');

    const run = (...a) => spawnSync(process.execPath, [path.join(HERE, '..', 'scripts', 'pdk.mjs'), ...a], { encoding: 'utf8', env: { ...process.env, PDK_ITEM: '' } });
    let r = run('repo', 'set', 'o/r-private', '--instructions', 'Keep PR text neutral.', '--context-command', 'echo "work on $PDK_BRANCH in $PDK_REPO"');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(spawnSync(process.execPath, [path.join(HERE, '..', 'scripts', 'pdk.mjs'), 'repo', 'set', 'o/r-private', '--instructions', 'x'],
      { encoding: 'utf8', env: { ...process.env, PDK_ITEM: '1' } }).status, 1, 'a session cannot change them');
    const { id } = await work.register({ path: wt });
    assert.equal(db.item(id).repo, 'o/r-private');
    const brief = work.brief(id);
    assert.match(brief, /## My instructions for o\/r-private[\s\S]*Keep PR text neutral\./);
    assert.match(brief, /## Context for this work\n\nwork on align-checks in o\/r-private/);
    const prompt = work.preset(id, 'commit');
    assert.match(prompt, /Keep PR text neutral\./);
    assert.match(prompt, new RegExp(`More context for this work: \`node .*pdk\\.mjs context i${id}\``));
    assert.doesNotMatch(prompt, /work on align-checks/, 'the command output is read on demand, not typed in every prompt');
    assert.match(run('context', `i${id}`).stdout, /work on align-checks in o\/r-private/);
    // Another repository's work gets none of it; a failing command is reported, not hidden.
    const other = await work.register({ path: pub });
    assert.doesNotMatch(work.brief(other.id), /Keep PR text neutral|Context for this work/);
    db.run('UPDATE repos SET config = ? WHERE slug = ?', db.S({ contextCommand: 'echo nope >&2; exit 3' }), 'o/r-private');
    assert.match(work.brief(id), /context command failed: exit 3: nope/);
    r = run('repo', 'set', 'o/r-private', '--context-command', '');
    assert.deepEqual(JSON.parse(r.stdout).config, {});
    for (const x of [id, other.id]) work.forget(x);
  } finally {
    db.run('DELETE FROM repos WHERE slug = ?', 'o/r-private');
    for (const w of [wt, pub]) sh(CO, 'worktree', 'remove', '--force', w);
    sh(CO, 'remote', 'remove', 'priv');
  }
});

test('a conversation open in another tool\'s tmux window: the desk uses that window, and leaves it open when done', { skip: spawnSync('tmux', ['-V']).status !== 0 && 'no tmux' }, async () => {
  const sock = `pdk-test-${process.pid}`;
  const wrap = path.join(BIN, 'tmux-test'); fs.writeFileSync(wrap, `#!/bin/sh\nexec tmux -L ${sock} "$@"\n`, { mode: 0o755 });
  process.env.PDK_TMUX = wrap;
  // A stand-in for the other tool's Claude, with the conversation open.
  fs.writeFileSync(path.join(BIN, 'claude'), '#!/bin/sh\nsleep 600\n', { mode: 0o755 });
  const sid = '99999999-8888-7777-6666-555555555555';
  const cfg = path.join(TMP, 'claude-config-shared'); process.env.CLAUDE_CONFIG_DIR = cfg;
  fs.mkdirSync(path.join(cfg, 'projects', 'x'), { recursive: true }); fs.writeFileSync(path.join(cfg, 'projects', 'x', `${sid}.jsonl`), '{}\n');
  try {
    tmux.tmux(['new-session', '-d', '-s', 'other', '-x', '120', '-y', '30', `sh -c 'claude --resume ${sid}; true'`]);
    const win = tmux.tmux(['list-windows', '-t', 'other', '-F', '#{window_id}']).out;
    // The stand-in's sleep runs below the pane's shell: found through its parents once it has started.
    const inPane = () => spawnSync('pgrep', ['-f', `^sleep 6[0]0$`], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).some((p) => tmux.paneOfPid(p)?.window === win);
    for (let i = 0; i < 50 && !inPane(); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(inPane(), 'a process deep in the pane is found through its parents');
    const r = db.run(`INSERT INTO items (repo, title, state, branch, worktree, claude_session, created_at, updated_at) VALUES ('o/r','x','LOCAL','shared-x',?,?,?,?)`, CO, sid, db.now(), db.now());
    const id = Number(r.lastInsertRowid);
    const opened = await tmux.open(id, {});
    assert.deepEqual([opened.window, opened.shared, opened.started], [win, true, false]);
    assert.equal(tmux.info(db.item(id)).shared, true);
    assert.ok(tmux.claudePane(win), 'its pane is tagged as Claude\'s');
    tmux.close(id);
    assert.ok(tmux.tmux(['list-windows', '-a', '-F', '#{window_id}']).out.split('\n').includes(win), 'the other tool\'s window stays open');
    assert.equal(tmux.windowAlive(win, id), false, 'and is no longer the item\'s');
    db.run('DELETE FROM items WHERE id = ?', id);

    // "Continue the directory's latest conversation" when that one is open: its window is used, not a second Claude.
    // It was started with --continue, so only Claude's record of the process names the conversation.
    const wt = path.join(TMP, 'continue-wt'); fs.mkdirSync(wt);
    const latest = '99999999-8888-7777-6666-000000000001';
    const proj = git.claudeProjectDir(wt); fs.mkdirSync(proj, { recursive: true }); fs.writeFileSync(path.join(proj, `${latest}.jsonl`), '{}\n');
    const win2 = tmux.tmux(['new-window', '-d', '-P', '-F', '#{window_id}', '-t', 'other:', `sh -c 'claude --continue; true'`]).out;
    const pane2 = tmux.tmux(['list-panes', '-t', win2, '-F', '#{pane_id}']).out;
    const claudePid = () => spawnSync('ps', ['-eo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).stdout.split('\n')
      .filter((l) => /claude --continue$/.test(l.trim())).map((l) => l.trim().split(/\s+/)[0]).find((p) => tmux.paneOfPid(p)?.window === win2);
    for (let i = 0; i < 50 && !claudePid(); i++) await new Promise((r) => setTimeout(r, 100));
    const cpid = claudePid(); assert.ok(cpid, 'the stand-in runs');
    const rec = path.join(cfg, 'sessions', `${cpid}.json`); fs.mkdirSync(path.dirname(rec), { recursive: true });
    const record = (s) => fs.writeFileSync(rec, JSON.stringify({ pid: Number(cpid), sessionId: s, cwd: wt, tmux: `0:${win2}.${pane2}` }));
    record(latest);
    const r2 = db.run(`INSERT INTO items (repo, title, state, branch, worktree, claude_session, created_at, updated_at) VALUES ('o/r','y','LOCAL','shared-y',?,?,?,?)`, wt, latest, db.now(), db.now());
    const id2 = Number(r2.lastInsertRowid);
    assert.equal(tmux.info(db.item(id2)).elsewhere, true, 'the item page offers Show, not Resume');
    const count = () => tmux.tmux(['list-windows', '-a', '-F', '#{window_id}']).out.split('\n').length;
    const before = count();
    const cont = await tmux.open(id2, { mode: 'continue' });
    assert.deepEqual([cont.window, cont.started, count()], [win2, false, before]);
    assert.equal(tmux.info(db.item(id2)).elsewhere, false, 'it is the item\'s own window now');
    // After /clear the record names another conversation: the old id is free again, whatever the command line says.
    record('99999999-8888-7777-6666-000000000002');
    assert.equal(tmux.openElsewhere(latest), null);
    db.run('DELETE FROM items WHERE id = ?', id2);
  } finally {
    spawnSync('tmux', ['-L', sock, 'kill-server']);
    delete process.env.PDK_TMUX; delete process.env.CLAUDE_CONFIG_DIR;
    fs.rmSync(path.join(BIN, 'claude'));
  }
});

test('terminals: the screen tells an idle Claude from one that is working, has text typed or a question open', async () => {
  const { screenState } = await import('../scripts/lib/terminals.mjs');
  const line = '─'.repeat(40);
  const status = '  ⏵⏵ auto mode on (shift+tab to cycle)        \x1b[38;5;114m✔ Update installed · /restart to apply\x1b[39m';
  const screen = (above, input, st = status) => `⏺ Done.\n\n${above}\n\n${line} #27911 some-branch ─\n${input}\n${line}\n${st}\n\n\n`;
  assert.deepEqual(screenState(screen('✻ Cooked for 3m 3s · done 10:12 AM', '❯\u00a0')), { state: 'idle', restart: true });
  assert.deepEqual(screenState(screen('✻ Cooked for 3m', '❯ ', '  ⏵⏵ auto mode on')), { state: 'idle', restart: false });
  // A hint drawn grey in the empty input box is not typed text.
  assert.equal(screenState(screen('', '❯ \x1b[38;5;246mTry "fix the tests"\x1b[39m')).state, 'idle');
  assert.equal(screenState(screen('', '❯ \x1b[2mTry "fix the tests"\x1b[22m')).state, 'idle');
  assert.equal(screenState(screen('✻ Cooked for 3m', '❯ half a sentence')).state, 'typing');
  assert.equal(screenState(screen('✻ Cooked for 3m', '❯ first line\n  second')).state, 'typing');
  assert.equal(screenState(screen('✽ Booping… (28s · ↓ 2.4k tokens · thought for 11s)', '❯ ')).state, 'busy');
  assert.equal(screenState(screen('· Compacting conversation…', '❯ ')).state, 'busy');
  assert.equal(screenState('Do you want to proceed?\n❯ 1. Yes\n  2. No\n\nEsc to cancel · Enter to confirm\n').state, 'question');
  assert.equal(screenState('$ ls\na b c\n$ ').state, 'unknown');
});

test('terminals: /restart goes only to idle sessions that ask for it, /model default to every idle one', { skip: spawnSync('tmux', ['-V']).status !== 0 && 'no tmux' }, async () => {
  const terminals = await import('../scripts/lib/terminals.mjs');
  const sock = `pdk-term-${process.pid}`;
  const wrap = path.join(BIN, 'tmux-term'); fs.writeFileSync(wrap, `#!/bin/sh\nexec tmux -L ${sock} "$@"\n`, { mode: 0o755 });
  process.env.PDK_TMUX = wrap;
  // A stand-in Claude (a node program, as Claude Code shows in tmux): draws a screen, then logs what is typed into it.
  const fake = path.join(TMP, 'fake-claude.mjs');
  fs.writeFileSync(fake, `import fs from 'node:fs';
const [above, input, st, log] = process.argv.slice(2);
const line = '─'.repeat(40);
process.stdout.write(['⏺ Done.', '', above, '', line, input, line, st, ''].join('\\n'));
process.stdin.on('data', (d) => fs.appendFileSync(log, d));
`);
  const upd = '  ⏵⏵ auto mode on      ✔ Update installed · /restart to apply';
  const panes = {
    restart: ['✻ Cooked for 1s', '❯ ', upd], idle: ['✻ Cooked for 1s', '❯ ', '  ⏵⏵ auto mode on'],
    typing: ['✻ Cooked for 1s', '❯ my draft', upd], busy: ['✽ Booping… (3s)', '❯ ', upd],
  };
  const logs = {};
  try {
    for (const [k, [above, input, st]] of Object.entries(panes)) {
      logs[k] = path.join(TMP, `term-${k}.log`); fs.writeFileSync(logs[k], '');
      const cmd = [process.execPath, fake, above, input, st, logs[k]].map((a) => `'${a}'`).join(' ');
      tmux.tmux([...(k === 'restart' ? ['new-session', '-d', '-s', 'term', '-n', k, '-x', '120', '-y', '20'] : ['new-window', '-d', '-t', 'term:', '-n', k]), cmd]);
    }
    const ready = () => terminals.list().length === 4;
    for (let i = 0; i < 50 && !ready(); i++) await new Promise((r) => setTimeout(r, 100));
    const byName = Object.fromEntries(terminals.list().map((p) => [p.name, p]));
    assert.deepEqual(Object.fromEntries(Object.entries(byName).map(([k, p]) => [k, [p.state, p.restart]])),
      { restart: ['idle', true], idle: ['idle', false], typing: ['typing', true], busy: ['busy', true] });
    const r = await terminals.send('restart');
    assert.deepEqual(r.sent.map((p) => p.name), ['restart']);
    const m = await terminals.send('model-default');
    assert.deepEqual(m.sent.map((p) => p.name).sort(), ['idle', 'restart']);
    await new Promise((res) => setTimeout(res, 300));
    const got = (k) => fs.readFileSync(logs[k], 'utf8').replace(/\x1b\[20[01]~/g, '');
    assert.equal(got('restart'), '/restart\n/model default\n');
    assert.equal(got('idle'), '/model default\n');
    assert.equal(got('typing'), ''); assert.equal(got('busy'), '');
    // One pane only.
    const one = await terminals.send('model-default', { panes: [byName.idle.pane] });
    assert.deepEqual(one.sent.map((p) => p.name), ['idle']);
    // Show and Peek work on any pane; anything but a pane id is refused.
    assert.match(terminals.peek(byName.busy.pane).text, /Booping/);
    assert.equal(terminals.show(byName.busy.pane).window, byName.busy.window);
    assert.equal(tmux.tmux(['display-message', '-p', '-t', 'term:', '#{window_name}']).out, 'busy');
    assert.throws(() => terminals.show('term:0; kill-server'), /not a tmux pane id/);
    // Close: a session that is not idle only with force; its conversation (Claude's record of the process) is kept
    // in the closed list, and Resume opens it again with claude --resume in its directory.
    const cfg = path.join(TMP, 'claude-config-term'); process.env.CLAUDE_CONFIG_DIR = cfg;
    fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true });
    const sid = '12345678-aaaa-bbbb-cccc-1234567890ab';
    const pid = tmux.tmux(['display-message', '-p', '-t', byName.busy.pane, '#{pane_pid}']).out;
    fs.writeFileSync(path.join(cfg, 'sessions', `${pid}.json`), JSON.stringify({ pid: Number(pid), sessionId: sid, cwd: TMP, name: 'Busy work' }));
    assert.equal(terminals.conversationOf(byName.busy.pane).id, sid);
    assert.throws(() => terminals.close(byName.busy.pane), /not idle \(busy\)/);
    assert.equal(terminals.close(byName.busy.pane, { force: true }).closed, 'window');
    assert.ok(!terminals.list().some((p) => p.name === 'busy'), 'the window is gone');
    const [e] = terminals.closedList();
    assert.deepEqual([e.name, e.conversation, e.cwd, e.title, e.item], ['busy', sid, TMP, 'Busy work', null]);
    const argsLog = path.join(TMP, 'resume-args.log');
    process.env.PDK_CLAUDE = path.join(BIN, 'claude-resume');
    fs.writeFileSync(process.env.PDK_CLAUDE, `#!/bin/sh\necho "$PWD $@" > '${argsLog}'\nsleep 600\n`, { mode: 0o755 });
    const res = terminals.resume(e);
    assert.equal(res.resumed, sid);
    for (let i = 0; i < 50 && !fs.existsSync(argsLog); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(fs.readFileSync(argsLog, 'utf8').trim(), `${TMP} --resume ${sid}`);
    assert.equal(terminals.closedList().length, 0, 'a resumed session leaves the closed list');
  } finally {
    delete process.env.CLAUDE_CONFIG_DIR; delete process.env.PDK_CLAUDE;
    spawnSync('tmux', ['-L', sock, 'kill-server']);
    delete process.env.PDK_TMUX;
  }
});
