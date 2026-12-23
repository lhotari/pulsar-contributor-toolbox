// bpt web UI. Talks to the local bpt server; the token comes from the URL fragment printed by `bpt serve`.
const $ = (s, el = document) => el.querySelector(s);
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  let draftOf = null;
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'draft') draftOf = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  if (draftOf) bindDraft(el, draftOf);
  return el;
};

// ---------- drafts: what is typed survives re-renders, and leaving it unsaved asks first ----------
// The UI re-renders from the server's state (every 4 s and after each action), which would put a field back to its
// saved value. A field given `draft: draft(key, label, scope)` keeps what was typed until it is saved: a re-render
// puts the typed text back (marked .draft), and leaving the view it belongs to (another tab, another session, closing
// its dialog or row, reloading the page) asks before the text is discarded. Scopes: 'plan' (Plan review and All
// items), 'session' (the session header) or the id of the dialog the field is in.
const DRAFTS = new Map();   // key -> { key, label, scope, sid, pr, value }
const draft = (key, label, scope, pr = null) => ({ key: `${S.sid}|${scope}|${key}`, label, scope, sid: S.sid, pr });
function bindDraft(el, meta) {
  const b = { ...meta, orig: el.value };   // the saved value the field was rendered with
  el._draft = b; el.dataset.draft = b.key;
  const d = DRAFTS.get(b.key);
  if (d && d.value === b.orig) DRAFTS.delete(b.key);   // saved meanwhile (elsewhere, or by the CLI)
  else if (d) { el.value = d.value; el.classList.add('draft'); }
}
document.addEventListener('input', (e) => {
  const el = e.target; const b = el._draft; if (!b) return;
  if (el.value === b.orig) { DRAFTS.delete(b.key); el.classList.remove('draft'); }
  else { DRAFTS.set(b.key, { ...b, value: el.value }); el.classList.add('draft'); }
});
/** The field's text is saved: it is no longer a draft. */
function draftSaved(el) {
  const b = el?._draft; if (!b) return;
  DRAFTS.delete(b.key); b.orig = el.value; el.classList.remove('draft');
}
/** For fields that save on change: the draft ends when the save starts (so a click elsewhere does not ask about it) and comes back if the save fails. */
async function autosave(el, save) {
  const b = el._draft; const value = el.value; const had = b && DRAFTS.get(b.key);
  if (b) DRAFTS.delete(b.key);
  const ok = await save(value);
  if (!b) return;
  if (ok) { b.orig = value; if (el.value === value) el.classList.remove('draft'); }
  else if (had) DRAFTS.set(b.key, { ...b, value });
}
/** The drafts of the open session that `pred` selects. */
const draftsWhere = (pred) => [...DRAFTS.values()].filter((d) => d.sid === S.sid && pred(d));
/** Asks before `what` discards these drafts; true when there are none or the user lets them go (they are dropped). */
function leaveDrafts(list, what) {
  if (!list.length) return true;
  const ok = confirm(`${what} discards text you typed but did not save:\n${list.map((d) => `  • ${d.label}: “${d.value.trim().slice(0, 80)}${d.value.trim().length > 80 ? '…' : ''}”`).join('\n')}\n\nOK discards it. Cancel keeps you here so you can save it.`);
  if (ok) for (const d of list) DRAFTS.delete(d.key);
  return ok;
}
window.addEventListener('beforeunload', (e) => { if (DRAFTS.size) { e.preventDefault(); e.returnValue = ''; } });
const chip = (text, cls = text) => h('span', { class: `chip ${cls || ''}` }, text);
const prTitle = (pr) => (S.plan?.items || []).find((it) => it.pr === Number(pr))?.title || null;
const prLink = (pr) => h('a', { href: `https://github.com/apache/pulsar/pull/${pr}`, target: '_blank', rel: 'noopener', title: prTitle(pr), onclick: (e) => e.stopPropagation() }, `#${pr}`);
/** Text with every #12345 turned into a link to the PR (its title on hover when the plan knows it). */
const linkPrs = (text) => String(text).split(/(?<![\w&])#(\d{3,6})\b/).map((part, i) => (i % 2 ? prLink(part) : part));
const short = (s) => (s || '').slice(0, 11);
const strip = (t) => (t || '').replace(/^(\[[^\]]*\]\s*)+/, '');
const when = (ts) => ts ? new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

// External links always open in a new tab, wherever they are rendered.
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[href]'); if (!a) return;
  const url = new URL(a.href, location.href);
  if (url.origin === location.origin) return;
  e.preventDefault(); e.stopPropagation();
  window.open(url.href, '_blank', 'noopener');
}, true);

let TOKEN = location.hash.slice(1) || (() => { try { return sessionStorage.getItem('bpt-token'); } catch { return null; } })();
try { if (TOKEN) sessionStorage.setItem('bpt-token', TOKEN); } catch { /* private mode */ }
if (location.hash) history.replaceState(null, '', location.pathname + location.search);

const S = { sessions: [], sid: null, summary: null, plan: null, tab: 'plan', lanePicks: {}, events: [], jobs: [],
  filter: { q: '', kind: 'all', show: 'actionable', verdict: 'any', decision: 'any', value: 'any', sort: 'order', branch: null }, open: new Set(), logJob: null, logOffset: 0 };
try { S.sid = localStorage.getItem('bpt-session'); S.tab = localStorage.getItem('bpt-tab') || 'plan'; } catch { /* ignore */ }

// ---------- feedback: a clicked button shows that it works until what it started is done ----------
// A click marks the button busy at once (spinner, further clicks ignored). The requests its handler starts belong to
// it; the button stays busy until they and the handler are done. Background jobs show in the header and the tab icon.
const FG = { n: 0, btn: null };
// The tab icon (web/favicon.svg) with a badge for the state: background jobs running (amber dot), a foreground
// action in progress (amber ring over a dimmed icon).
const ICON_BASE = '<rect x="1" y="1" width="30" height="30" rx="7" fill="#7a4bb5"/>'
  + '<g stroke="#fff" stroke-width="2.4" stroke-linecap="round" fill="none"><path d="M8.5 4.5v23"/><path d="M23.5 24.5v3"/>'
  + '<path d="M11.4 9.5c7 0 12.1 1.6 12.1 7.4" stroke-width="2"/><path d="M21 14.6l2.5 2.6 2.5-2.6" stroke-width="2" stroke-linejoin="round"/></g>'
  + '<circle cx="8.5" cy="9.5" r="3" fill="#f2b33d" stroke="#fff" stroke-width="1.6"/><circle cx="23.5" cy="21.5" r="3" fill="#f2b33d" stroke="#fff" stroke-width="1.6"/>';
const svgIcon = (body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${body}</svg>`;
const ICON = {
  idle: svgIcon(ICON_BASE),
  bg: svgIcon(`${ICON_BASE}<circle cx="25.2" cy="6.8" r="4.2" fill="#f2b33d" stroke="#fff" stroke-width="1.6"/>`),
  fg: svgIcon(`<g opacity="0.45">${ICON_BASE}</g><circle cx="16" cy="16" r="9" fill="none" stroke="#fff" stroke-width="3.5" opacity="0.6"/>`
    + '<path d="M16 7a9 9 0 0 1 9 9" fill="none" stroke="#f2b33d" stroke-width="3.5" stroke-linecap="round"/>'),
};
let iconState = null;
function updateIndicators() {
  const jobs = (S.summary?.activeJobs || []);
  const running = jobs.filter((j) => j.status === 'running').length; const queued = jobs.filter((j) => j.status === 'queued').length;
  const waiting = jobs.filter((j) => j.status === 'waiting').length;
  const bg = $('#bg');
  if (bg) {
    bg.hidden = !(running || queued || waiting);
    bg.replaceChildren(...(running || queued ? [h('span', { class: 'spin' }), `${running} job(s) running${queued ? `, ${queued} queued` : ''}`] : []),
      waiting ? h('span', { class: 'waiting' }, `${running || queued ? ' · ' : ''}${waiting} waiting for you`) : '');
    bg.onclick = () => setTab('jobs');
  }
  const state = FG.n ? 'fg' : running || queued ? 'bg' : 'idle';
  document.documentElement.classList.toggle('fgBusy', FG.n > 0);
  if (state !== iconState) {
    iconState = state;
    const link = $('#favicon'); if (link) link.href = `data:image/svg+xml,${encodeURIComponent(ICON[state])}`;
    document.title = `${state === 'fg' ? '⏳ ' : state === 'bg' ? '● ' : ''}Pulsar backports`;
  }
}
function setBusy(btn, on) {
  if (!btn) return;
  btn.dataset.busy = on ? (Number(btn.dataset.busy || 0) + 1) : Math.max(0, Number(btn.dataset.busy || 0) - 1);
  const busyNow = Number(btn.dataset.busy) > 0;
  btn.classList.toggle('busy', busyNow); btn.setAttribute('aria-busy', busyNow ? 'true' : 'false');
}
/** Track a foreground promise: the button that started it stays busy, the tab icon turns into a loading icon. */
function foreground(p, btn = FG.btn) {
  FG.n++; setBusy(btn, true); updateIndicators();
  return Promise.resolve(p).finally(() => { FG.n--; setBusy(btn, false); updateIndicators(); });
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('button, a[href="#"]'); if (!btn || btn.closest('#toast')) return;
  if (Number(btn.dataset.busy || 0) > 0) { e.preventDefault(); e.stopImmediatePropagation(); return; }   // no double clicks
  // Busy from the click on; released after the handlers ran, unless a request they started is still going.
  FG.btn = btn; setBusy(btn, true);
  setTimeout(() => { if (FG.btn === btn) FG.btn = null; setBusy(btn, false); }, 0);
}, true);

async function api(path, body) {
  if (FG.btn) return foreground(apiCall(path, body), FG.btn);
  return apiCall(path, body);
}
async function apiCall(path, body) {
  const r = await fetch(`/api/${path}`, { method: body ? 'POST' : 'GET', headers: { 'x-bpt-token': TOKEN || '', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({ error: r.statusText }));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
const COPY_SVG = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';
/** A small button that copies the text to the clipboard. */
function copyBtn(text, what = 'path') {
  return h('button', { class: 'copy', type: 'button', title: `Copy ${what}: ${text}`, 'aria-label': `Copy ${what}`, html: COPY_SVG, onclick: async (e) => {
    e.stopPropagation();
    try { await navigator.clipboard.writeText(text); toast(`Copied ${text}`); } catch (err) { toast(`Copy failed: ${err.message}`, true); }
  } });
}
function toast(msg, err = false) {
  const t = $('#toast'); t.textContent = msg; t.className = `toast${err ? ' err' : ''}`; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, err ? 7000 : 2500);
}
async function act(action, branch, args, confirmText) {
  if (confirmText && !confirm(confirmText)) return;
  try { const r = await api(`sessions/${S.sid}/action`, { action, branch, args }); toast(r.job ? `Queued job ${r.job}` : r.steps ? (r.steps.map((s) => `${s.branch ? s.branch + ': ' : ''}${s.note}`).join(' · ') || 'nothing to do') : 'Done'); await refresh(true); }
  catch (e) { toast(e.message, true); }
}

// ---------- sessions ----------
async function loadSessions() {
  S.sessions = await api('sessions');
  // Archived sessions are hidden unless "archived" is checked (the open one stays listed).
  const shown = S.sessions.filter((s) => $('#showArchived').checked || !s.archived || s.id === S.sid);
  const sel = $('#sessionPick'); sel.replaceChildren(...shown.map((s) => h('option', { value: s.id, selected: s.id === S.sid }, `${s.title} (${s.id})${s.archived ? ' — archived' : ''}`)));
  if (!shown.find((s) => s.id === S.sid)) S.sid = shown.find((s) => !s.archived)?.id || shown[0]?.id || null;
  sel.value = S.sid || '';
  $('#empty').hidden = !!S.sid; $('#session').hidden = !S.sid;
}
$('#sessionPick').onchange = (e) => {
  if (!leaveDrafts(draftsWhere(() => true), `Switching to session ${e.target.value}`)) { e.target.value = S.sid; return; }
  S.sid = e.target.value; S.plan = null; try { localStorage.setItem('bpt-session', S.sid); } catch {} refresh(true); };
$('#showArchived').onchange = async () => { await loadSessions(); refresh(true); };
$('#newSession').onclick = () => {
  $('#newForm').reset();
  const sel = $('#newAfter');
  sel.replaceChildren(h('option', { value: '' }, '— none: give the starting point —'),
    ...S.sessions.filter((s) => !s.archived || s.id === S.sid).map((s) => h('option', { value: s.id }, `${s.title} (${s.id})`)));
  const els = $('#newForm').elements; els.sincePr.disabled = els.sinceSha.disabled = false; els.after.disabled = false;
  els.scope.value = 'both'; newScope();
  $('#newAfterNote').textContent = 'Starts after the last master commit the chosen session evaluated, with its branches (a release that is already tagged moves to the next patch version).';
  els.id.value = proposeId();
  newSnapshot = newFormState();
  $('#newDialog').showModal();
};
// What the New session dialog was opened with: closing it without creating asks when something was filled in since.
let newSnapshot = null;
const newFormState = () => JSON.stringify([...$('#newForm').elements].filter((x) => x.name).map((x) => x.value));
const leaveNewDialog = () => newFormState() === newSnapshot || confirm('Close the New session dialog and discard what you filled in?');
$('#newDialog').addEventListener('cancel', (e) => { if (!leaveNewDialog()) e.preventDefault(); });
/** "YYYY-mm-dd-backports", then "-2", "-3", ... when the day already has sessions (archived ones included). */
function proposeId() {
  const d = new Date(); const p = (n) => String(n).padStart(2, '0');
  const base = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-backports`;
  let id = base; for (let i = 2; S.sessions.some((x) => x.id === id); i++) id = `${base}-${i}`;
  return id;
}
/** A custom session ("list"): the listed PRs instead of a starting point. */
function newScope() {
  const f = $('#newForm').elements; const list = f.scope.value === 'list';
  $('#newListLabel').textContent = list ? 'Master PRs or commits to backport' : 'Also backport these master PRs or commits (optional)';
  f.list.required = list;
  f.after.disabled = list; f.sincePr.disabled = f.sinceSha.disabled = list || !!f.after.value;
  if (list) f.after.value = '';
}
$('#newForm').elements.scope.onchange = newScope;
$('#newAfter').onchange = async (e) => {
  const f = $('#newForm').elements; const prev = e.target.value;
  f.sincePr.disabled = f.sinceSha.disabled = !!prev;
  if (!prev) return;
  try {
    const n = await api(`sessions/${encodeURIComponent(prev)}/next`);
    f.branches.value = n.branches; f.title.value = n.title; f.sincePr.value = ''; f.sinceSha.value = n.sinceSha;
    if (!f.id.value) f.id.value = proposeId();
    $('#newAfterNote').textContent = `Starts after ${short(n.sinceSha)} ${n.sinceTitle}. ${Object.entries(n.released).map(([b, r]) => `${b}: ${r ? 'released, next patch version' : 'not released yet, same version'}`).join('; ')}.`;
  } catch (err) { toast(err.message, true); }
};
$('#newForm').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'ok') { if (!leaveNewDialog()) e.preventDefault(); return; }
  if (!leaveDrafts(draftsWhere(() => true), 'Creating a session (it opens instead of this one)')) { e.preventDefault(); return; }
  const f = Object.fromEntries(new FormData(e.target));
  if (f.after) { delete f.sincePr; f.sinceSha = e.target.elements.sinceSha.value; }
  if (f.scope === 'list') { delete f.after; delete f.sincePr; delete f.sinceSha; }
  if (!f.list?.trim()) delete f.list;
  try { const r = await api('sessions', f); S.sid = r.id; try { localStorage.setItem('bpt-session', r.id); } catch {} await loadSessions(); await refresh(true); toast('Session created; discovery queued'); }
  catch (err) { toast(err.message, true); }
});

