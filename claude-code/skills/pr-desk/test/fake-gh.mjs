#!/usr/bin/env node
// A stateful stand-in for `gh`: my PRs from $FAKE_GH_STATE ({prs: {n: PullRequest node}}), recording every write.
import fs from 'node:fs';

const file = process.env.FAKE_GH_STATE;
const st = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
let stdin = ''; try { stdin = fs.readFileSync(0, 'utf8'); } catch { /* none */ }
const save = () => { const t = `${file}.${process.pid}`; fs.writeFileSync(t, JSON.stringify(st, null, 1)); fs.renameSync(t, file); };
const ok = (o) => { process.stdout.write(typeof o === 'string' ? o : JSON.stringify(o)); save(); process.exit(0); };
const fail = (m) => { process.stderr.write(m); save(); process.exit(1); };
st.calls = st.calls || []; st.writes = st.writes || [];
st.calls.push(args.join(' ').slice(0, 200));
const vars = {};
for (let i = 0; i < args.length; i++) if (args[i] === '-f' || args[i] === '-F') { const [k, ...v] = args[i + 1].split('='); vars[k] = v.join('='); }
const q = vars.query || '';
const prs = Object.values(st.prs);

if (args[0] === 'auth') ok('ok');
if (args[0] === 'api' && args[1] === 'graphql') {
  if (q.includes('{ viewer {')) ok({ data: { viewer: { login: 'me' } } });
  if (q.includes('unresolveReviewThread')) { st.writes.push({ unresolve: vars.id }); for (const p of prs) for (const t of p.reviewThreads.nodes) if (t.id === vars.id) t.isResolved = false; ok({ data: {} }); }
  if (q.includes('resolveReviewThread')) { st.writes.push({ resolve: vars.id }); for (const p of prs) for (const t of p.reviewThreads.nodes) if (t.id === vars.id) t.isResolved = true; ok({ data: {} }); }
  if (q.includes('search(')) {
    const head = /head:(\S+)/.exec(vars.q || '')?.[1];
    const nodes = head ? prs.filter((p) => p.headRefName === head) : prs.filter((p) => p.state === 'OPEN');
    ok({ data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } });
  }
  if (q.includes('pullRequest(number')) ok({ data: { repository: { pullRequest: st.prs[vars.num] || null } } });
  fail(`fake-gh: unknown graphql ${q.slice(0, 100)}`);
}
if (args[0] === 'api') {
  const path = args.find((a) => /^repos\//.test(a)) || '';
  const body = stdin ? JSON.parse(stdin) : null;
  let m = /^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(path);
  if (m) {
    const p = st.prs[m[2]]; const t = p.reviewThreads.nodes.find((x) => x.comments.nodes[0].databaseId === Number(m[3]));
    if (!t) fail('{"message":"Not Found"}');
    const id = 9000 + st.writes.length;
    t.comments.nodes.push({ id: `C${id}`, databaseId: id, author: { login: 'me' }, body: body.body, createdAt: new Date().toISOString(), url: `u${id}` });
    st.writes.push({ reply: Number(m[3]), body: body.body });
    ok({ id, html_url: `https://github.com/x/pull/${m[2]}#discussion_r${id}` });
  }
  m = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(path);
  if (m) {
    const p = st.prs[m[2]]; const id = 7000 + st.writes.length;
    p.comments.nodes.push({ id: `IC${id}`, databaseId: id, author: { login: 'me' }, body: body.body, createdAt: new Date().toISOString(), url: `ic${id}` });
    st.writes.push({ comment: Number(m[2]), body: body.body });
    ok({ id, html_url: `https://github.com/x/pull/${m[2]}#issuecomment-${id}` });
  }
  m = /^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/requested_reviewers$/.exec(path);
  if (m) {
    if (body.reviewers.includes('nobody')) fail('{"message":"Reviews may only be requested from collaborators."}');
    st.writes.push({ rereview: Number(m[2]), reviewers: body.reviewers });
    ok({ number: Number(m[2]) });
  }
  fail(`fake-gh: unknown api ${args.join(' ')}`);
}
if (args[0] === 'run' && args[1] === 'rerun') {
  if (st.runBusy) fail(`run ${args[2]} cannot be rerun; it is still in progress`);
  st.writes.push({ rerun: args[2], failed: args.includes('--failed') });
  ok('');
}
fail(`fake-gh: unknown ${args.join(' ')}`);