// ---------- session header and lanes ----------
const STEPS = [['Pick', ['picking', 'needs-attention']], ['Verify', ['picked', 'verifying', 'verified']], ['Test CI', ['testing', 'ci-failed', 'ci-green']],
  ['Ready', ['ready']], ['Final CI', ['final-ci', 'final-ci-failed']], ['Done', ['done']]];
function steps(l) {
  const idx = STEPS.findIndex(([, ps]) => ps.includes(l.phase));
  return h('div', { class: 'steps' }, STEPS.map(([name], i) => {
    let cls = 'step';
    if (l.phase === 'done' || i < idx) cls += ' done';
    else if (i === idx) cls += /failed/.test(l.phase) ? ' bad' : l.phase === 'needs-attention' || l.attention ? ' attn' : ' now';
    return h('div', { class: cls }, name);
  }));
}

function laneButtons(l, sum) {
  const b = l.branch; const B = [];
  const btn = (label, action, args, opts = {}) => B.push(h('button', { class: opts.cls, disabled: opts.disabled, title: opts.title, onclick: () => act(action, b, args, opts.confirm) }, label));
  const job = sum.activeJobs.find((j) => j.branch === b);
  const src = l.reuse_from && sum.lanes.find((x) => x.branch === l.reuse_from);
  switch (l.phase) {
    case 'not-started': btn('Start lane', 'start', null, { cls: 'primary', disabled: sum.status !== 'backporting' || (src && !(sum.config.reuseAfter === 'ready' ? ['ready', 'final-ci', 'final-ci-failed', 'done'] : ['testing', 'ci-failed', 'ci-green', 'ready', 'final-ci', 'final-ci-failed', 'done']).includes(src.phase)), title: src ? `Reuses ${src.branch}'s picks (starts once ${src.branch} ${sum.config.reuseAfter === 'ready' ? 'passed test CI' : 'is in test CI'}; pushed only after ${src.branch} passed it)` : '' }); break;
    case 'picking': btn('Continue picking', 'pick-all', null, { cls: 'primary' }); break;
    case 'needs-attention': B.push(h('button', { class: 'primary', onclick: () => setTab(`picks:${b}`) }, 'Show picks')); btn('Continue picking', 'pick-all'); break;
    case 'picked': case 'verifying': btn('Verify with Claude', 'verify', null, { cls: 'primary' }); btn('Mark verified', 'mark-verified', null, { confirm: 'Mark the lane verified without a Claude build check?' }); break;
    case 'verified': btn('Push test branch + run CI', 'push-test', null, { cls: 'primary', confirm: `Push the lane to a test branch on apache/pulsar and dispatch CI there (no PR)?` }); break;
    case 'testing': btn('Poll CI now', 'poll'); break;
    case 'ci-failed': btn('Fix with Claude', 'fix-ci', null, { cls: 'primary' }); btn('Re-run failed jobs', 'rerun'); btn('Poll CI', 'poll'); break;
    case 'ci-green': btn('Squash fixups', 'squash', null, { cls: 'primary' }); break;
    case 'ready':
      btn(`Finalize: fast-forward ${b}`, 'finalize', {}, { cls: 'primary', confirm: `Fast-forward the local ${b} to the tested commits, push it to apache/pulsar (fast-forward only) and dispatch CI?` });
      if (l.ci?.rebase) btn('Push rebased (untested)', 'finalize', { allowRebase: true }, { cls: 'danger', confirm: `${b} moved since testing. Push the rebased batch without testing that combination?` });
      break;
    case 'final-ci': btn('Poll CI now', 'poll'); break;
    case 'final-ci-failed': btn('Fix with Claude', 'fix-ci', null, { cls: 'primary' }); btn('Re-run failed jobs', 'rerun'); break;
    default: break;
  }
  // Commits on top of the pushed head (a fix, a backport added later, a revert) wait for the user to push them.
  if (['final-ci', 'final-ci-failed', 'done'].includes(l.phase) && l.head_sha && l.final_sha && l.head_sha !== l.final_sha) {
    const onTop = (l.picks?.onTop || []).map((x) => `${x.kind} #${x.pr}`).join(', ');
    btn(`Push commits on top to ${b}${onTop ? ` (${onTop})` : ''}`, 'push-final-fix', null, { cls: 'primary', confirm: `Fast-forward the local ${b} to ${short(l.head_sha)} (${onTop || 'the commits on top'}), push it to apache/pulsar and dispatch CI?` });
  }
  if (!['not-started', 'final-ci', 'final-ci-failed', 'done'].includes(l.phase)) btn('Reset lane', 'reset', null, { cls: 'ghost danger', confirm: `Delete the ${b} lane worktree and forget its picks? The remote test branch stays.` });
  const wrap = h('div', { class: 'laneButtons' }, B);
  if (job) wrap.prepend(h('span', { class: 'small' }, chip(job.status, job.status), ' ', `${job.type}${job.args?.pr ? ` #${job.args.pr}` : ''} (${job.runner === 'claude' ? job.claimed_by === 'interactive' ? 'your Claude Code session' : 'Claude Code' : 'engine'}) `,
    h('a', { href: '#', onclick: (e) => { e.preventDefault(); openLog(job.id); } }, 'log')));
  return wrap;
}

function laneCard(l, sum) {
  const p = l.picks; const ci = l.ci || {};
  const ciLine = (kind) => { const c = ci[kind]; if (!c) return null; return h('span', {}, `${kind === 'final' ? 'final' : 'test'} CI `, chip(c.state, c.state), c.failed?.length ? ` ${c.failed.length} failed` : '', c.reruns ? ` · ${c.reruns} rerun(s)` : '',
    ' ', h('a', { href: '#', class: 'small', title: 'The workflow runs and their jobs: which are queued, running, failed or done', onclick: (e) => { e.preventDefault(); openCi(l.branch, kind); } }, c.state === 'pending' ? 'which jobs are pending?' : 'jobs')); };
  return h('div', { class: 'lane' },
    h('div', { class: 'laneHead' }, h('b', {}, l.branch), l.release ? chip(l.release, '') : null, l.reuse_from ? h('span', { class: 'small muted' }, `reuses ${l.reuse_from}`) : null,
      h('span', { class: 'grow' }), (sum.needed || []).some((d) => d.branch === l.branch) ? chip(`${sum.needed.filter((d) => d.branch === l.branch).length} decision(s) needed`, 'blocked') : null,
      h('span', { class: 'small muted' }, l.phase)),
    steps(l),
    l.attention ? h('div', { class: 'attention small', title: l.attention }, h('span', { class: (sum.needed || []).some((d) => d.branch === l.branch) ? 'clamp' : '' }, ...linkPrs(l.attention))) : null,
    h('div', { class: 'laneStats' },
      h('span', {}, `${p.picked}/${p.total} picked`), p.conflict ? h('span', {}, chip(`${p.conflict} conflict`, 'conflict')) : null,
      p.blocked ? h('span', {}, chip(`${p.blocked} blocked`, 'blocked')) : null, p.needsFix ? h('span', {}, chip(`${p.needsFix} needs fix`, 'needs-fix')) : null,
      p.skipped ? h('span', {}, `${p.skipped} skipped`) : null,
      l.base_sha ? h('span', { class: 'mono' }, `${short(l.base_sha)}..${short(l.head_sha)}`) : null,
      l.worktree ? h('span', { class: 'small muted', title: l.worktree }, 'worktree ', copyBtn(l.worktree, 'worktree path')) : null,
      ci.test?.branch ? h('a', { href: ci.test.url, target: '_blank', title: 'workflow_dispatch runs on the test branch (no PR)' }, `test branch ${ci.test.branch}`)
        : l.test_pr_url ? h('a', { href: l.test_pr_url, target: '_blank' }, `test PR #${l.test_pr}`) : null, ciLine('test'), ciLine('final'),
      ci.test?.failed?.length && /failed/.test(l.phase) ? h('span', {}, ci.test.failed.slice(0, 4).map((f) => h('a', { href: f.link, target: '_blank', class: 'small' }, ` ${f.name}`))) : null),
    laneButtons(l, sum));
}

// ---------- decisions needed while backporting ----------
async function choose(d, o) {
  let text;
  if (o.input) { text = prompt(`${d.title}\n\n${o.label}: ${o.input}`, ''); if (text === null || (!text && !o.optional)) return; }
  if (o.confirm && !confirm(o.confirm)) return;
  try {
    const r = await api(`sessions/${S.sid}/control`, { key: d.key, option: o.id, text: text || undefined });
    const extra = [r.dropped?.length ? `dropped ${r.dropped.map((x) => `#${x}`).join(', ')}` : '', r.replayed?.length ? `re-applying ${r.replayed.map((x) => `#${x}`).join(', ')}` : '',
      r.rebuilt?.replayed?.length ? `rebuilt: re-applying ${r.rebuilt.replayed.map((x) => `#${x}`).join(', ')}` : '', r.pulledIn?.length ? `pulled in ${r.pulledIn.map((x) => `#${x}`).join(', ')}` : '', r.job ? `queued job ${r.job}` : ''].filter(Boolean);
    toast(`${o.label}${extra.length ? `: ${extra.join('; ')}` : ''}`); S.plan = null; await refresh(true);
  } catch (e) { toast(e.message, true); }
}
// Quoted code in a worker's text ('FutureUtils.exception(...)', `x`) shows as code; each line is a paragraph.
// A single quote opens only after a space or '(' and closes before a space or punctuation, so apostrophes stay text.
const CODE_RE = /`([^`]+)`|(?<=^|[\s(])'([^'\s][^'\n]*?[^'\s])'(?=$|[\s),.;:?!])/g;
function prose(text) {
  return String(text).split(/\n+/).filter((x) => x.trim()).map((para) => {
    const kids = []; let at = 0;
    for (const m of para.matchAll(CODE_RE)) {
      const code = m[1] ?? m[2];
      if (m[2] && !/[().;{}=<>\/#]/.test(code)) continue; // a quoted phrase, not code
      kids.push(...linkPrs(para.slice(at, m.index)), h('code', {}, code)); at = m.index + m[0].length;
    }
    kids.push(...linkPrs(para.slice(at)));
    return h('p', {}, ...kids);
  });
}
// The recommended option, when it can be applied with one click (no typed input, no confirmation).
const oneClick = (d) => d.options.find((o) => o.recommended && !(o.input && !o.optional) && !o.confirm);
async function continueRecommended(list) {
  const todo = list.filter(oneClick);
  if (!confirm(`Continue with the recommended action for ${todo.length} decision(s)?\n\n${todo.map((d) => `• ${d.pr ? `#${d.pr} ` : ''}${oneClick(d).label}${d.recommendation ? ` (${d.recommendation})` : ''}`).join('\n')}`)) return;
  try {
    const r = await api(`sessions/${S.sid}/control`, { recommended: true });
    const errs = r.done.filter((x) => x.error);
    toast(errs.length ? `${r.done.length - errs.length} done; ${errs.map((x) => x.error).join('; ')}` : `${r.done.length} decision(s) done`, !!errs.length);
    S.plan = null; await refresh(true);
  } catch (e) { toast(e.message, true); }
}
// Questions about a decision before making it: a read-only Claude worker answers; the decision stays open.
function askBlock(d) {
  const asks = d.asks || [];
  const q = h('input', { class: 'ask', type: 'text', placeholder: 'Ask about this decision before deciding (e.g. what does dropping it cost? is the dependency really needed?)',
    'aria-label': 'Question about this decision', draft: draft(`ask:${d.key}`, `Question about ${d.title}`, 'session'),
    onkeydown: (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); go.click(); } } });
  const go = h('button', { title: 'A Claude worker reads the decision, the lane, the pick, the job logs and the PR (read only) and answers. It decides nothing; follow-up questions see the earlier answers.',
    onclick: async () => {
      const question = q.value.trim(); if (!question) { q.focus(); return; }
      try { const r = await api(`sessions/${S.sid}/action`, { action: 'ask-decision', args: { key: d.key, question } }); q.value = ''; draftSaved(q); toast(`Asked (job ${r.job})`); await refresh(true); }
      catch (e) { toast(e.message, true); }
    } }, asks.length ? 'Ask a follow-up' : 'Ask');
  const items = asks.map((a, i) => {
    const busy = ['queued', 'running'].includes(a.status);
    const open = S.askOpen?.has(a.job) ?? (i === asks.length - 1);
    return h('details', { class: 'explanation', open, ontoggle: (ev) => (S.askOpen ||= new Map()).set(a.job, ev.target.open) },
      h('summary', {}, h('b', {}, `Q: ${a.question}`), h('span', { class: 'muted small' }, ` ${busy ? '' : when(a.at)} · job ${a.job}${busy ? '' : a.answer ? '' : ` · ${a.status}`} `),
        busy ? h('span', { class: 'small' }, h('span', { class: 'spin' }), `answering (${a.status}) `) : null,
        h('a', { href: '#', class: 'small', onclick: (ev) => { ev.preventDefault(); openLog(a.job); } }, 'log')),
      a.answer ? h('div', { class: 'report', html: mdToHtml(a.answer) }) : !busy && a.summary ? h('div', { class: 'muted small' }, ...linkPrs(a.summary)) : null);
  });
  return h('div', { class: 'askDecision' }, ...items, h('span', { class: 'askBox' }, q, go));
}
function renderNeeded(s) {
  const box = $('#needed'); const list = s.needed || [];
  // Do not rebuild under the user's typing (a question being written).
  if (list.length && box.contains(document.activeElement) && /^(TEXTAREA|INPUT)$/.test(document.activeElement.tagName)) return;
  box.hidden = !list.length; if (!list.length) { box.replaceChildren(); return; }
  const auto = list.filter(oneClick);
  box.replaceChildren(h('div', { class: 'needHead' }, h('h2', {}, `Decisions needed (${list.length})`), h('span', { class: 'grow' }),
    auto.length ? h('button', { class: 'primary', title: 'Choose the recommended option of each decision below that needs no typed input', onclick: () => continueRecommended(list) },
      auto.length === list.length ? 'Continue with recommended' : `Continue with recommended (${auto.length} of ${list.length})`) : null),
  ...list.map((d) => {
    const rec = d.options.find((o) => o.recommended);
    return h('div', { class: 'need' },
      h('div', { class: 'needTitle' }, d.branch ? chip(d.branch, '') : null, ' ', d.pr ? prLink(d.pr) : null, ' ', h('b', {}, ...linkPrs(d.pr ? d.title.replace(`#${d.pr} `, '') : d.title)),
        d.job ? h('a', { href: '#', class: 'small', onclick: (e) => { e.preventDefault(); openLog(d.job); } }, ` job ${d.job} log`) : null),
      d.text ? h('div', { class: 'needText' }, prose(d.text)) : null,
      rec ? h('div', { class: 'needRec' }, h('span', { class: 'muted' }, 'Recommended: '), h('b', {}, ...linkPrs(rec.label)), ...(d.recommendation && rec.id === 'recommendation' ? [' — ', ...linkPrs(d.recommendation)] : [])) : null,
      h('div', { class: 'laneButtons' }, d.options.map((o) => h('button', { class: o.cls || (o.recommended ? 'primary' : ''), title: o.input || '', onclick: () => choose(d, o) }, o.label))),
      askBlock(d));
  }));
}

function renderSession() {
  const s = S.summary; if (!s) return;
  renderNeeded(s);
  $('#sTitle').textContent = s.title;
  const v = (b) => Object.fromEntries(s.verdicts.filter((x) => x.branch === b).map((x) => [x.verdict, x.n]));
  const d = (b) => s.decisions.filter((x) => x.branch === b).reduce((o, x) => { o[x.decision] = (o[x.decision] || 0) + x.n; return o; }, {});
  renderCustom(s);
  $('#sMeta').replaceChildren(`${s.status} · ${s.config.scope === 'list' ? `custom session: ${s.config.list?.length || 0} listed PR(s)` : `PRs after ${short(s.config.sinceSha)}`}${s.config.masterHead ? ` up to ${s.config.masterHead}` : ''} · discover round ${s.config.round || 0}${s.config.lastDiscover ? ` (${when(s.config.lastDiscover)})` : ''}`,
    ...s.lanes.map((l) => { const vv = v(l.branch); const dd = d(l.branch); const mine = s.decisions.filter((x) => x.branch === l.branch && x.source === 'user').reduce((n, x) => n + x.n, 0);
      return h('div', {}, `${l.branch}: ${vv.pick || 0} pick · ${vv.maybe || 0} maybe · ${vv.untriaged || 0} untriaged — ${dd.backport || 0} backport, ${dd.undecided || 0} undecided (${mine} decided by you, the rest recommended)`); }),
    s.openDeps ? h('div', {}, chip(`${s.openDeps} open dependency hints on PRs that may go in`, 'blocked')) : '',
    s.comments?.pending || s.comments?.posted ? h('div', {}, `PR comments: ${s.comments.pending} queued (posted when every branch is done), ${s.comments.posted} posted`) : '');
  $('#autopilot').checked = !!s.config.autopilot; $('#runner').value = s.config.runner || 'headless'; $('#autoPushTest').checked = s.config.autoPushTest !== false; $('#autoFinalize').checked = !!s.config.autoFinalize; $('#autoDecide').checked = !!s.config.autoDecide;
  // A finished session is read-only: no actions, only its reports (the Report tab: download, VS Code, gist).
  const finished = s.status === 'finished'; const archived = !!s.config.archived;
  document.body.classList.toggle('finished', finished || archived);
  for (const id of ['#autopilot', '#runner', '#autoPushTest', '#autoFinalize', '#autoDecide']) $(id).disabled = finished || archived;
  const lifecycle = sessionLifecycleButtons(s);
  if (archived) {
    $('#sessionActions').replaceChildren(h('div', { class: 'finishedNote' }, chip('archived', ''),
      ` Archived ${when(s.config.archived.at)}${s.config.archived.reason ? ` (${s.config.archived.reason})` : ''}: read-only and hidden from the session list. The reports stay available (Report tab). `), ...lifecycle);
    $('#lanes').replaceChildren(...s.lanes.map((l) => laneCard(l, s)));
    renderTabs();
    return;
  }
  if (finished) {
    $('#sessionActions').replaceChildren(h('div', { class: 'finishedNote' }, chip('finished', 'done'),
      ' Read-only: every lane is done and the queued PR comments are posted. The reports stay available (Report tab). To correct something: ',
      h('code', {}, `bpt session reopen ${S.sid} --reason "…"`)), ...lifecycle);
    $('#lanes').replaceChildren(...s.lanes.map((l) => laneCard(l, s)));
    renderTabs();
    return;
  }
  const A = [];
  const btn = (label, fn, cls) => A.push(h('button', { class: cls, onclick: fn }, label));
  btn('Discover new PRs', () => act('discover'));
  btn('Triage untriaged (Claude, one worker per batch)', () => act('triage', null, { instructions: prompt('Extra instructions for the triage worker (optional)') || undefined }));
  btn('Reset to recommendations…', async () => {
    const all = confirm('Reset decisions to the recommendations.\n\nOK: only the ones you have not changed yourself.\nCancel: choose next whether to reset everything.') ? false
      : confirm('Reset ALL decisions, including your own, to the recommendations?') ? true : null;
    if (all === null) return;
    try { const r = await api(`sessions/${S.sid}/recommend`, { all }); toast(`${r.changed} decisions reset`); S.plan = null; refresh(true); } catch (e) { toast(e.message, true); }
  }, 'ghost');
  btn('Labels…', showLabels);
  btn('Report → VS Code', () => act('report'), 'ghost');
  if (s.comments?.pending) btn(`Post ${s.comments.pending} comment(s) now`, () => act('post-comments', null, null, `Post the ${s.comments.pending} queued PR comment(s) on GitHub now, before the backport is finished?`), 'ghost');
  if (s.status === 'planning') btn('Start backporting', () => act('start-backport', null, null, 'Start backporting with the current decisions? Lanes start in order; later lanes wait for the lanes they reuse.'), 'primary');
  else { btn('Next step', () => act('advance', null, { force: true }), 'primary'); btn('Pause (back to planning)', () => act('stop-backport', null, null, 'Pause backporting? Running jobs continue; nothing new is started. The lanes keep their picks.'), 'ghost'); }
  const resettable = s.lanes.filter((l) => !['not-started', 'final-ci', 'final-ci-failed', 'done'].includes(l.phase));
  if (resettable.length) btn('Abort backporting…', () => {
    const reason = prompt(`Abort backporting and start again after revisiting the decisions?\n\nResets ${resettable.map((l) => l.branch).join(', ')}: cancels their jobs, deletes the lane worktrees and picks, and deletes their test branches. Lanes already pushed to the real branch are kept. The plan and its decisions stay.\n\nReason:`, 'revisiting the backport decisions');
    if (reason !== null) act('abort-backport', null, { reason });
  }, 'ghost danger');
  $('#sessionActions').replaceChildren(...A, ...lifecycle);
  $('#lanes').replaceChildren(...s.lanes.map((l) => laneCard(l, s)));
  renderTabs();
}
/**
 * The session's instructions for the Claude workers (any session), and a custom session's list of PRs. Re-rendered
 * only when they change and nothing in the block is being edited, so the periodic refresh does not eat a draft.
 */
function renderCustom(s) {
  const box = $('#sCustom'); const cfg = s.config;
  const ro = s.status === 'finished' || !!cfg.archived;
  const sig = JSON.stringify([cfg.instructions || '', (cfg.list || []).map((x) => x.pr), ro]);
  if (box.dataset.sig === sig && box.dataset.sid === S.sid) return;
  if (box.dataset.sid === S.sid && box.contains(document.activeElement) && /^(TEXTAREA|INPUT)$/.test(document.activeElement.tagName)) return;
  if (box.dataset.sid === S.sid && box.querySelector('.draft')) return;
  box.dataset.sig = sig; box.dataset.sid = S.sid;
  const save = (what, args, msg, field) => api(`sessions/${S.sid}/${what}`, args).then((r) => { box.dataset.sig = ''; draftSaved(field); toast(msg(r)); refresh(true); return r; }).catch((e) => toast(e.message, true));
  const out = [];
  if (cfg.scope === 'list' || cfg.list?.length || !ro) {
    const input = h('input', { class: 'ask', placeholder: 'PRs or commits, e.g. 27424 4e1dd1895ec', disabled: ro, draft: ro ? null : draft('list', `PRs or commits to add to or remove from the ${cfg.scope === 'list' ? 'list' : '"Also backport" list'}`, 'session') });
    out.push(h('div', { class: 'customList small' }, h('b', {}, cfg.scope === 'list' ? 'Listed: ' : 'Also backport: '), ...(cfg.list || []).flatMap((x) => [prLink(x.pr), ' ']),
      cfg.list?.length ? null : h('span', { class: 'muted' }, 'none '),
      ro ? null : h('span', { class: 'askBox' }, input,
        h('button', { class: 'ghost', onclick: () => input.value.trim() && save('list', { add: input.value }, (r) => (r.added.length ? `Added ${r.added.map((p) => `#${p}`).join(', ')}; discovery queued` : 'Already listed'), input) }, 'Add'),
        h('button', { class: 'ghost', onclick: () => input.value.trim() && confirm(`Remove ${input.value.trim()} from the list? ${cfg.scope === 'list' ? 'Its decisions become "skip".' : 'In the range it goes back to its recommendation; one that was only here because it was listed becomes "skip".'}`) && save('list', { remove: input.value }, (r) => `Removed ${r.removed.map((p) => `#${p}`).join(', ') || 'nothing'}`, input) }, 'Remove'))));
  }
  const ta = h('textarea', { rows: 4, disabled: ro, draft: ro ? null : draft('instructions', 'Instructions for the workers', 'session'), placeholder: 'Free-text instructions every Claude worker of this session gets: triage, resolve, verify, CI fixes, reviews and explanations.' }, cfg.instructions || '');
  out.push(h('details', { class: 'instructions small', open: (!cfg.instructions && cfg.scope === 'list') || ta.classList.contains('draft') ? true : undefined },
    h('summary', {}, h('b', {}, 'Instructions for the workers: '), cfg.instructions ? (cfg.instructions.split('\n')[0]).slice(0, 140) + (cfg.instructions.length > 140 || cfg.instructions.includes('\n') ? '…' : '') : h('span', { class: 'muted' }, 'none')),
    ta, ro ? null : h('div', {}, h('button', { class: 'ghost', onclick: () => save('instructions', { instructions: ta.value }, (r) => (r.instructions ? 'Instructions saved; new jobs get them' : 'Instructions cleared'), ta) }, 'Save instructions'))));
  box.replaceChildren(...out);
}

/** Archive / unarchive, and delete for a session that never started backporting. */
function sessionLifecycleButtons(s) {
  const out = [];
  const post = async (what, args, msg) => {
    try { await api(`sessions/${S.sid}/${what}`, args); toast(msg); if (what === 'delete') S.sid = null; await loadSessions(); await refresh(true); } catch (e) { toast(e.message, true); }
  };
  if (s.config.archived) out.push(h('button', { class: 'ghost', onclick: () => post('archive', { archived: false }, 'Unarchived') }, 'Unarchive'));
  else {
    out.push(h('button', { class: 'ghost', title: s.activeJobs?.length ? 'Cancel or wait for the active jobs first' : 'Read-only and hidden from the session list; can be unarchived',
      onclick: () => { const reason = prompt(`Archive session ${S.sid}? It becomes read-only and is hidden from the session list (autopilot off). Reason (optional):`, ''); if (reason !== null) post('archive', { reason: reason || null }, 'Archived'); } }, 'Archive…'));
  }
  if (!s.deleteBlockers?.length) {
    out.push(h('button', { class: 'ghost danger', title: 'Never started backporting: delete it with its plan and job logs',
      onclick: () => { if (confirm(`Delete "${s.title}" (${S.sid}) permanently?\n\nIt never started backporting. Its plan, decisions, triage files and job logs are removed; nothing on GitHub changes.`)) post('delete', { confirm: S.sid }, `Deleted ${S.sid}`); } }, 'Delete…'));
  }
  return out;
}
async function setConfig(patch) { try { await api(`sessions/${S.sid}/config`, patch); toast('Saved'); refresh(true); } catch (e) { toast(e.message, true); } }
$('#autopilot').onchange = (e) => setConfig({ autopilot: e.target.checked });
$('#runner').onchange = (e) => setConfig({ runner: e.target.value });
$('#autoPushTest').onchange = (e) => setConfig({ autoPushTest: e.target.checked });
$('#autoFinalize').onchange = (e) => {
  if (e.target.checked && !confirm(`Let autopilot push the tested batches to the real release branches of apache/pulsar (fast-forward only), run final CI, push final-CI fixes and label the PRs, without asking?`)) { e.target.checked = false; return; }
  setConfig({ autoFinalize: e.target.checked });
};

$('#autoDecide').onchange = (e) => {
  if (e.target.checked && !confirm('Let autopilot take the recommended option of every decision without asking (unattended)? After repeated attempts it leaves the PR out; a PR left out is never brought back automatically. Finalize still follows "Finalize release branches automatically".')) { e.target.checked = false; return; }
  setConfig(e.target.checked ? { autoDecide: true, autopilot: true } : { autoDecide: false });
};

async function showLabels() {
  const lp = await api(`sessions/${S.sid}/labels`);
  const list = (xs) => `${xs.slice(0, 20).map((x) => `#${x.pr} ${x.label}`).join(', ')}${xs.length > 20 ? ', …' : ''}`;
  const dec = lp.add.filter((x) => x.kind !== 'on-branch'); const onb = lp.add.filter((x) => x.kind === 'on-branch');
  const tags = Object.entries(lp.cycles || {}).map(([b, t]) => `${b} since ${t || '(no previous release tag)'}`).join(', ');
  const msg = `Release labels implied by the decisions:\n  add: ${dec.length} (${list(dec)})\n  remove: ${lp.remove.length} (${list(lp.remove)})\n`
    + `Master PRs already on a branch (cherry-picked or through a branch-specific PR) with missing labels:\n  add: ${onb.length} (${list(onb)})\n  release labels only for changes that reached the branch after its previous release: ${tags}\n\n`
    + 'OK applies the additions on GitHub. Removals are applied only if you confirm them next.';
  if (!lp.add.length && !lp.remove.length) { toast('Labels already match the decisions and the branches'); return; }
  if (!confirm(msg)) return;
  const removals = lp.remove.length ? confirm(`Also remove ${lp.remove.length} release label(s) from PRs decided "skip"?`) : false;
  act('apply-labels', null, { removals });
}

// ---------- tabs ----------
function setTab(t) {
  const planTab = (x) => x === 'plan' || x === 'all';
  if (planTab(S.tab) && !planTab(t) && !leaveDrafts(draftsWhere((d) => d.scope === 'plan'), 'Leaving the plan')) return;
  if (t === 'report') S.report = null; S.tab = t; try { localStorage.setItem('bpt-tab', t); } catch {} renderTabs(); refresh(); }
function renderTabs() {
  const s = S.summary;
  const started = s.lanes.filter((l) => l.phase !== 'not-started');
  const tabs = [['plan', 'Plan review'], ['all', 'All items'], ...started.map((l) => [`picks:${l.branch}`, `Picks ${l.branch}`]), ...(started.length ? [['report', 'Report']] : []), ['activity', 'Activity'], ['jobs', 'Jobs']];
  if (!tabs.find(([k]) => k === S.tab)) S.tab = 'plan';
  $('#tabs').replaceChildren(...tabs.map(([k, label]) => h('button', { class: S.tab === k ? 'on' : '', onclick: () => setTab(k) }, label)));
  if (S.tab === 'plan' || S.tab === 'all') renderPlan();
  else if (S.tab.startsWith('picks:')) renderPicks(S.tab.slice(6));
  else if (S.tab === 'activity') renderActivity();
  else if (S.tab === 'report') renderReport();
  else renderJobs();
}

// ---------- backport report ----------
const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
/** The Markdown the report uses: headings, paragraphs, lists, tables, **bold**, _em_, `code`, [links](url). */
function mdInline(s) {
  return escHtml(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/(^|\W)_([^_]+)_(?=\W|$)/g, '$1<i>$2</i>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/(^|[\s(])(https:\/\/github\.com\/[^\s)<]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
}
function mdToHtml(md) {
  const out = []; const lines = String(md).split('\n'); let i = 0;
  const cells = (l) => l.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => mdInline(c.trim().replace(/\\\|/g, '|')));
  while (i < lines.length) {
    const l = lines[i];
    const hm = l.match(/^(#{1,4}) (.*)$/);
    if (hm) { out.push(`<h${hm[1].length + 1}>${mdInline(hm[2])}</h${hm[1].length + 1}>`); i++; continue; }
    if (l.startsWith('|')) {
      const rows = []; while (i < lines.length && lines[i].startsWith('|')) rows.push(lines[i++]);
      const body = rows.filter((r, k) => k !== 1 || !/^\|[\s|:-]+\|$/.test(r));
      out.push(`<table><thead><tr>${cells(body[0]).map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${body.slice(1).map((r) => `<tr>${cells(r).map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    if (/^- /.test(l)) { const it = []; while (i < lines.length && /^- /.test(lines[i])) it.push(lines[i++].slice(2)); out.push(`<ul>${it.map((x) => `<li>${mdInline(x)}</li>`).join('')}</ul>`); continue; }
    if (!l.trim()) { i++; continue; }
    const para = []; while (i < lines.length && lines[i].trim() && !/^(#{1,4} |- |\|)/.test(lines[i])) para.push(lines[i++]);
    out.push(`<p>${mdInline(para.join(' '))}</p>`);
  }
  return out.join('\n');
}
async function renderReport() {
  const lanes = S.summary.lanes.filter((l) => l.phase !== 'not-started');
  if (!lanes.find((l) => l.branch === S.reportBranch)) S.reportBranch = lanes[0]?.branch;
  const b = S.reportBranch; const body = $('#tabBody');
  const cached = S.report?.branch === b ? S.report.markdown : null;
  // Every request generates the report from the current state: the tab when opened or refreshed, the download, VS Code, the gist.
  const download = async () => {
    try {
      const md = (await api(`sessions/${S.sid}/lanes/${encodeURIComponent(b)}/report`)).markdown; S.report = { branch: b, markdown: md };
      const a = h('a', { href: URL.createObjectURL(new Blob([md], { type: 'text/markdown' })), download: `${S.sid}-${b}-backports.md` }); document.body.append(a); a.click(); a.remove(); renderReport();
    } catch (e) { toast(e.message, true); }
  };
  const gist = async () => {
    if (!confirm(`Create a secret GitHub gist of the ${b} backport report with your gh login? Anyone with the link can read a secret gist.`)) return;
    try { const r = await api(`sessions/${S.sid}/action`, { action: 'report-gist', branch: b }); S.gistUrl = r.url; toast(`Gist created: ${r.url}`); renderReport(); } catch (e) { toast(e.message, true); }
  };
  body.replaceChildren(h('div', { class: 'filters' },
    ...lanes.map((l) => h('button', { class: l.branch === b ? 'primary' : '', onclick: () => { S.reportBranch = l.branch; S.report = null; renderReport(); } }, l.branch)),
    h('span', { class: 'grow' }),
    h('button', { onclick: () => { S.report = null; renderReport(); } }, 'Refresh'),
    h('button', { onclick: download }, 'Download .md'),
    h('button', { onclick: () => act('report-open', b) }, 'Open in VS Code'),
    h('button', { onclick: gist }, 'Create secret gist'),
    S.gistUrl ? h('span', { class: 'small' }, h('a', { href: S.gistUrl, target: '_blank', rel: 'noopener' }, S.gistUrl), copyBtn(S.gistUrl, 'gist URL')) : null),
  cached ? h('article', { class: 'report', html: mdToHtml(cached) }) : h('p', { class: 'muted' }, 'Loading…'));
  if (!cached) {
    try { S.report = { branch: b, markdown: (await api(`sessions/${S.sid}/lanes/${encodeURIComponent(b)}/report`)).markdown }; if (S.tab === 'report') renderReport(); }
    catch (e) { toast(e.message, true); }
  }
}

// ---------- plan ----------
const DECISIONS = ['undecided', 'backport', 'skip', 'defer'];
// Open dependency hints that matter: the dependency is not on the branch and not already decided "backport".
function liveDeps(it) {
  const byPr = S.planIndex || (S.planIndex = new Map(S.plan.items.map((x) => [x.pr, x])));
  return it.deps.filter((d) => {
    if (d.status !== 'open') return false;
    const dep = byPr.get(d.depends_on); if (!dep) return true;
    const branches = d.branch ? [d.branch] : Object.keys(dep.targets);
    return branches.some((b) => { const t = dep.targets[b]; const mine = it.targets[b]; return mine && !mine.on_branch && (mine.decision === 'backport' || (mine.decision === 'undecided' && ['pick', 'maybe'].includes(mine.verdict))) && (!t || (!t.on_branch && t.decision !== 'backport')); });
  });
}
function visible(it, lanes) {
  const f = S.filter; const ts = lanes.map((l) => it.targets[l.branch]).filter(Boolean);
  if (f.q) { const q = f.q.toLowerCase(); if (!(`#${it.pr} ${it.title} @${it.author || ''}`.toLowerCase().includes(q) || (it.assessment?.impact || '').toLowerCase().includes(q))) return false; }
  if (f.kind !== 'all' && it.kind !== f.kind) return false;
  if (f.show === 'actionable' && (it.excluded || ts.every((t) => t.on_branch))) return false;
  if (f.show === 'excluded' && !it.excluded) return false;
  if (f.show === 'equivalent' && !ts.some((t) => t.on_branch === 2 || t.equiv?.rejected)) return false;
  if (f.show === 'new' && it.round !== S.summary.config.round) return false;
  if (f.show === 'deps' && !liveDeps(it).length) return false;
  const tsel = f.branch ? [it.targets[f.branch]].filter(Boolean) : ts;
  if (f.verdict !== 'any' && !tsel.some((t) => (t.verdict || 'untriaged') === f.verdict)) return false;
  if (f.decision === 'changed') { if (!tsel.some((t) => !t.on_branch && t.recommendation && t.decision !== t.recommendation)) return false; }
  else if (f.decision !== 'any' && !tsel.some((t) => t.decision === f.decision && !t.on_branch)) return false;
  const val = it.assessment?.value || 'none';
  if (f.value !== 'any' && val !== f.value) return false;
  return true;
}
async function decide(items) {
  try {
    const { changed } = await api(`sessions/${S.sid}/decision`, { items });
    const map = new Map(changed.map((x) => [`${x.pr}|${x.branch}`, x.decision]));
    for (const it of S.plan.items) for (const b of Object.keys(it.targets)) { const k = `${it.pr}|${b}`; if (map.has(k) && it.targets[b]) { it.targets[b].decision = map.get(k); it.targets[b].decision_source = 'user'; } }
    const via = changed.filter((c) => c.viaGroup);
    if (via.length) toast(`Group changed together: ${via.map((c) => `#${c.pr}`).join(', ')} → ${via[0].decision} on ${via[0].branch}`);
    renderPlan(); refresh();
  } catch (e) { toast(e.message, true); }
}
async function setValue(pr, value, note) {
  try { await api(`sessions/${S.sid}/value`, { pr, value, note }); const it = S.plan.items.find((x) => x.pr === pr); it.assessment = { ...(it.assessment || {}), value, valueSource: 'user', ...(note !== undefined ? { valueNote: note } : {}) }; toast('Value saved'); renderPlan(); return true; }
  catch (e) { toast(e.message, true); return false; }
}
const VALUES = ['high', 'medium', 'low'];
const valueCls = (v) => (v === 'high' ? 'pick' : v === 'medium' ? 'maybe' : '');
async function review(prs, reviewed = true) {
  if (reviewed && S.tab === 'plan' && !leaveDrafts(draftsWhere((d) => d.scope === 'plan' && prs.includes(d.pr)), `Accepting ${prs.length > 1 ? `${prs.length} PRs` : `#${prs[0]}`} (it leaves the review list)`)) return;
  try {
    const r = await api(`sessions/${S.sid}/review`, { prs, reviewed });
    const set = new Set(r.prs);
    for (const it of S.plan.items) if (set.has(it.pr)) {
      it.reviewed_at = reviewed ? new Date().toISOString() : null;
      if (reviewed) for (const t of Object.values(it.targets)) if (t && !t.on_branch) t.decision_source = 'user';
    }
    toast(`${reviewed ? 'Accepted' : 'Back in review'}: ${r.prs.map((p) => `#${p}`).join(', ')}`);
    renderPlan(); refresh();
  } catch (e) { toast(e.message, true); }
}
function decisionSummary(it, lanes) {
  return lanes.map((l) => { const t = it.targets[l.branch]; return !t ? '' : t.on_branch ? `${l.branch}: on branch` : `${l.branch}: ${t.decision}`; }).filter(Boolean).join(', ');
}
function planRow(it, lanes, mode, inGroup) {
  const a = it.assessment || {};
  const openDeps = liveDeps(it);
  const reviewCell = inGroup ? h('td', { class: 'small muted' }, it.reviewed_at ? chip('reviewed', 'done') : 'with group')
    : it.reviewed_at
      ? h('td', {}, h('div', { class: 'cell2' }, chip('reviewed', 'done'), h('button', { class: 'ghost small', onclick: (e) => { e.stopPropagation(); review([it.pr], false); } }, 'Undo')))
      : h('td', {}, h('button', { class: 'primary small', title: `Accept: ${decisionSummary(it, lanes)}`, onclick: (e) => { e.stopPropagation(); review([it.pr]); } }, '✓ Accept'));
  const tr = h('tr', { class: `row${inGroup ? ' inGroup' : ''}${it.reviewed_at ? ' reviewed' : ''}`, onclick: () => {
    if (S.open.has(it.pr)) { if (!leaveDrafts(draftsWhere((d) => d.scope === 'plan' && d.pr === it.pr), `Closing #${it.pr}`)) return; S.open.delete(it.pr); } else S.open.add(it.pr);
    renderPlan(); } },
    h('td', { class: 'title' }, prLink(it.pr), ' ', it.round === S.summary.config.round && S.summary.config.round > 1 ? chip('new', 'new') : null, ' ', strip(it.title),
      it.author ? h('span', { class: 'author small muted', title: `Author: ${it.author}` }, ' @', it.author) : null,
      it.kind === 'flaky' ? h('span', {}, ' ', chip('flaky', '')) : null,
      it.stats?.pulledIn?.length ? h('span', { title: `Merged before the plan's first PR; added because ${it.stats.pulledIn.map((x) => `#${x}`).join(', ')} depend(s) on it` }, ' ', chip(`dependency of ${it.stats.pulledIn.map((x) => `#${x}`).join(', ')}`, 'maybe')) : null,
      it.stats?.labelledIn?.length ? h('span', { title: `Merged before the plan's first PR; added because it is labelled ${it.stats.labelledIn.join(', ')}` }, ' ', chip(`labelled ${it.stats.labelledIn.map((x) => x.replace('release/', '')).join(', ')}`, 'maybe'))
        : it.stats?.releaseLabels?.length ? h('span', { title: `Labelled ${it.stats.releaseLabels.join(', ')}: evaluated even if the pre-filter would leave it out` }, ' ', chip(it.stats.releaseLabels.map((x) => x.replace('release/', '')).join(', '), '')) : null,
      it.comment ? h('span', { title: it.comment }, ' ', commentChip(it)) : null,
      it.excluded ? h('div', { class: 'small muted' }, `excluded: ${it.excluded}`) : null,
      a.impact ? h('div', { class: 'small muted' }, a.impact) : null),
    h('td', { class: 'value' }, h('div', { class: 'cell2' },
      h('select', { class: `val ${valueCls(a.value)}`, title: a.valueSource === 'user' ? 'Set by you' : 'From triage; change it if you know better', onclick: (e) => e.stopPropagation(), onchange: (e) => setValue(it.pr, e.target.value || null) },
        h('option', { value: '', selected: !a.value }, '–'), ...VALUES.map((v) => h('option', { value: v, selected: a.value === v }, v))),
      a.valueNote ? h('span', { class: 'small muted' }, a.valueNote) : null,
      a.valueSource === 'user' ? h('span', { class: 'small muted' }, 'set by you') : null)),
    h('td', {}, h('div', { class: 'cell2' }, a.severity ? chip(a.severity, a.severity === 'high' ? 'conflict' : a.severity === 'medium' ? 'maybe' : '') : '', a.risk ? h('span', { class: 'small muted' }, `risk ${a.risk}`) : '')),
    ...lanes.map((l) => {
      const t = it.targets[l.branch];
      if (!t) return h('td', {}, '–');
      if (t.on_branch === 2) return h('td', {}, equivCell(it, l.branch, t));
      if (t.on_branch) return h('td', {}, chip('on branch', 'done'));
      return h('td', {}, h('div', { class: 'cell2' },
        h('span', {}, chip(t.verdict || 'untriaged', t.verdict), ' ', t.dryrun ? chip(t.dryrun.state === 'tests' ? 'tests conflict' : t.dryrun.state === 'main' ? 'main conflict' : t.dryrun.state, t.dryrun.state) : null),
        h('select', { class: `dec ${t.decision}`, onclick: (e) => e.stopPropagation(), onchange: (e) => decide([{ pr: it.pr, branch: l.branch, decision: e.target.value }]) },
          DECISIONS.map((d) => h('option', { value: d, selected: t.decision === d }, `${d}${d === t.recommendation ? ' (recommended)' : ''}`))),
        t.decision_source === 'user'
          ? h('span', { class: 'small' }, chip(it.reviewed_at ? 'accepted' : 'your decision', 'backport'), t.recommendation && t.recommendation !== t.decision ? h('span', { class: 'muted' }, ` · recommended ${t.recommendation}`) : null)
          : t.recommendation ? h('span', { class: 'small muted' }, 'recommended') : null,
        t.lean ? h('span', { class: 'small muted' }, `lean: ${t.lean}`) : null,
        t.equiv?.rejected ? h('span', { class: 'small muted' }, 'not the same as ', t.equiv.branchPr ? prLink(t.equiv.branchPr) : short(t.equiv.commit), ' ',
          h('a', { href: '#', onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); setEquiv(it.pr, l.branch, false); } }, 'undo')) : null));
    }),
    h('td', {}, openDeps.length ? chip(`${openDeps.length} open`, 'blocked') : it.deps.length ? h('span', { class: 'small muted' }, `${it.deps.length}`) : ''),
    reviewCell);
  const out = [tr];
  if (S.open.has(it.pr)) out.push(h('tr', { class: `detail${inGroup ? ' inGroup' : ''}` }, h('td', { colspan: 5 + lanes.length }, planDetail(it, lanes))));
  return out;
}
function groupHead(members, lanes, mode) {
  const mixed = lanes.filter((l) => new Set(members.map((m) => m.targets[l.branch]).filter((t) => t && !t.on_branch).map((t) => t.decision)).size > 1);
  const allReviewed = members.every((m) => m.reviewed_at);
  return h('tr', { class: 'groupHead' }, h('td', { colspan: 5 + lanes.length },
    h('div', { class: 'groupBar' },
      h('b', {}, `Dependency group of ${members.length}`), ' ', ...members.map((m) => h('span', {}, prLink(m.pr), ' ')),
      mixed.length ? chip(`decisions differ on ${mixed.map((l) => l.branch).join(', ')}`, 'conflict') : chip('decisions agree', 'done'),
      h('span', { class: 'small muted' }, 'Accepted together; each PR keeps its own decision. Dismiss a dependency in a row\'s details to split the group.'),
      h('span', { class: 'grow' }),
      allReviewed
        ? h('span', {}, chip('reviewed', 'done'), ' ', h('button', { class: 'ghost small', onclick: () => review(members.map((m) => m.pr), false) }, 'Undo'))
        : h('button', { class: 'primary', title: 'Accept every member\'s decisions', onclick: () => {
          if (mixed.length && !confirm(`The decisions in this group differ:\n\n${members.map((m) => `#${m.pr}: ${decisionSummary(m, lanes)}`).join('\n')}\n\nAccept them as they are?`)) return;
          review(members.map((m) => m.pr));
        } }, `✓ Accept group (${members.length})`))));
}
// One search box for the life of the page: re-renders (typing, the periodic refresh) reuse it, so the text being
// typed is never reset, and focus and the caret come back after the filter bar is rebuilt.
let searchEl = null;
function searchBox(f) {
  if (!searchEl) {
    searchEl = h('input', { type: 'search', placeholder: 'Search PR, title, impact', value: f.q,
      oninput: (e) => { clearTimeout(searchBox.t); searchBox.t = setTimeout(() => { if (f.q !== e.target.value) { f.q = e.target.value; renderPlan(); } }, 400); } });
  }
  return searchEl;
}

function renderPlan() {
  const typing = searchEl && document.activeElement === searchEl ? [searchEl.selectionStart, searchEl.selectionEnd] : null;
  try { renderPlanBody(); } finally {
    if (typing && searchEl.isConnected && document.activeElement !== searchEl) { searchEl.focus({ preventScroll: true }); searchEl.setSelectionRange(...typing); }
  }
}

function renderPlanBody() {
  const body = $('#tabBody');
  if (!S.plan) { body.replaceChildren(h('p', { class: 'muted' }, 'Loading plan…')); return; }
  const mode = S.tab === 'all' ? 'all' : 'review';
  const { lanes, items } = S.plan; const f = S.filter;
  const byPr = new Map(items.map((x) => [x.pr, x]));
  const rank = { high: 0, medium: 1, low: 2 };
  const pool = mode === 'all' ? items : items.filter((it) => !it.reviewed_at);
  const rows = pool.filter((it) => visible(it, lanes));
  if (f.sort === 'value') rows.sort((a, b) => (rank[a.assessment?.value] ?? 3) - (rank[b.assessment?.value] ?? 3) || a.master_order - b.master_order);
  if (f.sort === 'severity') rows.sort((a, b) => (rank[a.assessment?.severity] ?? 3) - (rank[b.assessment?.severity] ?? 3) || a.master_order - b.master_order);
  // Dependency groups stay together, at the position of their first matching member.
  const blocks = []; const placed = new Set();
  for (const it of rows) {
    if (placed.has(it.pr)) continue;
    if (it.group?.length > 1) {
      const members = it.group.map((p) => byPr.get(p)).filter((m) => m && (mode === 'all' || !m.reviewed_at));
      members.forEach((m) => placed.add(m.pr));
      blocks.push({ members });
    } else { placed.add(it.pr); blocks.push({ one: it }); }
  }
  const shownPrs = blocks.flatMap((b) => (b.members || [b.one]).map((m) => m.pr));
  const sel = (key, opts) => h('select', { onchange: (e) => { f[key] = e.target.value === '' ? null : e.target.value; renderPlan(); } }, opts.map(([v, l]) => h('option', { value: v ?? '', selected: (f[key] ?? '') === (v ?? '') }, l)));
  const rv = S.summary.review || {};
  const filters = h('div', { class: 'filters' },
    searchBox(f),
    sel('show', [['actionable', 'Not on branch, in scope'], ['new', 'New this round'], ['deps', 'Open dependency hints'], ['equivalent', 'On branch via another PR'], ['excluded', 'Excluded by pre-filter'], ['all', 'Everything']]),
    sel('kind', [['all', 'Code + flaky'], ['code', 'Code fixes'], ['flaky', 'Flaky-test fixes']]),
    sel('branch', [[null, 'Any branch'], ...lanes.map((l) => [l.branch, l.branch])]),
    sel('verdict', [['any', 'Any verdict'], ['pick', 'pick'], ['maybe', 'maybe'], ['skip', 'skip'], ['already', 'already'], ['untriaged', 'untriaged']]),
    sel('decision', [['any', 'Any decision'], ...DECISIONS.map((d) => [d, d]), ['changed', 'Differs from recommendation']]),
    sel('value', [['any', 'Any value'], ...VALUES.map((v) => [v, `value ${v}`]), ['none', 'value not assessed']]),
    sel('sort', [['order', 'Master order'], ['value', 'Value first'], ['severity', 'Severity first']]),
    h('span', { class: 'muted small' }, `${shownPrs.length} shown · ${blocks.filter((b) => b.members).length} groups · ${rv.reviewed || 0} of ${rv.total || 0} reviewed`),
    h('span', { class: 'grow' }),
    mode === 'review' && shownPrs.length ? h('button', { onclick: () => { if (confirm(`Accept the current decisions of all ${shownPrs.length} shown PRs (groups included) and remove them from the review list?`)) review(shownPrs); } }, `✓ Accept all shown (${shownPrs.length})`) : null,
    ...lanes.map((l) => h('select', { title: `Set the decision for every shown row on ${l.branch}`, onchange: (e) => { const d = e.target.value; e.target.value = ''; if (!d) return;
      const list = shownPrs.map((p) => byPr.get(p)).filter((it) => it.targets[l.branch] && !it.targets[l.branch].on_branch).map((it) => ({ pr: it.pr, branch: l.branch, decision: d }));
      if (confirm(`Set ${list.length} shown PRs to "${d}" on ${l.branch}?`)) decide(list); } },
    h('option', { value: '' }, `Bulk ${l.branch}…`), ...DECISIONS.map((d) => h('option', { value: d }, d)))));
  const head = h('tr', {}, h('th', {}, 'PR'), h('th', {}, 'Value for users'), h('th', {}, 'Sev / risk'), ...lanes.map((l) => h('th', {}, `${l.branch} decision`)), h('th', {}, 'Deps'), h('th', {}, mode === 'all' ? 'Review' : 'Accept'));
  const tbody = h('tbody');
  let n = 0;
  for (const b of blocks) {
    if (n > 600) break;
    if (b.members) {
      tbody.append(groupHead(b.members, lanes, mode));
      let last = null;
      for (const m of b.members) { const trs = planRow(m, lanes, mode, true); tbody.append(...trs); last = trs.at(-1); n++; }
      last?.classList.add('groupEnd'); // closes the group's frame, below an open details row too
    }
    else { tbody.append(...planRow(b.one, lanes, mode, false)); n++; }
  }
  const empty = !blocks.length ? h('p', { class: 'muted' }, mode === 'review' ? 'Nothing left to review with these filters. "All items" shows the reviewed ones.' : 'No rows match the filters.') : null;
  body.replaceChildren(filters, h('table', {}, h('thead', {}, head), tbody), empty, n > 600 ? h('p', { class: 'muted' }, 'Showing the first 600 rows; narrow the filter.') : '');
}
const VIA = { 'patch-id': 'identical diff', reference: 'branch PR references it', title: 'same title', upgrade: 'newer upgrade on the branch', label: 'cherry-picked label' };
function equivCell(it, branch, t) {
  const e = t.equiv || {};
  return h('div', { class: 'cell2' },
    h('span', {}, chip('on branch (equivalent)', 'done')),
    h('span', { class: 'small' }, e.branchPr ? prLink(e.branchPr) : null, e.commit ? h('span', { class: 'mono' }, ` ${short(e.commit)}`) : null),
    h('span', { class: 'small muted', title: e.subject || '' }, `${VIA[e.via] || e.via}${e.detail && e.via === 'upgrade' ? `: ${e.detail}` : ''}`),
    h('button', { class: 'ghost small', onclick: (ev) => { ev.stopPropagation(); setEquiv(it.pr, branch, true); }, title: 'The branch commit is a different change; plan this PR for the branch' }, 'Not the same'));
}
async function setEquiv(pr, branch, rejected) {
  try { await api(`sessions/${S.sid}/equiv`, { pr, branch, rejected }); toast(rejected ? `#${pr} back in the plan for ${branch}` : `#${pr} treated as on ${branch}`); S.plan = null; refresh(true); }
  catch (e) { toast(e.message, true); }
}
function commentChip(it) {
  const st = it.comment_state?.status || 'pending';
  return st === 'posted' ? chip('comment posted', 'done') : st === 'failed' ? chip('comment failed', 'failed') : chip('comment queued', 'blocked');
}
function commentEditor(it) {
  const st = it.comment_state || {};
  if (st.status === 'posted') {
    return h('div', { class: 'comment small' }, h('b', {}, 'Comment posted '), st.url ? h('a', { href: st.url, target: '_blank', rel: 'noopener' }, 'on GitHub') : null, h('div', { class: 'muted' }, it.comment));
  }
  const id = `cm-${it.pr}`;
  const save = async (text) => { try { await api(`sessions/${S.sid}/comment`, { pr: it.pr, text }); draftSaved($(`#${id}`)); it.comment = text.trim() || null; it.comment_state = it.comment ? { status: 'pending' } : null; toast(it.comment ? 'Comment queued' : 'Comment removed'); renderPlan(); refresh(); } catch (e) { toast(e.message, true); } };
  return h('div', { class: 'comment', onclick: (e) => e.stopPropagation() },
    h('div', { class: 'small' }, h('b', {}, 'Comment to post on this PR'), h('span', { class: 'muted' }, ' — posted from your gh account after every branch is pushed and green'),
      st.status === 'failed' ? h('span', {}, ' ', chip('failed', 'failed'), ` ${st.error || ''}`) : null),
    h('textarea', { id, rows: 3, draft: draft(`comment:${it.pr}`, `Comment for #${it.pr}`, 'plan', it.pr), placeholder: 'e.g. This PR would need to be separately backported to branch-4.2 & branch-4.0 since the fix depends on #27039.' }, it.comment || ''),
    h('div', { class: 'laneButtons' },
      h('button', { onclick: async () => { const r = await api(`sessions/${S.sid}/comment`, { pr: it.pr, template: 'separate-backport' }); const ta = $(`#${id}`); ta.value = r.text + (ta.value ? `\n\n${ta.value}` : ''); ta.dispatchEvent(new Event('input', { bubbles: true })); ta.focus(); } }, 'Insert "needs a separate backport"'),
      h('button', { class: 'primary', onclick: () => save($(`#${id}`).value) }, it.comment ? 'Update comment' : 'Queue comment'),
      it.comment ? h('button', { class: 'ghost', onclick: () => save('') }, 'Remove') : null));
}
function planDetail(it, lanes) {
  const a = it.assessment || {};
  const kv = (k, v) => v ? [h('div', { class: 'muted small' }, k), h('div', {}, v)] : [];
  const depRow = (d) => h('div', { class: 'dep small' }, chip(d.status, d.status === 'open' ? 'blocked' : d.status === 'accepted' ? 'backport' : 'skip'),
    'needs ', prLink(d.depends_on), ` ${d.branch || 'all branches'} · ${d.source}${d.phase === 'backport' ? ' (found while backporting)' : ''} · ${d.detail || ''}`,
    d.status !== 'accepted' ? h('button', { onclick: () => setDep(d.id, 'accepted'), title: 'Add the dependency to the batch' }, 'Accept') : null,
    d.status !== 'dismissed' ? h('button', { class: 'ghost', onclick: () => setDep(d.id, 'dismissed') }, 'Dismiss') : null);
  return h('div', {},
    h('div', { class: 'grid2' }, ...kv('Impact', a.impact), h('div', { class: 'muted small' }, 'Value note'),
      h('div', {}, h('input', { value: a.valueNote || '', size: 90, placeholder: 'Who benefits and how', draft: draft(`valueNote:${it.pr}`, `Value note of #${it.pr}`, 'plan', it.pr), onclick: (e) => e.stopPropagation(), onchange: (e) => autosave(e.target, (v) => setValue(it.pr, a.value || null, v)) })), ...kv('Risk note', a.riskNote), ...kv('Reason', a.reason), ...kv('Labels', it.labels.join(', ')),
      ...kv('Change', `${it.stats.files} files, ${it.stats.main} main Java, +${it.stats.add} −${it.stats.del} · ${short(it.sha)} · merged ${when(it.merged_at)}`),
      ...lanes.flatMap((l) => { const t = it.targets[l.branch]; if (!t || t.on_branch) return [];
        return kv(l.branch, h('div', {}, t.evidence ? h('div', {}, `Bug: ${t.bug || '?'} — ${t.evidence}`) : null, t.adapt ? h('div', {}, `Adapt: ${t.adapt}`) : null,
          t.dryrun?.conflicts?.length ? h('div', { class: 'small' }, `Dry run on ${t.dryrun.head}: ${t.dryrun.conflicts.map((c) => `${c.file}${c.test ? ' (test)' : ''} ${c.hunks}h`).join(', ')}`) : null,
          h('div', {}, h('input', { value: t.note || '', placeholder: 'Port note', size: 70, draft: draft(`note:${it.pr}:${l.branch}`, `Port note of #${it.pr} for ${l.branch}`, 'plan', it.pr), onclick: (e) => e.stopPropagation(),
            onchange: (e) => autosave(e.target, (note) => api(`sessions/${S.sid}/note`, { pr: it.pr, branch: l.branch, note }).then(() => { t.note = note; toast('Note saved'); return true; }, (err) => { toast(err.message, true); return false; })) })),
          t.decision_note ? h('div', { class: 'small muted' }, t.decision_note) : null)); })),
    commentEditor(it),
    h('div', { class: 'deps' }, ...it.deps.map(depRow),
      h('div', { class: 'dep small' }, 'Add dependency: #', h('input', { size: 7, id: `dep-${it.pr}`, draft: draft(`dep:${it.pr}`, `Dependency to add to #${it.pr}`, 'plan', it.pr), onclick: (e) => e.stopPropagation() }),
        h('button', { onclick: async (e) => { e.stopPropagation(); const field = $(`#dep-${it.pr}`); const v = Number(field.value.replace(/^#/, '')); if (!v) return; try { depToast(await api(`sessions/${S.sid}/deps`, { pr: it.pr, dependsOn: v }), `Dependency #${it.pr} → #${v} added`); field.value = ''; draftSaved(field); } catch (err) { toast(err.message, true); } S.plan = null; refresh(true); } }, 'Add'),
        h('span', { class: 'grow' }),
        h('button', { class: 'ghost', onclick: (e) => { e.stopPropagation(); api(`sessions/${S.sid}/include`, { pr: it.pr, include: !!it.excluded }).then(() => { S.plan = null; refresh(true); }); } }, it.excluded ? 'Include in scope' : 'Exclude from scope'))));
}
// Says when a dependency brought a PR from before the plan's range into the plan, or names one not found on master.
function depToast(r, msg) {
  const extra = [r?.pulledIn?.length ? `${r.pulledIn.map((x) => `#${x}`).join(', ')} added to the plan (merged before its range)` : '',
    r?.notOnMaster?.length ? `${r.notOnMaster.map((x) => `#${x}`).join(', ')} is not a merged PR on master` : ''].filter(Boolean);
  toast(extra.length ? `${msg}; ${extra.join('; ')}` : msg, !!r?.notOnMaster?.length);
}
async function setDep(id, status) { try { depToast(await api(`sessions/${S.sid}/deps`, { id, status }), `Dependency ${status}`); S.plan = null; await refresh(true); } catch (e) { toast(e.message, true); } }

// ---------- picks ----------
function renderPicks(branch) {
  const d = S.lanePicks[branch]; const body = $('#tabBody');
  if (!d) { body.replaceChildren(h('p', { class: 'muted' }, 'Loading…')); return; }
  const pushed = ['final-ci', 'final-ci-failed', 'done'].includes(d.phase);
  const titles = new Map((S.plan?.items || []).map((it) => [it.pr, it.title]));
  const rows = d.picks.map((p, i) => {
    const det = p.detail || {};
    const extra = [];
    if (det.conflicts?.length) extra.push(h('div', { class: 'small' }, `Conflicts: ${det.conflicts.join(', ')}`));
    if (det.conflictDeps?.length) extra.push(h('div', { class: 'small' }, 'Missing master commits that also touch these files: ', ...det.conflictDeps.map((c) => h('span', {}, prLink(c.depends_on), ` (${c.decision}) `))));
    if (det.unmet?.length) extra.push(h('div', { class: 'small' }, 'Blocked on: ', ...det.unmet.map((u) => h('span', {}, prLink(u.depends_on), ` ${u.source}: ${u.detail || ''} `))));
    if (det.newDeps?.length) extra.push(h('div', { class: 'small' }, 'Found while backporting: ', ...det.newDeps.map((u) => h('span', {}, prLink(u.depends_on), ` ${u.detail} `))));
    if (det.warnings?.length) extra.push(h('div', { class: 'small muted' }, det.warnings.join('; ')));
    if (det.reason) extra.push(h('div', { class: 'small muted' }, `${det.dropped ? 'Dropped' : 'Skipped'}: ${det.reason}`));
    if (det.replay && p.status === 'pending') extra.push(h('div', { class: 'small muted' }, `Re-applied from the lane's earlier commit ${short(p.source_sha)}${det.extras?.length ? ` with ${det.extras.length} fixup(s)` : ''}`));
    if (det.validation) extra.push(h('div', { class: 'small muted' }, `Resolved; validated with ${det.validation.tests.join(', ').replaceAll('+', '+\u200b')}: ${det.validation.result}`));
    else if (det.resolvedAt) extra.push(h('div', { class: 'small muted' }, 'Resolved without reported tests'));
    if (det.outOfOrder) extra.push(h('div', { class: 'small muted' }, `Out of master order: ${det.outOfOrder}`));
    if (det.check && !det.check.ok) extra.push(h('pre', { class: 'check' }, det.check.output));
    const bc = det.build;
    if (bc) extra.push(h('div', { class: 'small muted' }, bc.skipped ? `Build check skipped: ${bc.skipped}`
      : `Build check ${bc.ok ? 'passed' : bc.accepted ? `failed, accepted: ${bc.accepted}` : `failed (${bc.stage})`}: ${bc.modules.join(', ')}${bc.tests ? `; tests ${bc.tests.replaceAll('+', '+\u200b')}` : '; no changed tests'}`));
    if (bc && !bc.ok && !bc.accepted) extra.push(h('pre', { class: 'check' }, bc.output));
    const B = [];
    const b = (label, action, args, opts = {}) => B.push(h('button', { class: opts.cls, onclick: () => act(action, branch, args, opts.confirm) }, label));
    // A job already working on this pick (a resolver, queued, running or waiting for an answer).
    const job = (S.summary?.activeJobs || []).find((j) => j.branch === branch && j.args?.pr === p.pr);
    const stop = job ? `\n\nThis cancels ${job.type} job ${job.id} (${job.status}) first${job.status === 'running' ? ' and discards its uncommitted changes' : ''}.` : '';
    if (job) B.push(h('span', { class: 'small' }, chip(job.status, job.status), ` ${job.type} job ${job.id} `, h('a', { href: '#', onclick: (e) => { e.preventDefault(); openLog(job.id); } }, 'log')));
    if (['conflict', 'needs-fix'].includes(p.status) && !job) { b('Resolve with Claude', 'resolve', { pr: p.pr }, { cls: 'primary' }); b('I resolved it', 'resolved', { pr: p.pr }); }
    if (p.status === 'blocked') { b('Re-check', 'unblock', { pr: p.pr }); }
    if (['pending', 'conflict', 'blocked'].includes(p.status)) b('Skip', 'skip', { pr: p.pr, reason: '' }, { cls: 'ghost', confirm: `Skip #${p.pr} on ${branch}? Its decision becomes "skip".${stop}` });
    if (['picked', 'needs-fix'].includes(p.status) && !pushed) B.push(h('button', { class: 'ghost danger', onclick: () => {
      const reason = prompt(`Drop #${p.pr} from ${branch}? Its decision becomes "skip".${stop}\n\nThe lane is rebuilt from its commit: later picks are re-applied from their lane commits (resolutions and fixups kept), then verified and tested again. A pushed test branch is replaced by a new one (next round).\n\nReason:`, '');
      if (reason !== null) act('drop', branch, { pr: p.pr, reason: reason || 'dropped from the UI' });
    } }, 'Drop'));
    if (p.status !== 'skipped' && !pushed) B.push(h('button', { class: 'ghost', onclick: () => {
      const dep = prompt(`#${p.pr} needs another PR first on ${branch}? PR number of the dependency (it is backported in master order; the lane is rebuilt if later commits are already in):`, '');
      if (!dep || !/^\d+$/.test(dep.trim())) return;
      const detail = prompt('Why (optional):', '') || undefined;
      act('add-dep', branch, { pr: p.pr, dep: Number(dep.trim()), detail });
    } }, 'Add dependency…'));
    if (p.picked_sha) B.unshift(h('button', { onclick: () => openCompare(branch, p.pr) }, 'Compare'));
    const rv = reviewOf(p);
    if (rv && rv.verdict !== 'ok') extra.push(h('div', { class: 'small' }, chip(rv.label, rv.cls), ' ', prose(rv.r.concerns || rv.r.summary)));
    return h('tr', { class: 'pickRow' }, h('td', { class: 'muted small' }, i + 1), h('td', {}, prLink(p.pr), ' ', strip(titles.get(p.pr) || ''), det.reused ? h('span', { class: 'small muted' }, ' (reused)') : null, ...extra),
      h('td', {}, chip(p.status, p.status)), h('td', {}, rv ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); openCompare(branch, p.pr); } }, chip(rv.label, rv.cls)) : h('span', { class: 'muted small' }, p.picked_sha ? 'not yet' : '')),
      h('td', { class: 'mono' }, short(p.picked_sha) || h('span', { class: 'muted' }, short(p.source_sha))), h('td', {}, h('div', { class: 'laneButtons' }, B)));
  });
  body.replaceChildren(h('div', { class: 'filters' }, h('span', { class: 'small muted' }, `Worktree ${d.worktree || '–'}`, d.worktree ? copyBtn(d.worktree, 'worktree path') : null, ` · local branch ${d.local_branch || '–'}`), h('span', { class: 'grow' }),
    h('button', { class: 'primary', onclick: () => openLaneCompare(branch), title: 'Every committed pick next to its master commit, hunk by hunk, with the intent rules' }, 'Compare all with master'),
    h('button', { onclick: () => act('sync', branch) }, 'Sync with plan decisions')),
  h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'PR'), h('th', {}, 'Status'), h('th', {}, 'Review'), h('th', {}, 'Commit'), h('th', {}, ''))), h('tbody', {}, rows)));
}

// ---------- diff review: the master commit and the backport side by side ----------
/** The review of a pick for its current commit: {r, verdict, label, cls}, or null. */
function reviewOf(p) {
  const r = p.detail?.review;
  if (!r || r.sha !== p.picked_sha) return null;
  const accepted = r.verdict === 'concern' && r.accepted;
  return { r, verdict: r.verdict, label: accepted ? 'concern accepted' : r.verdict, cls: accepted ? 'review-accepted' : `review-${r.verdict}` };
}
// ---------- hunk compare: each hunk of the pick next to master's; identical hunks hidden unless asked ----------
const KIND = { identical: 'identical', context: 'same change, other context', logging: 'same change, logging adapted (slog → slf4j)', imports: 'imports only (test)', modified: 'changed in the backport', 'master-only': 'not in the backport', 'backport-only': 'only in the backport' };
/** A hunk; in a changed one the lines far from a marked (differing) line fold into one clickable line. */
function hunkPre(hk) {
  const marks = new Set(hk.marks || []); const near = 3;
  const keep = (i) => !marks.size || [...marks].some((m) => Math.abs(m - i) <= near);
  const line = (l, i) => h('span', { class: `${l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : ''}${marks.has(i) ? ' mark' : ''}`, title: marks.has(i) ? 'not on the other side' : null }, l || ' ');
  const out = [h('span', { class: 'hunk' }, hk.header)];
  for (let i = 0; i < hk.lines.length;) {
    if (keep(i)) { out.push(line(hk.lines[i], i)); i++; continue; }
    let j = i; while (j < hk.lines.length && !keep(j)) j++;
    const hidden = hk.lines.slice(i, j).map((l, k) => line(l, i + k));
    if (hidden.length < 3) out.push(...hidden);
    else { const fold = h('span', { class: 'fold', title: 'Show these lines', onclick: () => fold.replaceWith(...hidden) }, `⋯ ${hidden.length} lines the same on both sides`); out.push(fold); }
    i = j;
  }
  return h('pre', {}, out);
}
const countsText = (c) => Object.entries(c || {}).filter(([, n]) => n).map(([k, n]) => `${n} ${KIND[k] || k}`).join(' · ') || 'no hunks';
const failing = (c) => (c.rules || []).filter((r) => r.level === 'fail' && !r.accepted);
const SAME = ['identical', 'context', 'logging', 'imports'];
const differs = (c) => (c.rules || []).length > 0 || Object.entries(c.counts || {}).some(([k, n]) => n && !SAME.includes(k));
function rulesList(c) {
  if (!c.rules?.length) return null;
  return h('ul', { class: 'rules' }, c.rules.map((r) => h('li', { class: r.accepted ? 'accepted' : r.level }, `${r.level === 'fail' ? 'fails' : 'check'} · ${r.rule}: `, r.message)));
}
/** The files of one compared pick, with the rows that are shown. */
function hunkFiles(c, branch) {
  return c.files.filter((f) => f.rows.length).map((f) => h('div', { class: `cmpFile ${!f.status.backport ? 'onlyMaster' : !f.status.master ? 'onlyBackport' : ''}` },
    h('div', { class: 'cmpHead' },
      c.onGitHub ? ghFileLink(`https://github.com/apache/pulsar/commit/${c.backportSha}`, f.path, f.path, `This file in the backport commit on GitHub (pushed with the ${branch} test branch)`)
        : ghFileLink(`https://github.com/apache/pulsar/pull/${c.pr}/files`, f.path, f.path, 'This file\'s diff in the PR on GitHub (the backport commit is not pushed yet)'),
      c.onGitHub ? ghFileLink(`https://github.com/apache/pulsar/pull/${c.pr}/files`, f.path, 'PR', 'This file\'s diff in the PR on GitHub', 'small') : null,
      c.masterSha ? ghFileLink(`https://github.com/apache/pulsar/commit/${c.masterSha}`, f.path, 'master', 'This file in the master commit on GitHub', 'small') : null,
      h('span', { class: 'muted' }, f.kind), h('span', { class: 'grow' }), h('span', { class: 'muted' }, countsText(f.counts))),
    f.rows.map((r) => h('div', { class: `cmpRow ${r.kind}` }, h('div', { class: 'cmpKind' }, KIND[r.kind], r.similarity != null ? ` (${Math.round(r.similarity * 100)}% of the changed lines shared)` : ''),
      h('div', { class: 'cmpCols' },
        h('div', { class: 'cmpCol' }, h('div', { class: 'cmpLabel' }, 'master'), r.master ? hunkPre(r.master) : h('div', { class: 'cmpNone' }, 'no such hunk')),
        h('div', { class: 'cmpCol' }, h('div', { class: 'cmpLabel' }, `backport (${branch})`), r.backport ? hunkPre(r.backport) : h('div', { class: 'cmpNone' }, 'no such hunk')))))));
}
/** A link to one file of a GitHub diff page (its anchor is #diff-<sha256 of the path>). */
const anchorCache = new Map();
function ghFileLink(base, file, text, title, cls = '') {
  const a = h('a', { href: base, target: '_blank', rel: 'noopener', title, class: `ghFile ${cls}` }, text);
  const set = (hash) => { a.href = `${base}#diff-${hash}`; };
  if (anchorCache.has(file)) set(anchorCache.get(file));
  else crypto.subtle?.digest('SHA-256', new TextEncoder().encode(file)).then((d) => {
    const hash = [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join(''); anchorCache.set(file, hash); set(hash);
  }).catch(() => {});
  return a;
}
// ---------- explain: a read-only Claude worker writes up why a pick is backported the way it is ----------
const explainJobs = (branch, pr) => (S.summary?.activeJobs || []).filter((j) => j.type === 'explain' && j.args?.branch === branch && j.args?.pr === pr);
const explainJob = (branch, pr) => explainJobs(branch, pr)[0];
/**
 * Explain / ask a question, for one compared pick: an optional question and the Explain button (empty: the full
 * explanation), the running jobs, and the explanation and answers recorded so far.
 */
function explainBlock(branch, c, scope) {
  const running = explainJobs(branch, c.pr);
  if (running.length) (S.explaining ||= new Set()).add(`${branch}:${c.pr}`);   // reload the view when they are done
  const list = c.explanations || [];
  const q = h('input', { class: 'ask', type: 'text', placeholder: 'Ask a question about this backport (optional)', 'aria-label': 'Question for the explain worker', draft: draft(`explain:${branch}:${c.pr}`, `Question about #${c.pr} on ${branch}`, scope),
    onkeydown: (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); go.click(); } } });
  const go = h('button', { title: 'A Claude worker reads the hunks, the resolve history, the branch code and the PR (read only). Empty question: it explains in detail why the pick is backported this way; otherwise it answers the question.',
    onclick: async () => {
      await act('explain', branch, { pr: c.pr, question: q.value.trim() || undefined });
      q.value = ''; draftSaved(q);
      (S.explaining ||= new Set()).add(`${branch}:${c.pr}`);
      if ($('#laneCmpDialog').open) renderLaneCompare(); if ($('#cmpDialog').open) renderCompare();   // the job's spinner
    } }, 'Explain');
  const jobsEl = running.map((j) => h('span', { class: 'small' }, h('span', { class: 'spin' }), `${j.args.question ? `answering “${j.args.question.slice(0, 60)}${j.args.question.length > 60 ? '…' : ''}”` : 'explaining'} (job ${j.id}, ${j.status}) `,
    h('a', { href: '#', onclick: (ev) => { ev.preventDefault(); openLog(j.id); } }, 'log')));
  const btn = h('span', { class: 'askBox' }, q, go, ...jobsEl);
  const body = list.length ? h('div', {}, list.map((e, i) => {
    const stale = e.sha !== c.backportSha;
    return h('details', { class: 'explanation', open: i === 0 && !stale },
      h('summary', {}, h('b', {}, e.question ? `Q: ${e.question}` : 'Why it is backported this way'),
        h('span', { class: 'muted small' }, ` ${when(e.at)}${e.job ? ` · job ${e.job}` : ''}${stale ? ' · written for an earlier commit of the pick' : ''}`)),
      h('div', { class: 'report', html: mdToHtml(e.text) }));
  })) : null;
  return { btn, body };
}

async function acceptIntent(branch, c, after) {
  const t = prompt(`Accept the differences from master in #${c.pr} on ${branch}?\n\n${failing(c).map((r) => `- ${r.rule}: ${r.message}`).join('\n')}\n\nWhy each one is right for this branch:`, '');
  if (!t) return;
  await act('accept-intent', branch, { pr: c.pr, reason: t }); after?.();
}

async function openCompare(branch, pr) {
  S.cmp = { branch, pr }; $('#cmpTitle').textContent = `#${pr} on ${branch}`; $('#cmpMeta').textContent = 'Loading…';
  $('#cmpReview').replaceChildren(); $('#cmpBody').replaceChildren(); $('#cmpDialog').showModal();
  try { await loadCompare(); } catch (e) { $('#cmpMeta').textContent = e.message; }
}
async function loadCompare() {
  const { branch, pr } = S.cmp; const base = `sessions/${S.sid}/lanes/${encodeURIComponent(branch)}/picks/${pr}`;
  [S.cmp.d, S.cmp.c] = await Promise.all([api(`${base}/diff`), api(`${base}/compare${$('#cmpSame').checked ? '?identical=1' : ''}`)]);
  renderCompare();
}
function renderCompare() {
  const d = S.cmp?.d; const cc = S.cmp?.c; if (!d || !cc) return;
  $('#cmpTitle').replaceChildren(prLink(d.pr), ' ', strip(d.title || ''), h('span', { class: 'muted small' }, ` on ${d.branch}`));
  $('#cmpMeta').replaceChildren(`master ${short(d.masterSha)} · backport ${short(d.backportSha) || '–'} · ${d.files.length} file(s) · hunks: ${countsText(cc.counts)}${d.truncated ? ' · diff truncated' : ''}`);
  const c = d.context || {};
  const ctx = [c.note && `Plan note: ${c.note}`, c.adapt && `Adaptation: ${c.adapt}`, c.leftOutInReview?.length && `Left out in review: ${c.leftOutInReview.map((x) => `#${x.pr}`).join(', ')}`,
    c.warnings?.length && `Warnings: ${c.warnings.join('; ')}`, c.buildCheck && `Build check: ${c.buildCheck.ok ? 'passed' : c.buildCheck.accepted ? `accepted (${c.buildCheck.accepted})` : `failed (${c.buildCheck.stage})`}${c.buildCheck.tests ? `, tests ${c.buildCheck.tests}` : ''}`,
    c.intent?.length && `Intent: ${c.intent.map((x) => `${x.module} ${x.to} → Maven ${x.maven.map((m) => m.version).join(', ') || 'not declared'}`).join('; ')}`].filter(Boolean);
  const r = d.review; const b = d.branch; const pr = d.pr;
  const reviewBox = h('div', { class: `review ${r ? (r.verdict === 'concern' && r.accepted ? 'adapted' : r.verdict) : ''}` },
    r ? h('div', {}, h('b', {}, `Diff review: ${r.verdict}${r.accepted ? ' (accepted)' : ''}`), h('span', { class: 'muted small' }, ` ${when(r.at)}${r.job ? ` · job ${r.job}` : ''}`)) : h('b', {}, 'Not reviewed yet'),
    r?.summary ? h('div', {}, prose(r.summary)) : null,
    r?.concerns ? h('div', {}, h('b', {}, 'Concerns: '), prose(r.concerns)) : null,
    r?.accepted ? h('div', { class: 'small' }, `Accepted: ${r.accepted}`) : null,
    d.analysis ? h('div', {}, h('b', {}, 'Fixes: '), ...linkPrs(d.analysis.fixes)) : null,
    d.analysis ? h('div', {}, h('b', {}, `Why on ${d.branch}: `), ...linkPrs(d.analysis.relevance), h('span', { class: 'muted small' }, ` (${d.analysis.reason})`)) : null,
    d.analysis ? h('div', {}, h('b', {}, 'Compatibility: '), d.analysis.compat === 'none' ? 'no user-visible change'
      : h('span', { class: d.analysis.compat === 'breaking' ? 'bad' : '' }, `${d.analysis.compat === 'breaking' ? 'potential breaking change' : 'behavior change'}: `, ...linkPrs(d.analysis.compat_note || ''))) : null,
    ...ctx.map((x) => h('div', { class: 'small muted' }, linkPrs(x))),
    cc.rules.length ? h('div', {}, h('b', {}, 'Intent rules'), rulesList(cc)) : null,
    cc.adaptations ? h('div', { class: 'small' }, h('b', {}, 'Kept differences (resolver): '), prose(cc.adaptations.text)) : null,
    cc.intentAccepted ? h('div', { class: 'small' }, h('b', {}, 'Adaptation accepted: '), cc.intentAccepted.reason) : null,
    explainBlock(b, cc, 'cmpDialog').body,
    h('div', { class: 'actions' },
      failing(cc).length ? h('button', { onclick: () => acceptIntent(b, cc, () => $('#cmpDialog').close()) }, 'Accept the adaptation') : null,
      explainBlock(b, cc, 'cmpDialog').btn,
      r?.verdict === 'concern' && !r.accepted ? h('button', { class: 'primary', onclick: async () => { const t = prompt('Instructions for the worker (optional):', ''); if (t === null) return; await act('fix-review', b, { pr, instructions: t || undefined }); $('#cmpDialog').close(); } }, 'Fix it with Claude') : null,
      r?.verdict === 'concern' && !r.accepted ? h('button', { onclick: async () => { const t = prompt('Why is the backport right as it is?', ''); if (!t) return; await act('accept-review', b, { pr, reason: t }); $('#cmpDialog').close(); } }, 'Accept as is') : null,
      r ? h('button', { class: 'ghost', onclick: async () => { await act('review-again', b, { pr }); $('#cmpDialog').close(); } }, 'Review again') : null));
  $('#cmpReview').replaceChildren(reviewBox);
  const files = hunkFiles(cc, b);
  $('#cmpBody').replaceChildren(...(files.length ? files : [h('p', { class: 'muted' }, 'Every hunk is the same change as master\'s; tick "show unchanged hunks" to see them.')]));
}
$('#cmpSame').onchange = () => loadCompare().catch((e) => toast(e.message, true));

// ---------- the whole lane in one view ----------
async function openLaneCompare(branch) {
  S.laneCmp = { branch }; $('#laneCmpTitle').textContent = `All picks on ${branch} compared with master`; $('#laneCmpMeta').textContent = 'Loading…';
  $('#laneCmpBody').replaceChildren(); $('#laneCmpDialog').showModal();
  await loadLaneCompare();
}
async function loadLaneCompare() {
  const { branch } = S.laneCmp;
  try { S.laneCmp.d = await api(`sessions/${S.sid}/lanes/${encodeURIComponent(branch)}/compare${$('#laneCmpSame').checked ? '?identical=1' : ''}`); renderLaneCompare(); }
  catch (e) { $('#laneCmpMeta').textContent = e.message; }
}
function renderLaneCompare() {
  const d = S.laneCmp?.d; if (!d) return; const b = d.branch;
  const all = d.picks; const fails = all.filter((c) => failing(c).length); const diff = all.filter(differs);
  const shown = all.filter((c) => (!$('#laneCmpDiffer').checked || differs(c) || c.error) && (!$('#laneCmpRules').checked || (c.rules || []).length));
  $('#laneCmpMeta').replaceChildren(`${all.length} committed pick(s): ${all.length - diff.length} the same change as master, ${diff.length} differ, ${fails.length} fail an intent rule · ${shown.length} shown`);
  $('#laneCmpBody').replaceChildren(...shown.map((c) => {
    const rv = c.review && c.review.sha === c.backportSha ? c.review : null;
    const files = c.error ? [] : hunkFiles(c, b);
    return h('section', { class: 'cmpPick', id: `lc-${c.pr}` },
      h('div', { class: 'cmpPickHead' }, h('h3', {}, prLink(c.pr), ' ', strip(c.title || '')), chip(c.status, c.status),
        rv ? chip(rv.verdict === 'concern' && rv.accepted ? 'concern accepted' : rv.verdict, `review-${rv.verdict === 'concern' && rv.accepted ? 'accepted' : rv.verdict}`) : h('span', { class: 'muted small' }, 'not reviewed'),
        failing(c).length ? chip(`${failing(c).length} failing rule(s)`, 'conflict') : null,
        h('span', { class: 'muted small' }, c.error || countsText(c.counts)), h('span', { class: 'grow' }),
        failing(c).length ? h('button', { onclick: () => acceptIntent(b, c, loadLaneCompare) }, 'Accept the adaptation') : null,
        explainBlock(b, c, 'laneCmpDialog').btn,
        h('button', { class: 'ghost', onclick: () => openCompare(b, c.pr) }, 'Review and both diffs')),
      rulesList(c),
      explainBlock(b, c, 'laneCmpDialog').body,
      c.adaptations ? h('div', { class: 'small' }, h('b', {}, 'Kept differences (resolver): '), prose(c.adaptations.text)) : null,
      c.intentAccepted ? h('div', { class: 'small muted' }, `Adaptation accepted: ${c.intentAccepted.reason}`) : null,
      ...(files.length ? files : [h('p', { class: 'muted small' }, 'Every hunk is the same change as master\'s.')]));
  }));
}
$('#laneCmpSame').onchange = () => loadLaneCompare();
$('#laneCmpDiffer').onchange = renderLaneCompare;
$('#laneCmpRules').onchange = renderLaneCompare;
/** Close and Escape ask before discarding the drafts typed in the dialog; any close drops them. */
function guardDialog(id, onClose) {
  const dlg = $(`#${id}`);
  const ok = () => leaveDrafts(draftsWhere((d) => d.scope === id), 'Closing this view');
  dlg.addEventListener('cancel', (e) => { if (!ok()) e.preventDefault(); });
  dlg.addEventListener('close', () => { for (const d of draftsWhere((x) => x.scope === id)) DRAFTS.delete(d.key); onClose(); });
  return () => { if (ok()) dlg.close(); };
}
$('#laneCmpClose').onclick = guardDialog('laneCmpDialog', () => { S.laneCmp = null; });
$('#cmpClose').onclick = guardDialog('cmpDialog', () => { S.cmp = null; });

// ---------- CI jobs of a lane ----------
const JOB_ORDER = { in_progress: 0, queued: 1, waiting: 1, requested: 1, pending: 1 };
const dur = (a, b) => { if (!a) return ''; const m = Math.max(0, Math.round(((b ? new Date(b) : new Date()) - new Date(a)) / 60000)); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; };
const jobState = (j) => (j.status === 'completed' ? (j.conclusion || 'completed') : j.status);
const jobCls = (st) => ({ in_progress: 'running', queued: 'queued', waiting: 'queued', requested: 'queued', pending: 'queued', success: 'success', skipped: 'skipped', neutral: 'skipped', failure: 'failure', cancelled: 'failed', timed_out: 'failure' }[st] || '');
async function openCi(branch, kind) {
  S.ci = { branch, kind, data: null }; $('#ciTitle').textContent = `${kind === 'final' ? 'Final' : 'Test'} CI of ${branch}`;
  $('#ciBody').replaceChildren(h('div', { class: 'muted small' }, 'Reading the workflow runs from GitHub…')); $('#ciMeta').textContent = '';
  $('#ciDialog').showModal(); await loadCi();
}
async function loadCi() {
  if (!S.ci || !$('#ciDialog').open) return;
  const { branch, kind } = S.ci;
  try { S.ci.data = await api(`sessions/${S.sid}/lanes/${encodeURIComponent(branch)}/ci?kind=${kind}`); S.ci.at = new Date(); renderCi(); } catch (e) { toast(e.message, true); }
  clearTimeout(loadCi.t); loadCi.t = setTimeout(loadCi, 30000);
}
function renderCi() {
  const d = S.ci?.data; if (!d) return;
  const showDone = $('#ciDone').checked;
  $('#ciMeta').replaceChildren(d.sha ? h('span', {}, chip(d.state || 'none', d.state), ` ${d.ref} @ ${short(d.sha)}`, d.pushedAt ? ` · pushed ${when(d.pushedAt)}` : '',
    d.polledAt ? ` · engine polled ${when(d.polledAt)}` : '', ` · jobs read ${S.ci.at.toLocaleTimeString()} (refreshes every 30 s)`, d.url ? h('span', {}, ' · ', h('a', { href: d.url, target: '_blank' }, 'all runs')) : '') : 'No CI for this lane yet.');
  const runs = d.runs.map((r) => {
    const jobs = r.jobs || [];
    const by = (f) => jobs.filter(f).length;
    const running = by((j) => j.status === 'in_progress'); const queued = by((j) => j.status !== 'completed' && j.status !== 'in_progress');
    const failed = by((j) => ['failure', 'timed_out', 'cancelled'].includes(j.conclusion)); const done = by((j) => j.status === 'completed');
    const shown = jobs.filter((j) => showDone || j.status !== 'completed' || ['failure', 'timed_out', 'cancelled'].includes(j.conclusion))
      .sort((a, b) => (JOB_ORDER[a.status] ?? 2) - (JOB_ORDER[b.status] ?? 2) || (a.startedAt || '').localeCompare(b.startedAt || ''));
    const st = r.status === 'completed' ? r.conclusion || 'completed' : r.status || 'unknown';
    return h('div', { class: 'ciRun' },
      h('div', { class: 'ciRunHead' }, h('b', {}, h('a', { href: r.url, target: '_blank' }, r.workflow)), chip(st, jobCls(st)), r.attempt > 1 ? h('span', { class: 'small muted' }, `attempt ${r.attempt}`) : null,
        h('span', { class: 'small muted' }, r.error ? '' : [running ? `${running} running` : '', queued ? `${queued} queued` : '', failed ? `${failed} failed` : '', `${done}/${jobs.length} finished`].filter(Boolean).join(' · '))),
      r.error ? h('div', { class: 'small bad' }, r.error) : null,
      shown.length ? h('table', { class: 'ciJobs' }, h('tbody', {}, shown.map((j) => { const js = jobState(j);
        return h('tr', {}, h('td', {}, chip(js.replace('_', ' '), jobCls(js))), h('td', {}, h('a', { href: j.url, target: '_blank' }, j.name)),
          h('td', { class: 'small muted' }, j.status === 'in_progress' ? `running ${dur(j.startedAt)}` : j.status === 'completed' ? dur(j.startedAt, j.completedAt) : 'waiting')); })))
        : !r.error ? h('div', { class: 'small muted' }, jobs.length ? 'All jobs finished.' : 'No jobs yet.') : null);
  });
  const missing = d.missing ? h('div', { class: 'small attention' }, `${d.missing} dispatched workflow(s) of ${d.dispatched.join(', ')} have no run yet.`) : null;
  $('#ciBody').replaceChildren(missing || '', ...runs);
}
$('#ciDone').onchange = renderCi;
$('#ciRefresh').onclick = () => loadCi();
$('#ciClose').onclick = () => $('#ciDialog').close();
$('#ciDialog').addEventListener('close', () => { clearTimeout(loadCi.t); S.ci = null; });

// ---------- activity and jobs ----------
function renderActivity() {
  $('#tabBody').replaceChildren(h('div', { class: 'feed' }, S.events.map((e) => h('div', { class: `ev ${e.level}` }, h('span', { class: 'muted small' }, when(e.ts)), h('span', { class: 'small' }, e.branch || ''),
    h('span', {}, e.message, e.job_id ? h('a', { href: '#', class: 'small', onclick: (x) => { x.preventDefault(); openLog(e.job_id); } }, ` job ${e.job_id}`) : '')))));
}
function renderJobs() {
  $('#tabBody').replaceChildren(h('table', {}, h('thead', {}, h('tr', {}, ...['Job', 'Type', 'Lane', 'Runner', 'Status', 'Result', 'Started', ''].map((x) => h('th', {}, x)))),
    h('tbody', {}, S.jobs.map((j) => h('tr', {}, h('td', {}, j.id), h('td', {}, j.type, j.args?.pr ? ` #${j.args.pr}` : ''), h('td', {}, j.branch || ''), h('td', {}, j.runner),
      h('td', {}, chip(j.status, j.status)), h('td', { class: 'small' }, j.result?.summary || j.result?.error || j.result?.question || ''), h('td', { class: 'small muted' }, when(j.started_at || j.created_at)),
      h('td', {}, h('div', { class: 'laneButtons' }, h('button', { onclick: () => openLog(j.id) }, 'Log'),
        ['queued', 'running', 'waiting'].includes(j.status) ? h('button', { class: 'ghost danger', onclick: async () => { await api(`jobs/${j.id}/cancel`, {}); refresh(true); } }, 'Cancel') : null,
        ['failed', 'cancelled'].includes(j.status) ? h('button', { onclick: async () => { await api(`jobs/${j.id}/retry`, {}); refresh(true); } }, 'Retry') : null)))))));
}
async function openLog(id) {
  S.logJob = id; S.logOffset = 0; $('#logBody').replaceChildren();
  const ta = $('#replyForm').elements.text; ta.value = ''; ta.classList.remove('draft'); bindDraft(ta, draft(`reply:${id}`, `Reply to job ${id}`, 'logDialog'));
  $('#logDialog').showModal(); await pollLog();
}
async function pollLog() {
  if (!S.logJob || !$('#logDialog').open) return;
  const j = S.jobs.find((x) => x.id === S.logJob) || S.summary.activeJobs.find((x) => x.id === S.logJob);
  $('#logTitle').textContent = `Job ${S.logJob}${j ? `: ${j.type}${j.args?.pr ? ` #${j.args.pr}` : ''}` : ''}`;
  $('#logMeta').textContent = j ? `${j.status} · ${j.runner}${j.result?.question ? ` · asks: ${j.result.question}` : ''}` : '';
  $('#replyForm').hidden = !(j && j.status === 'waiting' && j.runner === 'claude');
  try {
    const r = await api(`jobs/${S.logJob}/log?offset=${S.logOffset}`);
    S.logOffset = r.offset; const pre = $('#logBody'); const atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
    for (const l of r.lines) pre.append(h('div', { class: l.kind }, l.kind === 'tool' ? `› ${l.text}` : l.text));
    if (atEnd) pre.scrollTop = pre.scrollHeight;
  } catch (e) { toast(e.message, true); }
  clearTimeout(pollLog.t); pollLog.t = setTimeout(pollLog, 2500);
}
$('#logClose').onclick = guardDialog('logDialog', () => { S.logJob = null; });
$('#replyForm').addEventListener('submit', async (e) => {
  e.preventDefault(); const text = new FormData(e.target).get('text'); if (!text) return;
  try { await api(`jobs/${S.logJob}/reply`, { text }); e.target.reset(); draftSaved(e.target.elements.text); toast('Reply sent; the worker resumes'); refresh(true); } catch (err) { toast(err.message, true); }
});

// ---------- refresh loop ----------
$('#stopServer').onclick = async () => {
  let info = { running: [] }; try { info = await apiCall('server'); } catch { /* ask anyway */ }
  const r = info.running || [];
  const jobsNote = r.length ? `\n\n${r.length} job(s) running (${r.map((j) => `#${j.id} ${j.type}${j.branch ? ` on ${j.branch}` : ''}`).join(', ')}) keep running and report back; queued jobs and autopilot wait until the server is started again.` : '\n\nNo job is running.';
  if (!confirm(`Stop the bpt server?${jobsNote}`)) return;
  if (!leaveDrafts([...DRAFTS.values()], 'Stopping the server (this page closes)')) return;
  try { await apiCall('server/stop', {}); } catch (e) { toast(e.message, true); return; }
  S.stopped = true;
  document.body.replaceChildren(h('main', {}, h('div', { class: 'empty' }, h('h1', {}, 'The bpt server is stopped'),
    h('p', {}, 'Start it again with ', h('code', {}, 'node <pulsar-backport skill>/scripts/bpt.mjs serve'), ' (or ask Claude Code), then reload this page.'))));
};

let busy = false;
async function refresh(force = false) {
  if (!S.sid || busy || S.stopped) return;
  // The periodic refresh does not re-render under a running click (the busy button would be replaced).
  if (!force && FG.n) return;
  busy = true;
  try {
    S.summary = await api(`sessions/${S.sid}`);
    $('#conn').textContent = `updated ${new Date().toLocaleTimeString()}`;
    if (S.tab === 'plan' || S.tab === 'all' || S.tab.startsWith('picks:')) { if (!S.plan || force || S.planStamp !== S.summary.planStamp) { S.plan = await api(`sessions/${S.sid}/plan`); S.planIndex = null; S.planStamp = S.summary.planStamp; } }
    if (S.tab.startsWith('picks:')) { const b = S.tab.slice(6); S.lanePicks[b] = await api(`sessions/${S.sid}/lanes/${encodeURIComponent(b)}`); }
    if (S.tab === 'activity') S.events = await api(`sessions/${S.sid}/events`);
    if (S.tab === 'jobs' || S.logJob) S.jobs = await api(`sessions/${S.sid}/jobs`);
    const typing = document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) && $('#tabBody').contains(document.activeElement);
    if (!typing) renderSession();
    // An explain job finished: show its write-up in the compare view that is open.
    if (S.explaining?.size) {
      for (const k of [...S.explaining]) {
        const [b, pr] = [k.slice(0, k.lastIndexOf(':')), Number(k.slice(k.lastIndexOf(':') + 1))];
        if (explainJob(b, pr)) continue;
        S.explaining.delete(k);
        if (S.laneCmp?.branch === b && $('#laneCmpDialog').open) loadLaneCompare();
        if (S.cmp?.branch === b && S.cmp?.pr === pr && $('#cmpDialog').open) loadCompare().catch(() => {});
        toast(`The explain job for #${pr} on ${b} finished`);
      }
    }
  } catch (e) { $('#conn').textContent = e.message; }
  finally { busy = false; updateIndicators(); }
}
(async () => {
  if (!TOKEN) { document.body.replaceChildren(h('main', {}, h('div', { class: 'empty' }, h('h1', {}, 'Open the link printed by bpt serve'), h('p', { class: 'muted' }, 'It carries the access token after #.')))); return; }
  try { await loadSessions(); } catch (e) { document.body.replaceChildren(h('main', {}, h('div', { class: 'empty' }, h('h1', {}, 'Cannot reach bpt'), h('p', {}, e.message)))); return; }
  await refresh(true);
  setInterval(() => refresh(false), 4000);
  setInterval(() => { if (S.tab === 'plan' || S.tab === 'all') refresh(true); }, 30000);
})();

// Phones show each table row as a card (app.css): label every cell with its column heading
// (not the PR number and title, which speak for themselves).
const NO_LABEL = new Set(['#', 'PR', 'Title']);
function labelCells(root = document) {
  for (const t of root.querySelectorAll('table')) {
    const heads = [...(t.tHead?.rows[0]?.cells || [])].map((c) => c.textContent.replace(/[▲▼]/g, '').trim());
    if (!heads.length) continue;
    for (const tr of t.tBodies[0]?.rows || []) for (const td of tr.cells) {
      const head = heads[td.cellIndex] || '';
      const label = td.colSpan > 1 || NO_LABEL.has(head) ? '' : head;
      if (td.dataset.label !== label) td.dataset.label = label;
    }
  }
}
let labelQueued = false;
new MutationObserver(() => { if (!labelQueued) { labelQueued = true; queueMicrotask(() => { labelQueued = false; labelCells(); }); } })
  .observe(document.body, { childList: true, subtree: true });
