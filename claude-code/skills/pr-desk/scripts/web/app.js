// PR desk UI. Everything from a pull request (titles, bodies, diff text, comments) is untrusted: it is
// rendered with textContent, or through md() which escapes before adding the few tags it knows.
const $ = (s, el = document) => el.querySelector(s);

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v;  // only for md() output
    else if (k === 'value') { if ('defaultValue' in el && el.tagName !== 'OPTION') el.defaultValue = v; el.value = v; }  // defaultValue: the leave guard compares against it
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
/** replaceChildren that, like h(), flattens arrays and skips null/false. */
const fill = (el, ...kids) => { el.replaceChildren(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false).map((k) => (k instanceof Node ? k : document.createTextNode(String(k))))); return el; };
const ext = (href, ...kids) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, ...kids);
const chip = (text, cls = '', title = null) => h('span', { class: `chip ${cls}`, title }, text);
const ago = (iso) => {
  if (!iso) return '';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};

// --- markdown, escaped first ---
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function inline(s) {
  const codes = [];
  let t = esc(s).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, txt, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${txt}</a>`)
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (_, pre, url) => `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer">${url.length > 90 ? `${url.slice(0, 87)}…` : url}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|\W)_([^_]+)_(?=\W|$)/g, '$1<em>$2</em>').replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
}
function md(text) {
  const out = []; const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  let i = 0; let para = [];
  const flush = () => { if (para.length) out.push(`<p>${inline(para.join('\n')).replace(/\n/g, '<br>')}</p>`); para = []; };
  while (i < lines.length) {
    const l = lines[i];
    const fence = /^\s{0,3}(```+|~~~+)/.exec(l);
    if (fence) {
      flush(); const buf = []; i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) buf.push(lines[i++]);
      i++; out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`); continue;
    }
    if (/^\s*$/.test(l)) { flush(); i++; continue; }
    const hd = /^(#{1,6})\s+(.*)$/.exec(l);
    if (hd) { flush(); out.push(`<p><strong>${inline(hd[2])}</strong></p>`); i++; continue; }
    if (/^\s*>/.test(l)) { flush(); const b = []; while (i < lines.length && /^\s*>/.test(lines[i])) b.push(lines[i++].replace(/^\s*>\s?/, '')); out.push(`<blockquote>${inline(b.join('\n')).replace(/\n/g, '<br>')}</blockquote>`); continue; }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(l)) {
      flush(); const ordered = /^\s*\d/.test(l); const items = [];
      while (i < lines.length && (/^\s*([-*+]|\d+[.)])\s+/.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        if (/^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) items.push(lines[i].replace(/^\s*([-*+]|\d+[.)])\s+/, '')); else items[items.length - 1] += `\n${lines[i].trim()}`;
        i++;
      }
      out.push(`<${ordered ? 'ol' : 'ul'}>${items.map((x) => `<li>${inline(x)}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>`); continue;
    }
    if (/^<\/?details>|^<summary>/.test(l.trim())) { flush(); out.push(`<p class="muted small">${esc(l.trim())}</p>`); i++; continue; }
    para.push(l); i++;
  }
  flush();
  return h('div', { class: 'md', html: out.join('') });
}

// --- token, API ---
function storage(k, v) {
  try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { return null; }
  return null;
}
let TOKEN = null;
{
  const hash = location.hash.slice(1);
  if (hash && !hash.startsWith('/')) { TOKEN = hash; storage('pdk-token', hash); history.replaceState(null, '', '#/'); }
  else TOKEN = storage('pdk-token');
}
async function api(p, { method = 'GET', body } = {}) {
  const r = await fetch(`/api/${p}`, { method, headers: { 'x-pdk-token': TOKEN || '', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { status: r.status, code: j.code, lint: j.lint });
  return j;
}
const action = (name, args = {}) => api('action', { method: 'POST', body: { action: name, ...args } });
let toastTimer;
function toast(msg, err = false) {
  const t = $('#toast'); t.textContent = msg; t.className = `toast${err ? ' err' : ''}`; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, err ? 9000 : 3500);
}
async function run(label, fn, btn = null) {
  if (btn) btn.disabled = true;
  try { const r = await fn(); if (label) toast(typeof label === 'function' ? label(r) : label); return r; } catch (e) { toast(e.message, true); throw e; } finally { if (btn) btn.disabled = false; }
}
const firstLine = (t) => String(t || '').replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' ').trim();
const short = (it) => (it.number ? `#${it.number}` : `L${it.id}`);

// --- state ---
const S = { state: null, items: [], lane: storage('pdk-lane') || 'active', filter: '', view: null, tab: storage('pdk-tab') || 'feedback',
  sel: new Set(), noPost: new Set(), expanded: new Set(), snips: {}, snipWide: new Set(), showAll: false, saves: new Map(), inflight: new Map(), peekTimer: null, item: null,
  chg: null, changes: null };
// The Changes tab: the diff scope, the line a new comment is being written on (and its text), comments being edited.
const freshChg = () => ({ scope: storage('pdk-chg-scope') || 'local', newAt: null, newText: '', editing: new Map(), showDone: false, collapsed: new Set(), open: new Set() });
S.chg = freshChg();

// Reply drafts are saved to the desk as you type (debounced); S.saves holds the ones not saved yet.
function scheduleSave(fid, patch, stateEl) {
  const cur = S.saves.get(fid) || {};
  clearTimeout(cur.timer);
  const next = { patch: { ...(cur.patch || {}), ...patch }, stateEl };
  next.timer = setTimeout(() => flushSave(fid), 700);
  S.saves.set(fid, next);
  if (stateEl) { stateEl.textContent = 'saving…'; stateEl.className = 'saveState'; }
}
// Saves of one reply run one at a time (S.inflight), so an older save never lands after a newer one, and flushAll
// waits for those already on their way.
function flushSave(fid) {
  const prev = S.inflight.get(fid) || Promise.resolve();
  const p = prev.then(async () => {
    const s = S.saves.get(fid); if (!s) return;
    clearTimeout(s.timer); S.saves.delete(fid);
    try {
      const f = await action('reply', { fid, ...s.patch });
      const local = S.item?.feedback.find((x) => x.id === fid); if (local) Object.assign(local, f);
      if (s.stateEl && !S.saves.has(fid)) { s.stateEl.textContent = 'saved'; s.stateEl.className = 'saveState'; }
      updateFootbar();
    } catch (e) {
      if (s.stateEl) { s.stateEl.textContent = `not saved: ${e.message}`; s.stateEl.className = 'saveState err'; }
      // Keep it unsaved, with anything typed since layered on top.
      const newer = S.saves.get(fid);
      S.saves.set(fid, { ...s, ...(newer || {}), patch: { ...s.patch, ...(newer?.patch || {}) }, timer: newer?.timer || null });
      throw e;
    }
  });
  const tracked = p.catch(() => {}).finally(() => { if (S.inflight.get(fid) === tracked) S.inflight.delete(fid); });
  S.inflight.set(fid, tracked);
  return p.catch(() => {});
}
const flushAll = () => Promise.all([...new Set([...S.saves.keys(), ...S.inflight.keys()])].map(flushSave));
window.addEventListener('beforeunload', (e) => { if (S.saves.size) { flushAll(); e.preventDefault(); } });
/** True while the user is typing somewhere a re-render would disturb. */
const busyTyping = () => { const a = document.activeElement; return S.saves.size > 0 || (a && ['TEXTAREA', 'INPUT', 'SELECT'].includes(a.tagName) && a.closest('#main')); };

// --- routing ---
function route() {
  const hsh = location.hash.replace(/^#/, '') || '/';
  const m = /^\/item\/(\d+)(?:\/(\w+))?/.exec(hsh);
  if (m) return { view: 'item', id: Number(m[1]), tab: m[2] || null };
  if (hsh.startsWith('/jobs')) return { view: 'jobs' };
  if (hsh.startsWith('/activity')) return { view: 'activity' };
  if (hsh.startsWith('/terminals')) return { view: 'terminals' };
  if (hsh.startsWith('/settings')) return { view: 'settings' };
  return { view: 'board' };
}
window.addEventListener('hashchange', async () => { await flushAll(); for (const d of document.querySelectorAll('dialog[open]')) d.close(); render(); });

async function loadState() {
  try { S.state = await api('state'); $('#conn').textContent = S.state.login ? `@${S.state.login}` : ''; }
  catch (e) { $('#conn').textContent = e.status === 401 ? 'open the link printed by pdk ui' : 'offline'; throw e; }
  const n = S.state.jobs.length;
  $('#jobsChip').textContent = n ? `${n} job${n > 1 ? 's' : ''} running` : 'no jobs';
  $('#jobsChip').className = `chip ${n ? 'running' : ''}`;
}

async function render() {
  const r = route(); S.view = r.view;
  for (const a of document.querySelectorAll('.topnav a')) a.classList.toggle('on', a.dataset.nav === (r.view === 'item' ? 'board' : r.view));
  clearInterval(S.peekTimer); S.peekTimer = null;
  try { await loadState(); } catch { return; }
  const main = $('#main');
  try {
    if (r.view === 'item') { if (r.tab) S.tab = r.tab; return await renderItem(main, r.id); }
    if (r.view === 'jobs') return await renderJobs(main);
    if (r.view === 'activity') return await renderActivity(main);
    if (r.view === 'terminals') return await renderTerminals(main);
    if (r.view === 'settings') return await renderSettings(main);
    return await renderBoard(main);
  } catch (e) { fill(main, h('div', { class: 'empty' }, e.message)); }
}

// --- board ---
const LANE_HELP = {
  answer: 'A reviewer has the last word: an unresolved thread, a review asking for changes, or a comment newer than your last one. Open the PR to read the feedback, draft replies (yourself, or with Claude), make the changes in its worktree, and post.',
  fix: 'CI fails on the head, or the PR conflicts with its base. On Branch & CI, "Investigate CI and fix" sends one round to the PR\'s Claude session; "Take CI to green" keeps polling, fixing small issues and pushing until the checks pass, and asks you when a fix needs a larger decision.',
  local: 'Work in a worktree that has no PR yet. It moves to its lane when a PR of yours appears for its branch.',
  waiting: 'Nothing waits on you: reviews requested, or your answer is the last word.',
  approved: 'Approved and green. Merge on GitHub when the threads are settled.',
  draft: 'Draft PRs on GitHub.', parked: 'Snoozed or parked by you. A snooze until new activity ends when someone writes or the head moves.',
  done: 'Merged or closed in the last two weeks. Clean up the worktrees the desk created.',
};
function ciChip(x) {
  if (x.failing?.length) return chip(`CI ✗ ${x.failing.length}`, 'bad', x.failing.join('\n'));
  if (x.ci === 'SUCCESS') return chip('CI ✓', 'ok');
  if (x.ci === 'PENDING' || x.ci === 'EXPECTED' || x.pending) return chip('CI …', 'warn', `${x.pending} pending`);
  return x.ci ? chip(`CI ${x.ci.toLowerCase()}`) : null;
}
function statusChips(x) {
  return h('div', { class: 'stack' },
    x.state === 'LOCAL' ? chip('local', 'local') : x.state !== 'OPEN' ? chip(x.state.toLowerCase(), x.state) : null,
    x.draft ? chip('draft', 'draft') : null,
    x.state === 'OPEN' ? ciChip(x) : null,
    x.mergeable === 'CONFLICTING' ? chip('conflicts', 'CONFLICTING') : null,
    x.review === 'APPROVED' ? chip('approved', 'APPROVED', x.reviewers.filter((r) => r.state === 'APPROVED').map((r) => r.login).join(', '))
      : x.review === 'CHANGES_REQUESTED' ? chip('changes requested', 'CHANGES_REQUESTED', x.reviewers.filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => r.login).join(', ')) : null,
    x.requested?.length && x.review !== 'APPROVED' ? chip(`requested: ${x.requested.slice(0, 3).join(', ')}${x.requested.length > 3 ? ` +${x.requested.length - 3}` : ''}`, 'requested', `review requested from ${x.requested.join(', ')}`) : null,
  );
}
function workChips(x) {
  return h('div', { class: 'stack' },
    x.answer ? chip(`${x.answer} to answer`, 'answer') : null,
    x.drafts ? chip(`${x.drafts} draft repl${x.drafts > 1 ? 'ies' : 'y'}`, 'info') : null,
    x.waiting ? chip(`${x.waiting} waiting on reviewer`, '', 'threads where your reply is the last word') : null,
    x.comments ? chip(`${x.comments} comment${x.comments > 1 ? 's' : ''} on local changes`, 'info', 'your comments on the diff not addressed yet') : null,
    x.job ? chip(`Claude ${x.job.status}`, 'running') : null,
    x.ciDesk ? (x.ciDesk.question ? chip('CI: your decision', 'answer', 'Open Branch & CI') : x.ciDesk.watch ? chip(`CI → green: ${ciStatusText(x.ciDesk)}`, 'running', `round ${x.ciDesk.rounds} of ${x.ciDesk.maxRounds}`) : chip('CI: Claude investigating', 'running')) : null,
    x.worktreeMissing ? chip('worktree missing', 'bad', x.worktree) : x.worktree ? chip('worktree', 'ok', x.worktree) : null,
    x.session === 'open' ? chip('session open', 'open') : x.session === 'resumable' ? chip('session', 'resumable', 'a Claude conversation can be resumed') : null,
    x.hold ? chip(x.holdOnActivity ? 'snoozed until activity' : x.holdUntil ? `snoozed to ${x.holdUntil.slice(0, 10)}` : x.hold, 'waiting') : null,
  );
}
async function renderBoard(main) {
  S.items = await api('items');
  const counts = {}; for (const x of S.items) counts[x.lane] = (counts[x.lane] || 0) + 1;
  const lanes = S.state.lanes;
  const active = S.items.filter((x) => !['done', 'parked'].includes(x.lane));
  if (S.lane !== 'active' && !lanes.some((l) => l.id === S.lane)) S.lane = 'active';
  const laneBtn = (id, title, n) => h('button', { class: S.lane === id ? 'on' : '', onclick: () => { S.lane = id; storage('pdk-lane', id); renderBoard(main); } }, h('span', {}, title), h('span', { class: 'n' }, n));
  const rows = (S.lane === 'active' ? active : S.items.filter((x) => x.lane === S.lane))
    .filter((x) => !S.filter || `${x.title} ${x.branch} ${x.number || ''} ${x.repo}`.toLowerCase().includes(S.filter.toLowerCase()));
  const laneOrder = Object.fromEntries(lanes.map((l, i) => [l.id, i]));
  if (S.lane === 'active') rows.sort((a, b) => laneOrder[a.lane] - laneOrder[b.lane] || String(b.updated).localeCompare(String(a.updated)));
  const syncInfo = S.state.repos.filter((r) => r.enabled).map((r) => `${r.slug} ${r.syncing ? 'syncing…' : r.synced_at ? `synced ${ago(r.synced_at)}` : 'never synced'}${r.sync_error ? ` (error: ${r.sync_error})` : ''}`).join(' · ');
  const table = h('table', {},
    h('thead', {}, h('tr', {}, ['PR', 'Status', 'Your move', 'Updated', ''].map((t) => h('th', {}, t)))),
    h('tbody', {}, rows.map((x) => h('tr', { class: 'row' },
      h('td', { class: 'title', 'data-label': '' },
        h('a', { class: 't', href: `#/item/${x.id}` }, `${short(x)} ${x.title}`),
        h('div', { class: 'meta' }, h('span', {}, x.repo), x.branch ? h('span', { class: 'branch' }, x.branch) : null, x.url ? ext(x.url, 'GitHub ↗') : null,
          S.lane === 'active' ? chip(S.state.lanes.find((l) => l.id === x.lane)?.title || x.lane, 'cat') : null,
          x.note ? h('span', { title: x.note }, `📝 ${firstLine(x.note).slice(0, 60)}`) : null)),
      h('td', { 'data-label': 'Status' }, statusChips(x)),
      h('td', { 'data-label': 'Your move' }, workChips(x)),
      h('td', { class: 'small muted hideS', 'data-label': 'Updated' }, ago(x.updated)),
      h('td', { 'data-label': '' }, h('div', { class: 'rowActions' },
        x.state !== 'MERGED' && x.state !== 'CLOSED' ? [
          h('button', { class: 'small', title: x.session === 'open' ? 'Switch tmux to the Claude window' : x.session === 'resumable' ? 'Resume the Claude conversation in a tmux window' : 'Start Claude in the worktree (creates the worktree when needed)',
            onclick: (e) => run((r) => (r.started ? `Claude ${r.mode === 'resume' ? 'resumed' : 'started'} in tmux` : 'Switched tmux to the Claude window'), () => action('open', { id: x.id }), e.target).then(() => renderBoard(main)) }, 'Claude'),
          x.worktree ? h('button', { class: 'small', title: 'A shell in the worktree, split beside Claude', onclick: (e) => run('Shell pane selected in tmux', () => action('shell', { id: x.id }), e.target) }, 'Shell') : null,
        ] : null))))));
  fill(main, h('div', { class: 'board' },
    h('div', { class: 'lanes' }, laneBtn('active', 'All active', active.length), h('div', { class: 'sep' }),
      lanes.map((l) => (l.id === 'parked' ? [h('div', { class: 'sep' }), laneBtn(l.id, l.title, counts[l.id] || 0)] : laneBtn(l.id, l.title, counts[l.id] || 0)))),
    h('div', {},
      h('p', { class: 'laneIntro small muted' }, S.lane === 'active' ? 'Everything open, what needs you first.' : LANE_HELP[S.lane] || ''),
      h('div', { class: 'filters' }, h('input', { type: 'search', placeholder: 'Filter by title, branch, number', value: S.filter,
        oninput: (e) => { S.filter = e.target.value; clearTimeout(S.ft); S.ft = setTimeout(() => renderBoard(main).then(() => { const i = $('.filters input'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }), 250); } }),
      h('span', { class: 'small muted' }, syncInfo || h('a', { href: '#/settings' }, 'Add a repository to start'))),
      rows.length ? table : h('div', { class: 'empty' }, S.state.repos.length ? 'Nothing here.' : h('span', {}, 'No repositories yet. ', h('a', { href: '#/settings' }, 'Add one in Settings'), '.')))));
}

// --- item page ---
async function loadItem(id) { S.item = await api(`item?id=${id}`); return S.item; }
async function renderItem(main, id, { keepScroll = false } = {}) {
  const y = window.scrollY;
  if (!S.item || S.item.item.id !== id) { S.sel = new Set(); S.selSeen = new Set(); S.noPost = new Set(); S.expanded = new Set(); S.showAll = false; S.chg = freshChg(); S.changes = null; }
  const first = !S.item || S.item.item.id !== id;
  const v = await loadItem(id); const x = v.item;
  // Opening a PR whose copy is more than two minutes old re-reads it from GitHub (threads resolved there, new
  // comments), and redraws only when something changed.
  if (first && x.number && x.state === 'OPEN' && Date.now() - Date.parse(x.synced || 0) > 120_000) {
    action('sync-item', { id }).then(async () => {
      if (S.view !== 'item' || S.item?.item.id !== id) return;
      const nv = await api(`item?id=${id}`).catch(() => null);
      const sig = (w) => JSON.stringify([w.item.prUpdated, w.item.head, w.feedback.map((f) => [f.id, f.needs, f.resolved, f.last_id, f.gone])]);
      if (nv && sig(nv) !== sig(S.item)) { await flushAll(); renderItem(main, id, { keepScroll: true }); }
    }).catch(() => {});
  }
  const tabs = [['feedback', `Feedback${x.answer ? ` (${x.answer})` : ''}`], ['changes', `Changes${x.comments ? ` (${x.comments})` : ''}`], ['branch', 'Branch & CI'], ['session', 'Session'], ['activity', 'Activity']];
  // A refresh reads the diff before redrawing (no flash, the scroll stays); the first visit draws the page first.
  // The code each review thread is about, read in the worktree.
  S.snips = S.tab === 'feedback' && x.worktreeFull && !x.worktreeMissing ? await api(`snippets?id=${x.id}`).catch(() => ({})) : {};
  const chgReady = S.tab === 'changes' && S.changes?.itemId === x.id;
  if (chgReady) await loadChanges(x);
  if (!tabs.some(([t]) => t === S.tab)) S.tab = 'feedback';
  const body = h('div', {});
  fill(main, 
    h('div', { class: 'panel' },
      h('div', { class: 'prHead' },
        h('div', { class: 'grow' },
          h('h1', {}, x.url ? ext(x.url, `${short(x)} ${x.title}`) : `${short(x)} ${x.title}`),
          h('div', { class: 'meta' }, h('span', {}, x.repo), h('span', { class: 'mono' }, `${x.branch || '?'} → ${x.base || '?'}`), statusChips(x), workChips(x),
            h('span', {}, `updated ${ago(x.updated)}`))),
        h('div', { class: 'actions' }, itemActions(x, v))),
      h('div', { class: 'toolbar small' },
        h('span', { class: 'muted' }, 'Worktree'),
        x.worktreeFull ? [h('span', { class: 'pathline' }, x.worktree, x.owned ? ' (created by the desk)' : ''),
          x.worktreeMissing ? chip('missing', 'bad') : h('button', { class: 'small ghost', onclick: () => run('Opening VS Code', () => action('open-editor', { id: x.id })) }, 'Open in VS Code')]
          : [h('span', { class: 'muted' }, 'none yet'), x.number ? h('button', { class: 'small', onclick: (e) => run((r) => `${r.created ? 'Created' : 'Attached'} ${r.path}${r.note ? ` (${r.note})` : ''}`, () => action('worktree', { id: x.id }), e.target).then(() => renderItem(main, id)) }, 'Create worktree') : null],
        h('span', { class: 'sep' }), sessionButtons(x, v)),
      x.note || x.state !== 'MERGED' ? h('details', { class: 'small' }, h('summary', { class: 'muted' }, x.note ? `Note: ${firstLine(x.note).slice(0, 120)}` : 'Private note'),
        h('textarea', { rows: 3, value: x.note || '', placeholder: 'Only for you; never posted', onchange: (e) => run('Note saved', () => action('note', { id: x.id, note: e.target.value })) })) : null),
    h('div', { class: 'tabs' }, tabs.map(([t, label]) => h('button', { class: S.tab === t ? 'on' : '', onclick: async () => { await flushAll(); S.tab = t; storage('pdk-tab', t); history.replaceState(null, '', `#/item/${id}/${t}`); renderItem(main, id); } }, label))),
    body);
  if (S.tab === 'feedback') renderFeedback(body, v);
  else if (S.tab === 'changes') {
    if (!chgReady) { fill(body, h('div', { class: 'muted' }, 'Reading the worktree…')); await loadChanges(x); }
    renderChanges(body, v);
  }
  else if (S.tab === 'branch') await renderBranch(body, v);
  else if (S.tab === 'session') renderSession(body, v);
  else renderEvents(body, v.events);
  if (keepScroll) window.scrollTo(0, y);
}

function itemActions(x, v) {
  const main = $('#main');
  const hold = (args, label) => run(label, () => action('hold', { id: x.id, ...args })).then(() => renderItem(main, x.id));
  return [
    h('button', { class: 'ghost', title: 'Re-read this PR from GitHub', onclick: (e) => run('Synced', () => action('sync-item', { id: x.id }), e.target).then(() => renderItem(main, x.id)) }, 'Sync'),
    x.hold ? h('button', { onclick: () => hold({ hold: null }, 'Back on the board') }, 'Unpark')
      : h('select', { title: 'Take it off the active lanes for a while', onchange: (e) => { const val = e.target.value; e.target.value = ''; if (val === 'activity') hold({ hold: 'snoozed', until: 'activity' }, 'Snoozed until new activity'); else if (val === 'parked') hold({ hold: 'parked' }, 'Parked'); else if (val) hold({ hold: 'snoozed', days: Number(val) }, `Snoozed for ${val} days`); } },
        h('option', { value: '' }, 'Snooze…'), h('option', { value: 'activity' }, 'until new activity'), h('option', { value: '3' }, '3 days'), h('option', { value: '14' }, '14 days'), h('option', { value: 'parked' }, 'park (until I unpark)')),
    !x.number || x.state !== 'OPEN' ? h('button', { class: 'ghost', title: 'Remove it from the desk (the worktree stays)', onclick: () => { if (confirm(`Forget ${short(x)}? The worktree and branch stay where they are.`)) run('Forgotten', () => action('forget', { id: x.id })).then(() => { location.hash = '#/'; }); } }, 'Forget') : null,
    x.owned && x.worktreeFull && !x.worktreeMissing && x.state !== 'OPEN' ? h('button', { class: 'ghost', title: 'git worktree remove (refused when it has changes)', onclick: (e) => { if (confirm(`Remove the worktree ${x.worktree}?`)) run('Worktree removed', () => action('remove-worktree', { id: x.id }), e.target).then(() => renderItem(main, x.id)); } }, 'Remove worktree') : null,
  ];
}

function sessionButtons(x, v) {
  const main = $('#main'); const t = v.tmux;
  if (x.state === 'MERGED' || x.state === 'CLOSED') return null;
  const conv = t.dirConversations?.length && !t.resumable;
  const shown = (t.alive && t.claude) || t.elsewhere;
  return [
    h('button', { class: 'small primary', title: t.elsewhere ? 'The conversation is open in another tmux window: switch to it' : shown ? 'Switch tmux to the Claude window' : t.resumable ? 'Resume this item\'s Claude conversation in a new tmux window' : 'Start Claude in the worktree (in a new tmux window)',
      onclick: (e) => run((r) => (r.started ? `Claude ${r.mode === 'resume' ? 'resumed' : r.mode === 'continue' ? 'continued' : 'started'} in tmux${r.prompt === 'not-ready' ? ' — the prompt waits: see Session' : ''}` : 'Switched tmux to the Claude window'), () => action('open', { id: x.id }), e.target).then(() => renderItem(main, x.id, { keepScroll: true })) },
      shown ? 'Show Claude' : t.resumable ? 'Resume Claude' : 'Start Claude'),
    !(t.alive && t.claude) && (t.resumable || conv) ? h('select', { class: 'small', title: 'Other ways to start', onchange: (e) => { const m = e.target.value; e.target.value = ''; if (m) run((r) => (!r.started ? 'Switched tmux to the window that has the conversation open' : `Claude ${m === 'continue' ? 'continued' : 'started'}`), () => action('open', { id: x.id, mode: m })).then(() => renderItem(main, x.id, { keepScroll: true })); } },
      h('option', { value: '' }, 'more…'), h('option', { value: 'new' }, 'new conversation'), conv || t.resumable ? h('option', { value: 'continue' }, 'continue the directory\'s latest conversation') : null) : null,
    x.worktreeFull && !x.worktreeMissing ? h('button', { class: 'small', title: 'A shell in the worktree, in a pane split beside Claude', onclick: (e) => run('Shell pane selected in tmux', () => action('shell', { id: x.id }), e.target) }, 'Shell') : null,
    h('button', { class: 'small', title: 'Type a message into the Claude session', onclick: () => openSend(x, '') }, 'Send…'),
    t.alive ? h('button', { class: 'small ghost', onclick: () => { S.tab = 'session'; renderItem(main, x.id); } }, 'Peek') : null,
  ];
}

function msgView(c, me) {
  return h('div', { class: `msg${c.author === me ? ' me' : ''}` },
    h('div', { class: 'who' }, h('b', {}, c.author), ' · ', c.url ? ext(c.url, ago(c.at)) : ago(c.at)), md(c.body));
}

/** The lines a review thread is about (with some context; "more" widens it), and where they are in the worktree now. */
function codeView(f, x) {
  const s = S.snips?.[f.id]; if (!s) return null;
  const wide = S.snipWide.has(f.id); const ctx = wide ? 20 : 3;
  const lines = s.lines.filter((l) => l.no >= s.start - ctx && l.no <= s.end + ctx);
  const width = String(lines[lines.length - 1]?.no || 0).length;
  const loc = s.local.at === s.start ? null : s.local.at ? chip(`now at line ${s.local.at}${s.end > s.start ? `–${s.local.at + s.end - s.start}` : ''} in the worktree`, 'info')
    : s.local.missing ? chip('the file is gone from the worktree', 'warn') : chip('changed in the worktree', 'warn', 'These lines no longer read the same in the worktree');
  return h('div', { class: 'codeView' },
    h('div', { class: 'codeHead small' }, h('span', { class: 'mono' }, `${s.path.split('/').pop()}:${s.start === s.end ? s.start : `${s.start}–${s.end}`}`),
      h('span', { class: 'muted' }, `at ${s.from}`), loc, h('span', { class: 'grow' }),
      s.lines.length > lines.length || wide ? h('button', { class: 'small ghost', onclick: () => { if (wide) S.snipWide.delete(f.id); else S.snipWide.add(f.id); renderItem($('#main'), x.id, { keepScroll: true }); } }, wide ? 'less' : 'more context') : null),
    h('pre', { class: 'snippet' }, lines.map((l) => h('div', { class: l.no >= s.start && l.no <= s.end ? 'hl' : '' }, `${String(l.no).padStart(width)}  ${l.text}`))));
}

function feedbackCard(f, me, x) {
  const main = $('#main');
  const conv = f.conversation; const expanded = S.expanded.has(f.id);
  const hidden = conv.length > 3 && !expanded ? conv.length - 2 : 0;
  const where = f.kind === 'thread' ? `${f.path}${f.line ? `:${f.line}` : ''}` : f.kind === 'review' ? `review: ${String(f.review_state).toLowerCase().replace('_', ' ')}` : 'conversation';
  const stateEl = h('span', { class: 'saveState' }, f.reply ? `draft by ${f.reply_by === 'me' ? 'you' : f.reply_by === 'session' ? 'the session' : 'Claude'} · ${ago(f.updated_at)}` : '');
  const ta = h('textarea', { rows: Math.min(10, Math.max(3, String(f.reply || '').split('\n').length + 1)), value: f.reply || '', placeholder: f.kind === 'thread' ? 'Your reply in the thread' : `Your reply on the conversation (posted as a new comment quoting ${f.author})`,
    oninput: (e) => { scheduleSave(f.id, { reply: e.target.value }, stateEl); f.reply = e.target.value; updateFootbar(); }, onblur: () => flushSave(f.id) });
  const a = f.assessment;
  const posted = f.posted_at && !f.reply;
  // My instructions to Claude for this piece: saved as you type, sent with "Draft answers" and "Address in session…".
  const insState = h('span', { class: 'saveState' });
  const insTa = h('textarea', { class: 'fbInstr', rows: Math.min(8, Math.max(1, String(f.instructions || '').split('\n').length)), value: f.instructions || '',
    placeholder: f.instructions_log?.length || f.reply ? 'New instructions for revisiting this reply (optional, private)' : 'Instructions for Claude on this comment (optional, private)',
    oninput: (e) => { e.target.rows = Math.min(8, Math.max(1, e.target.value.split('\n').length)); f.instructions = e.target.value; scheduleSave(f.id, { instructions: e.target.value }, insState); },
    onblur: () => flushSave(f.id) });
  return h('div', { class: `card${S.sel.has(f.id) ? ' sel' : ''}${f.needs === 'none' && !f.reply ? ' off' : ''}`, id: `fb-${f.id}` },
    h('div', { class: 'cardHead' },
      h('input', { type: 'checkbox', title: 'Select (for "Draft with Claude" and "Send to session")', checked: S.sel.has(f.id), onchange: (e) => { if (e.target.checked) S.sel.add(f.id); else S.sel.delete(f.id); e.target.closest('.card').classList.toggle('sel', e.target.checked); updateFootbar(); } }),
      h('b', {}, f.author), f.url ? ext(f.url, h('span', { class: 'loc' }, where)) : h('span', { class: 'loc' }, where),
      f.needs === 'answer' ? chip('needs your answer', 'answer') : f.needs === 'waiting' ? chip('waiting on reviewer') : null,
      f.resolved ? chip('resolved', 'ok') : null, f.outdated ? chip('outdated') : null, f.handled_mark ? chip('marked handled') : null,
      a ? chip(a.verdict, a.verdict, 'Claude\'s assessment') : null,
      f.reply && (f.newerCommits || f.newerFiles) ? chip(`draft older than ${[f.newerCommits ? `${f.newerCommits} commit${f.newerCommits > 1 ? 's' : ''}` : null, f.newerFiles ? `${f.newerFiles} uncommitted file${f.newerFiles > 1 ? 's' : ''}` : null].filter(Boolean).join(' and ')}`, 'warn',
        'The worktree changed after this reply was drafted: "Update drafts to the changes…" checks it against the code as it is now') : null,
      posted ? ext(f.posted_url, chip('replied', 'posted')) : null,
      h('span', { class: 'grow' }), h('span', { class: 'muted' }, ago(f.last_at))),
    h('div', { class: 'cardBody' },
      codeView(f, x),
      h('div', { class: 'conv' }, hidden
        ? [msgView(conv[0], me), h('button', { class: 'older', onclick: () => { S.expanded.add(f.id); renderItem(main, x.id, { keepScroll: true }); } }, `show ${hidden} more`), msgView(conv[conv.length - 1], me)]
        : conv.map((c) => msgView(c, me))),
      a ? h('details', { class: 'assess', open: a.verdict === 'CHANGE' },
        h('summary', {}, `Claude: ${a.verdict}${a.plan ? ' — planned change' : ''}`),
        a.plan ? h('div', {}, h('b', {}, 'Plan: '), md(a.plan)) : null,
        a.evidence ? h('div', {}, h('b', {}, 'Evidence (private): '), md(a.evidence)) : null,
        a.suggested && a.suggested !== f.reply ? h('div', {}, h('b', {}, 'Suggested reply: '), md(a.suggested),
          h('button', { class: 'small', onclick: () => { ta.value = a.suggested; ta.dispatchEvent(new Event('input')); } }, 'Use it')) : null) : null,
      f.error ? h('div', { class: 'lintBox' }, f.error) : null,
      x.state === 'OPEN' ? h('div', { class: 'fbInstrBox' },
        h('div', { class: 'replyHead' }, h('b', {}, 'For Claude'), insState,
          f.instructions_sent ? chip('sent; archived once Claude drafts the reply', 'running', f.instructions_sent) : null),
        f.instructions_log?.length ? h('details', { class: 'instrLog small' }, h('summary', { class: 'muted' }, `Earlier instructions (${f.instructions_log.length}), no longer sent`),
          f.instructions_log.slice().reverse().map((e) => h('div', { class: 'instrOld' }, h('span', { class: 'muted' }, `${ago(e.at)}, ${e.by === 'me' ? 'archived by you' : `drafted by ${e.by === 'session' ? 'the session' : 'Claude'}`}: `), e.text))) : null,
        insTa) : null,
      x.state === 'OPEN' ? h('div', { class: 'replyBox' },
        h('div', { class: 'replyHead' },
          h('b', {}, 'Reply'), stateEl,
          h('span', { class: 'grow' }),
          f.kind === 'thread' && !f.resolved ? h('label', { class: 'toggle', title: 'Resolve the thread right after posting the reply' }, h('input', { type: 'checkbox', checked: !!f.resolve, onchange: (e) => scheduleSave(f.id, { resolve: e.target.checked }, stateEl) }), 'resolve after posting') : null,
          h('label', { class: 'toggle', title: 'Include this reply when you click "Post"' }, h('input', { type: 'checkbox', checked: !S.noPost.has(f.id), onchange: (e) => { if (e.target.checked) S.noPost.delete(f.id); else S.noPost.add(f.id); updateFootbar(); } }), 'post'),
          f.needs === 'answer' ? h('button', { class: 'small ghost', title: 'No reply needed (e.g. a 👍, or you answered elsewhere); comes back when someone writes again', onclick: () => run('Marked handled', () => action('handled', { fid: f.id })).then(() => renderItem(main, x.id, { keepScroll: true })) }, 'No reply needed')
            : f.handled_mark ? h('button', { class: 'small ghost', onclick: () => run('Unmarked', () => action('handled', { fid: f.id, handled: false })).then(() => renderItem(main, x.id, { keepScroll: true })) }, 'Undo "no reply needed"') : null,
          f.kind === 'thread' ? h('button', { class: 'small ghost', title: f.resolved ? 'Unresolve the thread on GitHub' : 'Resolve the thread on GitHub now, without posting a reply',
            onclick: async (e) => { await flushAll(); if (!f.resolved && f.reply?.trim() && !confirm('Resolve without posting? The reply draft stays here unposted.')) return; run(f.resolved ? 'Thread unresolved' : 'Thread resolved', () => action('resolve-thread', { fid: f.id, resolve: !f.resolved }), e.target).then(() => renderItem(main, x.id, { keepScroll: true })); } },
            f.resolved ? 'Unresolve' : 'Resolve') : null),
        ta) : null));
}

function postable() {
  return (S.item?.feedback || []).filter((f) => f.reply?.trim() && !S.noPost.has(f.id));
}
function updateFootbar() {
  const b = $('#postBtn'); if (!b) return;
  const n = postable().length; b.disabled = !n; b.textContent = n ? `Post ${n} repl${n > 1 ? 'ies' : 'y'}…` : 'Post replies…';
  const s = $('#selInfo'); if (s) s.textContent = S.sel.size ? `${S.sel.size} selected` : 'select feedback with its checkbox';
}

function renderFeedback(body, v) {
  const x = v.item; const me = S.state.login; const main = $('#main');
  const fb = v.feedback.filter((f) => S.showAll || f.needs !== 'none' || f.reply || S.sel.has(f.id));
  // Everything shown starts selected (also feedback that arrives later); unticking one is remembered.
  for (const f of fb) if (!S.selSeen.has(f.id)) { S.selSeen.add(f.id); S.sel.add(f.id); }
  const insKey = `pdk-instr-${x.id}`;
  const ins = h('textarea', { id: 'claudeInstr', rows: 2, value: storage(insKey) || '', placeholder: 'Instructions for Claude (optional), sent with "Draft answers with Claude" and "Address in session…": how to answer, what to change or keep, what to check first',
    oninput: (e) => { e.target.rows = Math.min(10, Math.max(2, e.target.value.split('\n').length + 1)); storage(insKey, e.target.value.trim() ? e.target.value : null); } });
  ins.rows = Math.min(10, Math.max(2, ins.value.split('\n').length + 1));
  const instructions = () => ins.value.trim() || null;
  const consumed = () => { storage(insKey, null); };
  const setAll = (on) => { for (const f of fb) { if (on) S.sel.add(f.id); else S.sel.delete(f.id); } renderItem(main, x.id, { keepScroll: true }); };
  const hiddenN = v.feedback.length - fb.length;
  const job = v.jobs.find((j) => ['queued', 'running'].includes(j.status));
  const lastJob = v.jobs.find((j) => j.type === 'answers');
  const order = { answer: 0, waiting: 1, none: 2 };
  fb.sort((a, b) => order[a.needs] - order[b.needs] || (a.kind === 'thread' ? 0 : 1) - (b.kind === 'thread' ? 0 : 1) || a.seq - b.seq);
  fill(body, 
    x.state === 'LOCAL' ? h('div', { class: 'warnings' }, 'Local work: there is no PR yet, so no review feedback. Use the Session tab, or "Send… → Push and create the PR" when it is ready.') : null,
    job ? h('div', { class: 'warnings' }, job.args?.where === 'session' ? `The PR's Claude session is drafting answers (job ${job.id}); they appear here when it imports them. ` : `Claude is drafting answers (job ${job.id}, ${job.status}). `,
      job.args?.where === 'session' ? h('a', { class: 'button small', href: `#/item/${x.id}/session` }, 'Watch the session') : h('button', { class: 'small', onclick: () => showLog(job.id) }, 'Log'), ' ',
      h('button', { class: 'small ghost', onclick: () => run('Cancelled', () => action('cancel-job', { job: job.id })).then(() => renderItem(main, x.id)) }, 'Cancel')) : null,
    !job && lastJob?.status === 'failed' ? h('div', { class: 'lintBox' }, `The last drafting job failed: ${lastJob.result?.error || ''} `, h('button', { class: 'small', onclick: () => showLog(lastJob.id) }, 'Log')) : null,
    !job && lastJob?.status === 'done' && lastJob.result?.summary ? h('div', { class: 'small muted' }, `Claude (job ${lastJob.id}, ${ago(lastJob.finished_at)}): ${lastJob.result.summary}`) : null,
    x.state === 'OPEN' ? h('div', { class: 'instrBox' }, ins) : null,
    h('div', { class: 'toolbar' },
      h('button', { title: `${S.state.settings.answersIn === 'headless'
        ? 'A headless Claude reads the code in the worktree and drafts a reply (and a plan when code must change) for the selected feedback, or all that needs your answer.'
        : 'The PR\'s Claude session (the conversation that made the changes; resumed when no window is open) drafts a reply for the selected feedback, or all that needs your answer, and imports them here.'} A reply Claude drafted earlier is revisited following the instructions (the box above and each card's "For Claude"); your own drafts are kept; nothing is posted.`,
        disabled: !!job || x.state !== 'OPEN', onclick: (e) => run(S.state.settings.answersIn === 'headless' ? 'Claude is drafting the answers' : 'Sent to the Claude session', () => action('answers', { id: x.id, ids: [...S.sel], instructions: instructions() }), e.target).then(() => { consumed(); renderItem(main, x.id); }) }, 'Draft answers with Claude'),
      h('button', { title: 'Type a prompt into the PR\'s Claude session to make the code changes for the selected feedback and draft the replies',
        onclick: () => (S.sel.size ? openSend(x, 'address', { text: instructions(), onSent: consumed }) : toast('Select the feedback to address first', true)) }, 'Address in session…'),
      h('span', { id: 'selInfo', class: 'small muted' }),
      h('button', { title: 'Ask the PR\'s Claude session to check the selected reply drafts against the code as it is now (commits and changes made since they were written) and update the ones that no longer match. Your own drafts stay; its text shows beside them as a suggestion.',
        disabled: !fb.some((f) => S.sel.has(f.id) && f.reply?.trim()) || x.state !== 'OPEN',
        onclick: () => openSend(x, 'refresh-replies', { text: instructions(), onSent: consumed }) }, 'Update drafts to the changes…'),
      fb.length ? h('button', { class: 'small ghost', disabled: fb.every((f) => S.sel.has(f.id)), onclick: () => setAll(true) }, 'Select all') : null,
      fb.length ? h('button', { class: 'small ghost', disabled: !fb.some((f) => S.sel.has(f.id)), onclick: () => setAll(false) }, 'Unselect all') : null,
      h('span', { class: 'grow' }),
      hiddenN || S.showAll ? h('label', { class: 'toggle small' }, h('input', { type: 'checkbox', checked: S.showAll, onchange: (e) => { S.showAll = e.target.checked; renderItem(main, x.id, { keepScroll: true }); } }), `show answered/resolved (${hiddenN || 'all'})`) : null),
    fb.length ? fb.map((f) => feedbackCard(f, me, x)) : h('div', { class: 'empty' }, x.state === 'LOCAL' ? '' : 'No feedback waits on you.'),
    x.state === 'OPEN' ? h('div', { class: 'footbar' },
      h('span', { class: 'small muted' }, 'Replies are saved as you type and posted as you only when you click Post. A reply to a thread that got a new comment meanwhile is held back.'),
      h('span', { class: 'grow' }),
      h('button', { id: 'postBtn', class: 'primary', onclick: () => openPost(x) }, 'Post replies…')) : null);
  updateFootbar();
}

async function openPost(x) {
  await flushAll();
  // The drafts as the desk has them now (a session or a job may have rewritten one): exactly these are shown and posted.
  const before = JSON.stringify((S.item?.feedback || []).map((f) => [f.id, f.reply]));
  await loadItem(x.id);
  const changed = before !== JSON.stringify(S.item.feedback.map((f) => [f.id, f.reply]));
  const list = postable(); if (!list.length) { toast('No reply drafts to post', true); return; }
  const d = $('#postDialog');
  $('#postTitle').textContent = `Post ${list.length} repl${list.length > 1 ? 'ies' : 'y'} on ${short(x)} as @${S.state.login}`;
  fill($('#postBody'), ...list.map((f) => h('div', { class: 'card' },
    h('div', { class: 'cardHead' }, `to ${f.author} · ${f.kind === 'thread' ? `${f.path}${f.line ? `:${f.line}` : ''}` : f.kind}`, f.resolve ? chip('then resolve', 'ok') : null),
    h('div', { class: 'cardBody' }, md(f.reply)))));
  const { lints } = await action('lint-check', { id: x.id, ids: list.map((f) => f.id) });
  const box = $('#postLints'); fill(box, );
  // Acknowledgements add up: a problem ticked once stays ticked when the server reports another one.
  const acked = new Set();
  // Unpushed commits: "Push them first" (ticked by default when a fast-forward can do it) or "Post anyway", not both.
  let pushFirst = null;
  // Uncommitted changes: posting is refused unless "Commit and push first" (with my message) is ticked.
  const commitFirst = h('input', { type: 'checkbox', checked: true });
  const commitMsg = h('input', { type: 'text', class: 'commitMsg', value: 'Address review comments', placeholder: 'Commit message' });
  const showProblems = (problems) => fill(box,
    changed ? h('div', { class: 'warnings' }, 'Some drafts changed since the page showed them (the session or a job wrote them): read them below.') : null,
    ...problems.filter((p) => !(p.label === 'unpushed' && problems.some((q) => q.label === 'uncommitted'))).map((p) => {
      if (p.label === 'uncommitted') {
        return h('div', { class: 'lintBox', 'data-uncommitted': '1' }, p.text,
          h('details', { class: 'small' }, h('summary', { class: 'muted' }, 'files'), h('pre', { class: 'mono small' }, (p.files || []).join('\n'))),
          p.committable ? h('div', { class: 'commitFirst' },
            h('label', { title: 'git add -A and commit with this message, push (fast-forward) to the PR branch, then post. Nothing posts if the commit or the push fails.' }, commitFirst, 'Commit and push first'), commitMsg)
            : h('div', { class: 'muted' }, 'The branch is behind the PR: commit, pull and push in the shell or the session first.'));
      }
      const anyway = h('input', { type: 'checkbox', 'data-ack': p.label, checked: acked.has(p.label) });
      if (p.label !== 'unpushed' || !p.pushable) return h('div', { class: 'lintBox' }, p.text, h('label', {}, anyway, 'Post anyway'));
      if (pushFirst === null) pushFirst = !acked.has(p.label);
      const first = h('input', { type: 'checkbox', checked: pushFirst, onchange: () => { pushFirst = first.checked; if (first.checked) anyway.checked = false; } });
      anyway.onchange = () => { if (anyway.checked) { first.checked = false; pushFirst = false; } };
      return h('div', { class: 'lintBox' }, p.text,
        h('label', { title: 'git push (fast-forward only) to the PR branch, then post; nothing posts if the push is refused' }, first, 'Push them first'),
        h('label', {}, anyway, 'Post anyway'));
    }));
  showProblems(lints);
  // Re-review: one box per person the replies answer (not me, not bots); reviewers start ticked.
  const people = [...new Map(list.filter((f) => f.author !== S.state.login && !/\[bot\]$/.test(f.author))
    .map((f) => [f.author, f.kind === 'thread' || f.kind === 'review'])).entries()];
  const rr = new Map(people.map(([u, reviewer]) => [u, h('input', { type: 'checkbox', checked: reviewer })]));
  const rrBox = $('#postRereview') || (() => { const e = h('div', { id: 'postRereview', class: 'rereview' }); box.after(e); return e; })();
  fill(rrBox, people.length ? [h('b', {}, 'Request a re-review'), ' after posting, from ',
    ...people.map(([u]) => h('label', { title: `GitHub asks @${u} to review the PR again (only when the reply to them posted)` }, rr.get(u), `@${u}`))] : null);
  $('#postCancel').onclick = () => { d.close(); if (changed) renderItem($('#main'), x.id, { keepScroll: true }); };
  $('#postGo').onclick = async (e) => {
    for (const i of box.querySelectorAll('input[data-ack]:checked')) acked.add(i.dataset.ack);
    const acks = [...acked];
    const dirty = !!box.querySelector('[data-uncommitted]'); const canCommit = box.contains(commitFirst);
    const commit = canCommit && commitFirst.checked ? commitMsg.value.trim() : null;
    if (dirty && !commit) {
      toast(canCommit && commitFirst.checked ? 'Write a commit message'
        : 'Uncommitted changes in the worktree: replies are not posted until they are committed and pushed (tick "Commit and push first", or commit in the session)', true);
      return;
    }
    try {
      e.target.disabled = true;
      const r = await action('post', { id: x.id, ids: list.map((f) => f.id), ack: acks, push: !!pushFirst || !!commit, commit, rereview: [...rr].filter(([, i]) => i.checked).map(([u]) => u), texts: Object.fromEntries(list.map((f) => [f.id, { reply: f.reply, resolve: !!f.resolve }])) });
      const ok = r.results.filter((y) => y.url).length; const bad = r.results.filter((y) => y.error);
      d.close();
      const rv = r.rereviewed;
      toast(`${r.committed ? `Committed ${String(r.committed.sha).slice(0, 10)}; ` : ''}${r.pushed ? `Pushed ${String(r.pushed.sha).slice(0, 10)} to ${r.pushed.remote}, then posted` : 'Posted'} ${ok} repl${ok === 1 ? 'y' : 'ies'}${bad.length ? `; ${bad.length} held back (see the cards)` : ''}${
        rv?.requested.length ? `; re-review requested from ${rv.requested.map((u) => `@${u}`).join(', ')}` : ''}${rv?.error ? `; requesting the re-review failed: ${rv.error}` : ''}`, bad.length > 0 || !!rv?.error);
      renderItem($('#main'), x.id);
    } catch (err) {
      if (err.code === 'ACK' && err.lint) showProblems(err.lint); else toast(err.message, true);
    } finally { e.target.disabled = false; }
  };
  d.showModal();
}

async function openSend(x, presetKind, opts = {}) {
  await flushAll();
  const d = $('#sendDialog'); const sel = $('#sendPreset'); const ta = $('#sendText'); const key = `pdk-send-${x.id}`;
  const alive = S.item?.tmux?.alive && S.item?.tmux?.claude;
  $('#sendNote').textContent = alive ? 'Claude\'s window is open; the text is typed into it.' : 'Claude is not running for this item: it is started in the worktree first, then given this text.';
  // "Revise per my comments" sends the comments on the diff (the ones given, else every draft) and marks them sent.
  const presetIds = () => (sel.value === 'revisit' ? opts.comments || (S.changes?.comments || []).filter((c) => c.state === 'draft').map((c) => c.id) : [...S.sel]);
  const fill = async () => {
    if (!sel.value) { ta.value = storage(key) || ''; return; }
    try { ta.value = (await api(`preset?id=${x.id}&kind=${sel.value}&ids=${presetIds().join(',')}${opts.text ? `&text=${encodeURIComponent(opts.text)}` : ''}`)).text; } catch (e) { ta.value = ''; toast(e.message, true); }
  };
  sel.value = presetKind || ''; await fill();
  sel.onchange = fill;
  ta.oninput = () => { if (!sel.value) storage(key, ta.value || null); };
  $('#sendCancel').onclick = () => d.close();
  $('#sendGo').onclick = async (e) => {
    if (!ta.value.trim()) return toast('Nothing to send', true);
    await run((r) => (r?.started ? 'Claude started; the text is typed in once it is ready' : 'Sent to the session'), () => action('send', { id: x.id, text: ta.value, comments: sel.value === 'revisit' ? presetIds() : null, feedback: ['address', 'refresh-replies'].includes(sel.value) ? presetIds() : null, ci: sel.value === 'ci' }), e.target);
    storage(key, null); opts.onSent?.(); d.close(); renderItem($('#main'), x.id, { keepScroll: true });
  };
  d.showModal();
}

// --- changes tab: the diff of the local changes, with my comments for the session ---
async function loadChanges(x) {
  if (!x.worktreeFull || x.worktreeMissing) { S.changes = null; return; }
  try { S.changes = { ...await api(`changes?id=${x.id}&scope=${S.chg.scope}`), itemId: x.id }; } catch (e) { S.changes = { error: e.message, files: [], comments: [], itemId: x.id }; }
}
const changeWhere = (c) => `${c.path}${c.line ? `:${c.start_line ? `${c.start_line}-` : ''}${c.line}` : ''}${c.side === 'LEFT' ? ' (old)' : ''}`;
const lineText = (l) => `${l.kind === ' ' ? ' ' : l.kind} ${l.text}`;

function changeCard(c, x, { snippet = false } = {}) {
  const main = $('#main'); const C = S.chg;
  const again = () => renderItem(main, x.id, { keepScroll: true });
  const editing = C.editing.has(c.id);
  const stateChip = c.state === 'draft' ? chip('draft', 'info', 'not sent to Claude yet') : c.state === 'sent' ? chip(`sent ${ago(c.sent_at)}`, 'running', 'Claude is working on it') : chip('addressed', 'ok');
  let body;
  if (editing) {
    const ta = h('textarea', { rows: Math.max(3, C.editing.get(c.id).split('\n').length + 1), value: C.editing.get(c.id),
      oninput: (e) => C.editing.set(c.id, e.target.value), onkeydown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save(); if (e.key === 'Escape') { C.editing.delete(c.id); again(); } } });
    const save = () => run(c.state === 'draft' ? 'Saved' : 'Saved as a draft again', () => action('change-comment', { cid: c.id, body: ta.value })).then(() => { C.editing.delete(c.id); again(); });
    body = [ta, h('div', { class: 'toolbar small' }, h('button', { class: 'small primary', onclick: save }, 'Save'), h('button', { class: 'small ghost', onclick: () => { C.editing.delete(c.id); again(); } }, 'Cancel'),
      c.state !== 'draft' ? h('span', { class: 'muted' }, 'Saving makes it a draft again, to send once more.') : null)];
    setTimeout(() => ta.focus(), 0);
  } else body = md(c.body);
  return h('div', { class: `card chgCard ${c.state}`, id: `cc-${c.id}` },
    h('div', { class: 'cardHead' }, stateChip, h('span', { class: 'loc' }, changeWhere(c)), h('span', { class: 'muted small' }, ago(c.updated_at)), h('span', { class: 'grow' }),
      !editing && c.state !== 'done' ? h('button', { class: 'small ghost', onclick: () => { C.editing.set(c.id, c.body); again(); } }, 'Edit') : null,
      c.state === 'done' ? h('button', { class: 'small ghost', title: 'Not settled: make it a draft again, to send once more', onclick: () => run('Reopened', () => action('change-comment-reopen', { cid: c.id })).then(again) }, 'Reopen') : null,
      h('button', { class: 'small ghost', onclick: () => { if (c.state === 'done' || confirm('Delete this comment?')) run('Deleted', () => action('change-comment-delete', { cid: c.id })).then(again); } }, 'Delete')),
    h('div', { class: 'cardBody' },
      snippet && c.code ? h('pre', { class: 'snippet' }, c.code.split('\n').map((l) => h('div', { class: l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : '' }, l))) : null,
      body,
      c.note ? h('div', { class: 'chgNote' }, h('b', {}, 'Claude: '), md(c.note)) : null));
}

function newChangeBox(x) {
  const main = $('#main'); const C = S.chg; const at = C.newAt;
  const ta = h('textarea', { rows: 4, value: C.newText, placeholder: 'What should change here? (⌘/Ctrl+Enter saves)', oninput: (e) => { C.newText = e.target.value; },
    onkeydown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save(); if (e.key === 'Escape') cancel(); } });
  const cancel = () => { if (C.newText.trim() && !confirm('Discard this comment?')) return; C.newAt = null; C.newText = ''; renderItem(main, x.id, { keepScroll: true }); };
  const save = () => run('Comment saved', () => action('change-comment', { id: x.id, path: at.path, side: at.side, line: at.line, start_line: at.start, code: at.code, body: ta.value, scope: S.chg.scope }))
    .then(() => { C.newAt = null; C.newText = ''; renderItem(main, x.id, { keepScroll: true }); });
  setTimeout(() => ta.focus(), 0);
  return h('div', { class: 'card chgCard new' },
    h('div', { class: 'cardHead' }, h('b', {}, 'New comment'), h('span', { class: 'loc' }, changeWhere({ ...at, start_line: at.start }))),
    h('div', { class: 'cardBody' }, ta, h('div', { class: 'toolbar small' }, h('button', { class: 'small primary', onclick: save }, 'Save comment'), h('button', { class: 'small ghost', onclick: cancel }, 'Cancel'),
      h('span', { class: 'muted' }, 'Comments wait as drafts until you send them to Claude.'))));
}

function renderChanges(body, v) {
  const x = v.item; const main = $('#main'); const C = S.chg; const d = S.changes;
  const again = () => renderItem(main, x.id, { keepScroll: true });
  if (!d) { fill(body, h('div', { class: 'empty' }, x.worktreeMissing ? `The worktree ${x.worktree} is gone.` : 'No worktree yet: create one (above) to see and comment on local changes.')); return; }
  const comments = d.comments || [];
  const drafts = comments.filter((c) => c.state === 'draft');
  const sent = comments.filter((c) => c.state === 'sent');
  const doneN = comments.filter((c) => c.state === 'done').length;
  const visible = comments.filter((c) => C.showDone || c.state !== 'done');
  // A comment shows on its line while that line still reads as it did; otherwise above the diff, with its snippet.
  const lineAt = new Map();
  for (const f of d.files) for (const hk of f.hunks) for (const l of hk.lines) {
    if (l.kind === '-') lineAt.set(`${f.path}|LEFT|${l.oldNo}`, l); else lineAt.set(`${f.path}|RIGHT|${l.newNo}`, l);
  }
  const inline = new Map(); const elsewhere = [];
  for (const c of visible) {
    const f = d.files.find((y) => y.path === c.path);
    const key = c.line ? `${c.path}|${c.side}|${c.line}` : `${c.path}|file`;
    const l = c.line ? lineAt.get(key) : null;
    const last = String(c.code || '').split('\n').pop();
    const fits = f && (c.line ? l && (!c.code || last.slice(2) === l.text) : true);
    if (fits) { if (!inline.has(key)) inline.set(key, []); inline.get(key).push(c); } else elsewhere.push(c);
  }
  let add = 0; let del = 0;
  for (const f of d.files) for (const hk of f.hunks) for (const l of hk.lines) { if (l.kind === '+') add++; else if (l.kind === '-') del++; }

  const pick = (f, hk, l, side, e) => {
    const no = side === 'LEFT' ? l.oldNo : l.newNo; if (!no) return;
    const flat = f.hunks.flatMap((hh) => hh.lines);
    const idxOf = (n) => flat.findIndex((y) => (side === 'LEFT' ? y.kind !== '+' && y.oldNo === n : y.kind !== '-' && y.newNo === n));
    let start = null; let line = no;
    if (e.shiftKey && C.newAt && C.newAt.path === f.path && C.newAt.side === side && C.newAt.line) { start = Math.min(C.newAt.start || C.newAt.line, no); line = Math.max(C.newAt.line, no); }
    const i0 = idxOf(start || line); const i1 = idxOf(line);
    const code = flat.slice(Math.min(i0, i1), Math.max(i0, i1) + 1).map(lineText).join('\n');
    if (C.newText.trim() && !(e.shiftKey && C.newAt) && !confirm('Discard the comment you are writing?')) return;
    if (!e.shiftKey) C.newText = '';
    C.newAt = { path: f.path, side, line, start, code };
    again();
  };
  const inSel = (f, side, no) => C.newAt && C.newAt.path === f.path && C.newAt.side === side && C.newAt.line && no >= (C.newAt.start || C.newAt.line) && no <= C.newAt.line;

  const fileView = (f) => {
    const fileCs = inline.get(`${f.path}|file`) || [];
    const hasCs = visible.some((c) => c.path === f.path) || C.newAt?.path === f.path;
    const collapsed = C.collapsed.has(f.path) || (f.lines > 800 && !C.open.has(f.path) && !hasCs);
    const bodyEl = h('div', { class: 'diffBody' });
    if (f.binary) bodyEl.append(h('div', { class: 'hunk' }, 'Binary file.'));
    else if (f.truncated) bodyEl.append(h('div', { class: 'hunk' }, `Not shown: the diff is too large (${f.lines} lines). Open it in the editor.`));
    else if (collapsed) bodyEl.append(h('div', { class: 'hunk' }, h('button', { class: 'small', onclick: () => { C.collapsed.delete(f.path); C.open.add(f.path); again(); } }, `Show ${f.lines} lines`)));
    else {
      for (const hk of f.hunks) {
        bodyEl.append(h('div', { class: 'hunk' }, `@@ -${hk.oldStart},${hk.oldLines} +${hk.newStart},${hk.newLines} @@`));
        for (const l of hk.lines) {
          const side = l.kind === '-' ? 'LEFT' : 'RIGHT'; const no = side === 'LEFT' ? l.oldNo : l.newNo;
          bodyEl.append(h('div', { class: `row${inSel(f, side, no) ? ' sel' : ''}` },
            h('span', { class: 'num', title: l.oldNo ? 'Comment on the old line' : null, onclick: (e) => pick(f, hk, l, side, e) }, l.oldNo ?? ''),
            h('span', { class: 'num', title: l.newNo ? 'Comment on this line (shift-click another for a range)' : null, onclick: (e) => pick(f, hk, l, side, e) }, l.newNo ?? ''),
            h('span', { class: `ln ${l.kind === '+' ? 'add' : l.kind === '-' ? 'del' : ''}` }, lineText(l))));
          const here = inline.get(`${f.path}|${side}|${no}`) || [];
          if (here.length) bodyEl.append(h('div', { class: 'inlineCards' }, here.map((c) => changeCard(c, x))));
          if (C.newAt && !C.newAt.file && C.newAt.path === f.path && C.newAt.side === side && C.newAt.line === no) bodyEl.append(h('div', { class: 'inlineCards' }, newChangeBox(x)));
        }
      }
    }
    return h('div', { class: 'diff', id: `f-${encodeURIComponent(f.path)}` },
      h('div', { class: 'diffHead' },
        h('button', { class: 'small ghost twisty', title: collapsed ? 'Expand' : 'Collapse', onclick: () => { if (collapsed) { C.collapsed.delete(f.path); C.open.add(f.path); } else { C.collapsed.add(f.path); C.open.delete(f.path); } again(); } }, collapsed ? '▸' : '▾'),
        chip(f.untracked ? 'untracked' : f.status, f.untracked ? 'warn' : ''), h('span', {}, f.path), f.oldPath && f.oldPath !== f.path && f.status === 'renamed' ? h('span', { class: 'muted' }, `← ${f.oldPath}`) : null,
        h('span', { class: 'grow' }),
        h('button', { class: 'small ghost', onclick: () => { C.newAt = { path: f.path, side: 'RIGHT', line: null, start: null, code: null, file: true }; C.newText = ''; again(); } }, 'Comment on file')),
      C.newAt?.file && C.newAt.path === f.path ? h('div', { class: 'inlineCards' }, newChangeBox(x)) : null,
      fileCs.length ? h('div', { class: 'inlineCards' }, fileCs.map((c) => changeCard(c, x))) : null,
      bodyEl);
  };

  const scopeSel = h('select', { title: 'Not pushed yet: unpushed commits and uncommitted changes against the PR head (or the pushed branch). Uncommitted only: against HEAD. Whole branch: against the merge base with the base branch.', onchange: (e) => { C.scope = e.target.value; storage('pdk-chg-scope', C.scope); renderItem(main, x.id, { keepScroll: false }); } },
    Object.entries(d.scopes || {}).map(([k, t]) => h('option', { value: k, selected: k === C.scope }, t)));
  fill(body,
    h('div', { class: 'toolbar' }, scopeSel,
      h('button', { class: 'ghost', title: 'Read the worktree again', onclick: (e) => run(null, async () => again(), e.target) }, 'Refresh'),
      h('span', { class: 'grow' }),
      h('button', { class: 'primary', disabled: !drafts.length, title: 'Type the draft comments into the PR\'s Claude session (started when its window is closed). It revises the changes without committing and marks each comment addressed with a note.',
        onclick: () => openSend(x, 'revisit', { comments: drafts.map((c) => c.id) }) }, drafts.length ? `Send ${drafts.length} comment${drafts.length > 1 ? 's' : ''} to Claude…` : 'Send comments to Claude…'),
      h('button', { disabled: !d.dirty, title: 'Ask the session to commit the uncommitted changes (revisions of unpushed commits are folded into them)', onclick: () => openSend(x, 'commit') }, 'Commit…'),
      h('button', { title: 'Push from the Branch & CI tab', onclick: () => { location.hash = `#/item/${x.id}/branch`; } }, 'Push…')),
    d.error ? h('div', { class: 'lintBox' }, d.error) : null,
    h('p', { class: 'small muted' },
      `${d.files.length} file${d.files.length === 1 ? '' : 's'}, +${add} −${del} against ${d.baseLabel || '?'}`,
      d.commits?.length ? ` · ${d.commits.length} commit${d.commits.length > 1 ? 's' : ''}` : '', d.dirty ? ` · ${d.dirty} uncommitted` : ' · nothing uncommitted',
      sent.length ? ` · ${sent.length} comment${sent.length > 1 ? 's' : ''} with Claude` : '',
      '. Click a line number to comment; shift-click another line for a range.'),
    d.behindPr ? h('div', { class: 'warnings' }, `The worktree is ${d.behindPr} commit(s) behind the PR head (pushed from elsewhere): the diff shows those commits reversed. Fast-forward it on the Branch & CI tab.`) : null,
    d.skipped?.length ? h('div', { class: 'small muted' }, `Untracked files not shown (too large or too many): ${d.skipped.slice(0, 10).join(', ')}${d.skipped.length > 10 ? ' …' : ''}`) : null,
    d.commits?.length ? h('details', { class: 'small' }, h('summary', { class: 'muted' }, `Commits in this diff (${d.commits.length})`),
      h('ul', { class: 'checks mono' }, d.commits.map((c) => h('li', {}, `${c.sha.slice(0, 10)} ${c.subject} `, h('span', { class: 'muted' }, c.when))))) : null,
    elsewhere.length || doneN ? h('div', { class: 'panel chgElsewhere' },
      h('div', { class: 'toolbar small' }, h('b', {}, elsewhere.length ? `Comments not on a line of this diff (${elsewhere.length})` : 'Comments'),
        h('span', { class: 'muted' }, elsewhere.length ? 'the line changed since, or another scope' : ''), h('span', { class: 'grow' }),
        doneN ? h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: C.showDone, onchange: (e) => { C.showDone = e.target.checked; again(); } }), `show addressed (${doneN})`) : null,
        doneN ? h('button', { class: 'small ghost', onclick: () => run((r) => `Cleared ${r.removed}`, () => action('change-comments-clear', { id: x.id })).then(again) }, 'Clear addressed') : null),
      elsewhere.map((c) => changeCard(c, x, { snippet: true }))) : null,
    d.files.length ? d.files.map(fileView) : h('div', { class: 'empty' }, C.scope === 'local' ? 'Nothing local: the worktree matches what is pushed. Pick "Whole branch vs base" to comment on all of it.' : 'No changes.'));
}

/** "N to push", with the commits that came from merging the base counted apart (they are not new work). */
const aheadChip = (st) => (st.aheadFromBase ? chip(`${st.ahead - st.aheadFromBase} to push (+${st.aheadFromBase} from the base)`, 'warn',
  `${st.ahead - st.aheadFromBase} commit(s) of this branch (merge commits included) and ${st.aheadFromBase} commit(s) already on ${st.baseRef}, brought in by merging it; they do not add to the PR's diff`)
  : chip(`${st.ahead} to push`, 'warn'));

async function renderBranch(body, v) {
  const x = v.item; const main = $('#main');
  fill(body, h('div', { class: 'muted' }, 'Reading the worktree…'));
  const st = x.worktreeFull ? await api(`branch?id=${x.id}`).catch((e) => ({ error: e.message })) : { exists: false };
  const checks = x.facts?.checks || {};
  const canPush = st.exists && (x.number ? st.ahead > 0 : true);
  fill(body, 
    h('div', { class: 'cols' },
      h('div', {},
        h('div', { class: 'panel' }, h('h2', {}, 'Worktree'),
          !st.exists ? h('p', { class: 'muted' }, st.missing ? `The worktree ${st.path} is gone.` : st.error || 'No worktree yet.')
            : [h('div', { class: 'kv' },
              h('span', {}, 'Path'), h('span', { class: 'pathline' }, st.path),
              h('span', {}, 'Branch'), h('span', {}, h('code', {}, st.branch || 'detached HEAD'), st.wrongBranch ? chip(`pushes to ${x.branch}`, 'info', 'This worktree has the PR under another branch name (or detached); Push sends HEAD to the PR branch') : null),
              h('span', {}, 'HEAD'), h('span', { class: 'mono' }, String(st.head).slice(0, 12)),
              x.number ? [h('span', {}, 'vs PR head'), h('span', {}, st.unknown ? h('span', { class: 'muted' }, st.unknown)
                : st.ahead === 0 && st.behind === 0 ? chip('same as the PR', 'ok') : [st.ahead ? aheadChip(st) : null, ' ', st.behind ? chip(`${st.behind} behind the PR`, 'bad', 'pushed from elsewhere') : null])]
                : [h('span', {}, 'Pushed'), h('span', {}, st.pushed ? (st.ahead ? aheadChip(st) : chip('up to date', 'ok')) : chip('not pushed yet', 'local'))],
              h('span', {}, 'Changes'), h('span', {}, st.dirtyCount ? chip(`${st.dirtyCount} uncommitted`, 'warn', st.dirty.join('\n')) : chip('clean', 'ok')),
              st.baseRef ? [h('span', {}, 'Base'), h('span', {}, h('code', {}, st.baseRef), ' ', st.behindBase ? chip(`${st.behindBase} commits behind (as of the last fetch)`, st.behindBase > 50 ? 'warn' : '') : chip('up to date', 'ok'))] : null),
            h('div', { class: 'toolbar' },
              h('button', { class: 'primary', disabled: !canPush, title: x.number ? 'git push (fast-forward only) to the PR branch' : 'git push -u to the branch\'s push remote (your fork)',
                onclick: (e) => { if (confirm(`Push ${st.branch} (${String(st.head).slice(0, 10)})${st.ahead ? `, ${st.ahead - (st.aheadFromBase || 0)} new commit(s)${st.aheadFromBase ? ` and ${st.aheadFromBase} from the base brought in by merging it` : ''}` : ''}?`)) run((r) => `Pushed to ${r.remote}`, () => action('push', { id: x.id }), e.target).then(() => renderItem(main, x.id)).catch((err) => { if (err.code === 'REJECTED') toast('The push was rejected (not a fast-forward). Pull the PR head first, or force with lease if you rewrote history.', true); }); } }, x.number ? 'Push' : 'Push branch'),
              x.number && st.behind > 0 && !st.ahead ? h('button', { title: 'Fetch and fast-forward the worktree to the PR head', onclick: (e) => run('Fast-forwarded to the PR head', () => action('pull', { id: x.id }), e.target).then(() => renderItem(main, x.id)) }, 'Fast-forward to the PR head') : null,
              x.number && st.ahead > 0 && st.behind > 0 ? h('button', { class: 'danger', title: 'git push --force-with-lease against the PR head the desk knows', onclick: (e) => { if (confirm(`Force-push ${st.branch}? The PR's ${st.behind} commit(s) not in your branch are replaced (lease on ${String(x.head).slice(0, 10)}).`)) run((r) => `Force-pushed to ${r.remote}`, () => action('push', { id: x.id, force: true }), e.target).then(() => renderItem(main, x.id)); } }, 'Force push (lease)') : null,
              h('button', { class: 'ghost', onclick: () => openSend(x, 'merge') }, 'Merge latest base…'),
              x.state === 'LOCAL' ? h('button', { onclick: () => openSend(x, 'create-pr') }, 'Create PR…') : null),
            st.commits?.length ? [h('h3', {}, `Commits on top of ${st.baseRef}`), h('ul', { class: 'checks mono' }, st.commits.map((c) => h('li', {}, `${c.sha.slice(0, 10)} ${c.subject} `, h('span', { class: 'muted' }, c.when))))] : null])),
      h('div', { class: 'side' },
        x.number ? ciPanel(x, v, checks) : null,
        x.number ? h('div', { class: 'panel' }, h('h2', {}, 'Reviews'),
          x.reviewers.length ? h('ul', { class: 'checks' }, x.reviewers.map((r) => h('li', {}, `${r.login}: `, chip(r.state.toLowerCase().replace('_', ' '), r.state)))) : h('p', { class: 'small muted' }, 'No reviews yet.'),
          x.requested.length ? h('p', { class: 'small' }, `Requested: ${x.requested.join(', ')}`) : null) : null)));
}

// --- CI: investigate and fix (one round in the session), or take it to green (a watch the desk runs) ---
const CI_STATUS = {
  ci: ['watching the checks', 'running'], fixing: ['Claude is on the failures', 'running'], investigating: ['Claude is investigating', 'running'],
  rerun: ['rerunning the failed jobs', 'running'], decision: ['needs your decision', 'answer'], green: ['green', 'ok'], stopped: ['stopped', ''], idle: ['', ''],
};
const ciStatusText = (s) => (s.status === 'push' ? (s.autoPush ? 'pushing the fix' : 'fix committed: push it (Branch)') : CI_STATUS[s.status]?.[0] || s.status);
const ciStatusChip = (s) => chip(ciStatusText(s), s.status === 'push' && !s.autoPush ? 'answer' : CI_STATUS[s.status]?.[1] || 'running');
const OUTCOME = { fixed: ['fixed', 'ok'], flaky: ['flaky / unrelated', 'warn'], decide: ['asks you', 'answer'], none: ['nothing to do', ''] };

function ciPanel(x, v, checks) {
  const main = $('#main'); const s = v.ci || {}; const reload = () => renderItem(main, x.id, { keepScroll: true });
  const conflict = x.mergeable === 'CONFLICTING';
  const q = s.question;
  const answerBox = q ? (() => {
    const ta = h('textarea', { rows: 3, placeholder: 'Or tell Claude what to do (typed into its session)' });
    const answer = (args, btn) => run('Answered', () => action('ci-answer', { id: x.id, ...args }), btn).then(reload);
    return h('div', { class: 'ciQuestion' },
      h('div', { class: 'small' }, h('b', {}, q.by === 'claude' ? 'Claude asks' : 'The desk asks'), ' ', h('span', { class: 'muted' }, ago(q.at))),
      md(q.text),
      h('div', { class: 'toolbar' }, (q.options || []).map((o) => h('button', { class: o.action === 'stop' ? 'ghost' : '', title: o.action === 'send' ? 'Send this choice to the Claude session' : null,
        onclick: (e) => answer(o.action === 'send' ? { answer: 'send', text: o.label } : { answer: o.action }, e.target) }, o.label))),
      q.by === 'claude' || s.watch ? [ta, h('div', { class: 'toolbar' }, h('button', { class: 'primary', onclick: (e) => answer({ answer: 'send', text: ta.value }, e.target) }, 'Send to Claude'))] : null);
  })() : null;
  const r = s.report;
  return h('div', { class: 'panel' }, h('h2', {}, 'CI'),
    h('div', {}, ciChip(x) || chip('no checks'), ' ', conflict ? chip('conflicts with the base', 'CONFLICTING') : null),
    checks.failing?.length ? h('ul', { class: 'checks' }, checks.failing.map((c) => h('li', {}, c.url ? ext(c.url, c.name) : c.name)))
      : h('p', { class: 'small muted' }, `${checks.total || 0} checks${checks.pending ? `, ${checks.pending} pending` : ''}.`),
    x.state === 'OPEN' ? h('div', { class: 'toolbar' },
      checks.failing?.length || conflict ? h('button', { title: 'One round in the PR\'s Claude session: find out why each check fails, fix small issues this change caused with a new commit, and report back (a larger decision comes back to you as a question). Nothing is pushed.',
        onclick: () => openSend(x, 'ci') }, 'Investigate CI and fix…') : null,
      s.watch ? h('button', { class: 'ghost', onclick: (e) => run('Stopped', () => action('ci-stop', { id: x.id }), e.target).then(reload) }, 'Stop taking CI to green')
        : h('button', { class: 'primary', title: 'Poll the checks and fix each new failure in the session until CI is green', onclick: () => openCiWatch(x) }, 'Take CI to green…'),
      v.ci?.runs?.length ? h('button', { class: 'ghost', title: `gh run rerun --failed for run${v.ci.runs.length > 1 ? 's' : ''} ${v.ci.runs.join(', ')}`,
        onclick: (e) => { if (confirm(`Rerun the failed jobs of ${v.ci.runs.length} workflow run(s) on GitHub?`)) run((res) => (res.done.length ? `Reran ${res.done.length} run(s)${res.errors.length ? `; ${res.errors.join('; ')}` : ''}` : `Nothing reran: ${res.errors.join('; ')}`), () => action('ci-rerun', { id: x.id }), e.target).then(reload); } }, 'Rerun failed jobs') : null) : null,
    s.watch || ['green', 'stopped', 'investigating'].includes(s.status) || q ? h('div', { class: 'ciWatch small' },
      s.watch ? [h('b', {}, 'Taking CI to green: '), ciStatusChip(s), ` round ${s.rounds} of ${s.maxRounds}`, h('div', { class: 'muted' }, [s.autoPush ? 'pushes the fixes' : 'you push the fixes', s.rerunFlaky ? 'reruns flaky jobs' : 'asks before rerunning'].join(' · '), ` · since ${ago(s.since)}`)]
        : s.status !== 'idle' && s.status !== 'decision' ? [ciStatusChip(s), ' ', !s.watch && ['green', 'stopped'].includes(s.status) ? h('button', { class: 'small ghost', onclick: (e) => run(null, () => action('ci-dismiss', { id: x.id }), e.target).then(reload) }, 'Clear') : null] : null) : null,
    answerBox,
    r ? h('div', { class: 'ciReport' }, h('div', { class: 'small' }, h('b', {}, 'Claude\'s last report '), chip(OUTCOME[r.outcome]?.[0] || r.outcome, OUTCOME[r.outcome]?.[1] || ''), ' ', h('span', { class: 'muted' }, ago(r.at))),
      r.summary && !(q && q.by === 'claude') ? h('div', { class: 'small' }, md(r.summary)) : null) : null,
    s.log?.length ? h('details', { class: 'small' }, h('summary', {}, `CI log (${s.log.length})`), h('ul', { class: 'checks' }, s.log.slice().reverse().map((l) => h('li', {}, h('span', { class: 'muted' }, `${ago(l.at)} `), l.text)))) : null,
    x.url ? h('p', { class: 'small' }, ext(`${x.url}/checks`, 'All checks on GitHub ↗')) : null);
}

function openCiWatch(x) {
  const box = (checked) => h('input', { type: 'checkbox', checked });
  const push = box(true); const rerun = box(true);
  const max = h('input', { type: 'number', min: '1', max: '20', value: '5', class: 'num' });
  const d = h('dialog', {},
    h('h2', {}, `Take CI to green on ${short(x)}`),
    h('p', { class: 'small' }, 'The desk polls the PR\'s checks. Each new failure goes to the PR\'s Claude session, which fixes the small issues this change caused with a new commit and reports back. Flaky or unrelated failures need no code change. A fix that needs a larger decision (another approach, loosening or skipping a test, work outside the PR) comes back here as a question for you. Claude itself never pushes, reruns or posts.'),
    h('div', { class: 'ciOpts' },
      h('label', {}, push, ' Push the fix commits Claude reports (fast-forward to the PR branch, never forced)'),
      h('label', {}, rerun, ' Rerun the failed jobs Claude finds flaky or unrelated (else ask me)'),
      h('label', {}, 'Ask me after ', max, ' rounds')),
    h('menu', {}, h('button', { class: 'ghost', onclick: () => d.close() }, 'Cancel'),
      h('button', { class: 'primary', onclick: (e) => run((s) => `Taking CI to green: ${ciStatusText(s)}`, () => action('ci-watch', { id: x.id, autoPush: push.checked, rerunFlaky: rerun.checked, maxRounds: Number(max.value) || 5 }), e.target)
        .then(() => { d.close(); renderItem($('#main'), x.id, { keepScroll: true }); }) }, 'Start')));
  d.addEventListener('close', () => d.remove());
  document.body.append(d); d.showModal();
}

function renderSession(body, v) {
  const x = v.item; const t = v.tmux; const main = $('#main');
  const pre = h('pre', { class: 'peek' }, t.alive ? 'Loading…' : 'No tmux window is open for this item.');
  fill(body, 
    h('div', { class: 'panel' },
      h('div', { class: 'kv' },
        h('span', {}, 'tmux'), h('span', {}, t.alive ? [chip('window open', 'open'), ` ${t.session}:${t.window}`, t.claude ? '' : ' (Claude\'s pane is closed)'] : chip('no window')),
        h('span', {}, 'Conversation'), h('span', { class: 'mono small' }, t.conversation || '—', t.resumable ? ' (resumable)' : ''),
        t.promptState ? [h('span', {}, 'Prompt'), h('span', {}, chip(t.promptState, t.promptState === 'sent' ? 'ok' : 'warn'),
          ['not-ready', 'failed'].includes(t.promptState) ? h('button', { class: 'small', title: 'Claude did not show its input box in time (a trust or login question?). Deal with the window, then send.', onclick: (e) => run((r) => `Prompt ${r.state}`, () => action('send-prompt', { id: x.id, now: true }), e.target).then(() => renderItem(main, x.id)) }, 'Send the waiting prompt now') : null)] : null,
        t.dirConversations?.length ? [h('span', {}, 'In this dir'), h('span', { class: 'small muted' }, t.dirConversations.map((c) => `${c.id.slice(0, 8)} (${ago(c.at)})`).join(', '))] : null),
      h('div', { class: 'toolbar' }, sessionButtons(x, v), t.alive ? h('button', { class: 'small ghost danger', onclick: () => { if (confirm('Close the tmux window? The conversation can be resumed later.')) run('Window closed', () => action('close-window', { id: x.id })).then(() => renderItem(main, x.id)); } }, 'Close window') : null)),
    h('h3', {}, 'Claude\'s pane (live)'), pre);
  if (!t.alive) return;
  const tick = async () => {
    if (S.view !== 'item' || S.tab !== 'session') { clearInterval(S.peekTimer); return; }
    if (S.item?.tmux?.promptState === 'waiting' && (S.peekN = (S.peekN || 0) + 1) % 2 === 0) {
      const nv = await api(`item?id=${x.id}`).catch(() => null);
      if (nv && nv.tmux.promptState !== 'waiting') { clearInterval(S.peekTimer); return renderItem(main, x.id); }
    }
    try { const p = await api(`peek?id=${x.id}&lines=120`); const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30; pre.textContent = p.alive ? (p.text || '(empty)') : 'The window was closed.'; if (atBottom) pre.scrollTop = pre.scrollHeight; } catch { /* keep */ }
  };
  tick(); S.peekTimer = setInterval(tick, 2500);
}

function renderEvents(body, events) {
  fill(body, h('div', { class: 'feed' }, events.length ? events.map((e) => h('div', { class: `ev ${e.level}` },
    h('span', { class: 'small muted' }, new Date(e.at).toLocaleString()), h('span', { class: 'evRef small' }, e.item_id ? h('a', { href: `#/item/${e.item_id}` }, e.number ? `${e.repo}#${e.number}` : e.branch || `item ${e.item_id}`) : ''), h('span', { class: 'evMsg' }, e.message)))
    : h('div', { class: 'empty' }, 'Nothing yet.')));
}

// --- jobs, activity ---
async function showLog(id) {
  const d = $('#logDialog'); $('#logTitle').textContent = `Job ${id}`; const pre = $('#logBody'); fill(pre, );
  let offset = 0;
  const pull = async () => {
    const r = await api(`job-log?id=${id}&offset=${offset}`); offset = r.offset;
    for (const l of r.lines) pre.append(h('div', { class: l.kind }, l.text));
    pre.scrollTop = pre.scrollHeight;
  };
  await pull(); const t = setInterval(() => (d.open ? pull().catch(() => {}) : clearInterval(t)), 3000);
  $('#logClose').onclick = () => d.close();
  d.showModal();
}
async function renderJobs(main) {
  const list = await api('jobs');
  fill(main, h('div', { class: 'pageHead' }, h('h1', {}, 'Jobs'), h('span', { class: 'muted small' }, 'Headless Claude runs that draft answers. Sessions you work in live in tmux, not here.')),
    list.length ? h('table', {}, h('thead', {}, h('tr', {}, ['Job', 'Item', 'Status', 'Result', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, list.map((j) => h('tr', { class: 'row' }, h('td', {}, `${j.id} ${j.type}`), h('td', {}, h('a', { href: `#/item/${j.item_id}` }, `item ${j.item_id}`)),
        h('td', {}, chip(j.status, j.status), h('div', { class: 'small muted' }, ago(j.finished_at || j.started_at || j.created_at))),
        h('td', { class: 'small' }, j.result?.summary || j.result?.error || ''), h('td', {}, h('button', { class: 'small', onclick: () => showLog(j.id) }, 'Log'),
          ['queued', 'running'].includes(j.status) ? h('button', { class: 'small ghost', onclick: () => run('Cancelled', () => action('cancel-job', { job: j.id })).then(() => renderJobs(main)) }, 'Cancel') : null))))) : h('div', { class: 'empty' }, 'No jobs yet.'));
}
async function renderActivity(main) {
  const ev = await api('events'); const body = h('div', {});
  fill(main, h('div', { class: 'pageHead' }, h('h1', {}, 'Activity')), body);
  renderEvents(body, ev);
}

// --- terminals: every Claude session in a tmux pane ---
const TERM_STATE = {
  idle: ['idle', 'ok', 'At an empty input box: a command can be typed in.'],
  typing: ['text in input', 'warn', 'Something is typed in the input box: left alone so the draft is not lost.'],
  busy: ['working', 'running', 'A turn is running: left alone.'],
  question: ['question open', 'warn', 'A question, a permission prompt or a menu is open: left alone.'],
  unknown: ['no input box', '', 'The screen does not show Claude\'s input box: left alone.'],
};
function peekPane(p) {
  const d = $('#logDialog'); const pre = $('#logBody');
  $('#logTitle').textContent = `${p.name} (${p.target} ${p.pane}), live view`;
  const pull = async () => {
    try { const r = await api(`terminal-peek?pane=${encodeURIComponent(p.pane)}&lines=150`); pre.textContent = r.alive ? r.text : 'The pane is closed.'; pre.scrollTop = pre.scrollHeight; }
    catch (e) { pre.textContent = e.message; }
  };
  pull(); const t = setInterval(() => (d.open ? pull() : clearInterval(t)), 2000);
  $('#logClose').onclick = () => d.close();
  d.showModal();
}
async function renderTerminals(main) {
  const [list, closed] = await Promise.all([api('terminals'), api('terminals-closed')]);
  const idle = list.filter((p) => p.state === 'idle');
  const restartable = idle.filter((p) => p.restart);
  const waiting = list.filter((p) => p.restart && p.state !== 'idle');
  const sendTo = async (kind, panes, btn) => {
    const r = await run(null, () => action('terminals-send', { kind, panes }), btn).catch(() => null);
    if (!r) return;
    const skipped = r.skipped.length ? `; skipped ${r.skipped.length} that stopped being idle (${r.skipped.map((x) => `${x.target} ${x.why}`).join(', ')})` : '';
    toast(`Typed ${r.command} into ${r.sent.length} session${r.sent.length === 1 ? '' : 's'}${skipped}`);
    setTimeout(() => S.view === 'terminals' && renderTerminals(main), 1500);
  };
  const closePane = async (p, btn) => {
    const warn = p.state === 'idle' ? '' : `\n\nIt is not idle (${(TERM_STATE[p.state] || TERM_STATE.unknown)[0]}): a running turn, typed text or an open question is lost.`;
    if (!confirm(`Close the Claude session in ${p.name} (${p.target} ${p.pane})? The conversation is kept and can be resumed.${warn}`)) return;
    const r = await run(null, () => action('terminal-close', { pane: p.pane, force: p.state !== 'idle' }), btn).catch(() => null);
    if (r) { toast(r.closed === 'window' ? 'Closed the tmux window' : 'Closed the pane'); renderTerminals(main); }
  };
  const confirmSend = (kind, panes, what, btn) => { if (confirm(`Type ${kind === 'restart' ? '/restart' : '/model default'} into ${what}?`)) sendTo(kind, panes, btn); };
  fill(main,
    h('div', { class: 'pageHead' }, h('h1', {}, 'Terminals'),
      h('span', { class: 'muted small' }, 'Claude Code sessions in tmux panes, the desk\'s and any other. A command is typed only into a session that is idle at an empty input box; each one is checked again just before typing.'),
      h('button', { onclick: () => renderTerminals(main), class: 'ghost' }, 'Refresh')),
    h('div', { class: 'panel' },
      h('p', {}, `${list.length} session${list.length === 1 ? '' : 's'}, ${idle.length} idle. ${list.filter((p) => p.restart).length} ask for /restart to apply an installed update`,
        waiting.length ? `; ${waiting.length} of them are not idle and are left until they are.` : '.'),
      h('div', { class: 'row-actions' },
        h('button', { disabled: !restartable.length, title: 'Types /restart into each idle session whose status line says "/restart to apply". Claude restarts and resumes the same conversation.',
          onclick: (e) => confirmSend('restart', restartable.map((p) => p.pane), `${restartable.length} idle session(s) that ask for it`, e.target) }, `Restart idle sessions that need it (${restartable.length})`),
        ' ',
        h('button', { disabled: !idle.length, title: 'Types /model default into every idle session, so it uses the default model again after a model upgrade.',
          onclick: (e) => confirmSend('model-default', idle.map((p) => p.pane), `${idle.length} idle session(s)`, e.target) }, `/model default in idle sessions (${idle.length})`))),
    list.length ? h('table', {}, h('thead', {}, h('tr', {}, ['Pane', 'Window', 'State', 'Update', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, list.map((p) => {
        const [label, cls, help] = TERM_STATE[p.state] || TERM_STATE.unknown;
        return h('tr', { class: 'row' },
          h('td', { class: 'small' }, `${p.target} ${p.pane}`),
          h('td', {}, p.item ? h('a', { href: `#/item/${p.item}` }, p.name) : p.name, h('div', { class: 'small muted' }, p.cwd || '')),
          h('td', {}, chip(label, cls, help)),
          h('td', {}, p.restart ? chip('/restart to apply', 'warn') : ''),
          h('td', {},
            h('button', { class: 'small', title: 'Switch to this pane in tmux', onclick: (e) => run('Switched to the pane in tmux', () => action('terminal-show', { pane: p.pane }), e.target) }, 'Show'),
            h('button', { class: 'small ghost', title: 'What the pane shows, refreshed live', onclick: () => peekPane(p) }, 'Peek'),
            p.item ? h('button', { class: 'small ghost', title: 'A shell in the worktree, in a pane split beside Claude', onclick: (e) => run('Shell pane selected in tmux', () => action('shell', { id: p.item }), e.target) }, 'Shell') : null,
            h('button', { class: 'small ghost', title: 'End this Claude session (the conversation is kept and can be resumed); the window goes too when only a worktree shell is left in it', onclick: (e) => closePane(p, e.target) }, 'Close'),
            p.state === 'idle' ? [
              p.restart ? h('button', { class: 'small', onclick: (e) => sendTo('restart', [p.pane], e.target) }, 'Restart') : null,
              h('button', { class: 'small ghost', onclick: (e) => sendTo('model-default', [p.pane], e.target) }, '/model default')] : null));
      }))) : h('div', { class: 'empty' }, 'No Claude sessions in tmux.'),
    closed.length ? h('div', { class: 'panel' }, h('h2', {}, 'Recently closed'),
      h('p', { class: 'small muted' }, 'Sessions closed here. Resume opens the same conversation again in a new tmux window: a PR\'s through its Start, any other with claude --resume in its directory.'),
      h('table', {}, h('thead', {}, h('tr', {}, ['Closed', 'Window', 'Conversation', ''].map((t) => h('th', {}, t)))),
        h('tbody', {}, closed.map((e) => h('tr', { class: 'row' },
          h('td', { class: 'small' }, ago(e.at)),
          h('td', {}, e.item ? h('a', { href: `#/item/${e.item}` }, e.name) : e.name, h('div', { class: 'small muted' }, e.cwd || '')),
          h('td', { class: 'small' }, e.title || '', h('div', { class: 'muted' }, e.conversation ? e.conversation.slice(0, 8) : 'not known')),
          h('td', {},
            h('button', { class: 'small', disabled: !e.conversation && !e.item, title: 'Open the conversation again in a new tmux window',
              onclick: (ev) => run((r) => (r.started ? 'Resumed in a new tmux window' : 'Already open: switched to its tmux window'), () => action('terminal-resume', { at: e.at }), ev.target).then(() => setTimeout(() => renderTerminals(main), 1500), () => {}) }, 'Resume'),
            h('button', { class: 'small ghost', title: 'Remove it from this list', onclick: (ev) => run(null, () => action('terminal-forget', { at: e.at }), ev.target).then(() => renderTerminals(main), () => {}) }, 'Forget'))))))) : null);
}

// --- settings ---
async function renderSettings(main) {
  const st = S.state;
  const repoPanel = (r) => {
    const f = {};
    const remoteSel = (name, val) => (f[name] = h('select', {}, h('option', { value: '' }, '—'), r.remotes.map((x) => h('option', { value: x.name, selected: x.name === val }, `${x.name} (${x.slug || x.url})`))));
    return h('div', { class: 'panel repoPanel' },
      h('div', { class: 'repoHead' }, h('h2', {}, r.slug), r.enabled ? chip('followed', 'ok') : chip('off'), r.synced_at ? h('span', { class: 'small muted' }, `synced ${ago(r.synced_at)}`) : null,
        r.sync_error ? h('span', { class: 'small bad' }, r.sync_error) : null),
      h('div', { class: 'grid2' },
        h('label', { class: 'block' }, 'Local checkout (worktrees are added to it)', f.checkout = h('input', { value: r.checkout || '', placeholder: '~/workspace/repo' })),
        h('label', { class: 'block' }, 'Worktree root (default <checkout>/.claude/worktrees)', f.worktreeRoot = h('input', { value: r.config.worktreeRoot || '' })),
        h('label', { class: 'block' }, 'Upstream remote (base branches are fetched from it)', remoteSel('upstream_remote', r.upstream_remote)),
        h('label', { class: 'block' }, 'Push remote for new branches (your fork)', remoteSel('push_remote', r.push_remote)),
        h('label', { class: 'block' }, 'Default base branch', f.baseBranch = h('input', { value: r.config.baseBranch || '', placeholder: 'master' })),
        h('label', { class: 'block' }, 'Ignore comments from (bots are ignored already), comma separated', f.ignore = h('input', { value: (r.config.ignoreAuthors || []).join(', ') }))),
      h('label', { class: 'block' }, 'Instructions for Claude on this repository\'s PRs (go into the brief, the session prompts and the drafting jobs)',
        f.instructions = h('textarea', { rows: 5, placeholder: 'e.g. rules for PR text, where to push, what never to do', value: r.config.instructions || '' })),
      h('label', { class: 'block' }, 'Context command (its output adds context for one PR or piece of work; it gets PDK_REPO, PDK_PR, PDK_PR_URL, PDK_BRANCH, PDK_BASE, PDK_HEAD, PDK_WORKTREE, PDK_ITEM)',
        f.contextCommand = h('input', { value: r.config.contextCommand || '', placeholder: 'optional shell command, run in the worktree' })),
      h('div', { class: 'toolbar' },
        h('button', { class: 'primary', onclick: (e) => run('Saved', () => action('repo', { slug: r.slug, checkout: f.checkout.value, upstream_remote: f.upstream_remote.value, push_remote: f.push_remote.value, enabled: true,
          config: { worktreeRoot: f.worktreeRoot.value.trim(), baseBranch: f.baseBranch.value.trim(), ignoreAuthors: f.ignore.value.split(',').map((s) => s.trim()).filter(Boolean),
            instructions: f.instructions.value.trim(), contextCommand: f.contextCommand.value.trim() } }), e.target).then(render) }, 'Save'),
        h('button', { onclick: (e) => run('Synced', () => action('sync', { repo: r.slug }), e.target).then(render) }, 'Sync now'),
        r.enabled ? h('button', { class: 'ghost', onclick: () => run('No longer followed', () => action('remove-repo', { slug: r.slug })).then(render) }, 'Stop following') : null));
  };
  const s = st.settings;
  const set = {};
  const cand = h('ul', { class: 'dlist' }, h('li', { class: 'muted' }, 'Loading the repositories where you have open PRs…'));
  const add = { slug: h('input', { placeholder: 'owner/name' }), checkout: h('input', { placeholder: '~/workspace/clone (optional, needed for worktrees)' }) };
  fill(main, 
    h('div', { class: 'pageHead' }, h('h1', {}, 'Settings')),
    h('div', { class: 'panel' }, h('h2', {}, 'Desk'),
      h('div', { class: 'grid2' },
        h('label', { class: 'block' }, 'tmux session for Claude windows', set.tmuxSession = h('select', {}, h('option', { value: '' }, 'the attached session'),
          (st.tmux.sessions || []).map((x) => h('option', { value: x.name, selected: x.name === s.tmuxSession }, `${x.name}${x.attached ? ' (attached)' : ''}`)))),
        h('label', { class: 'block' }, 'Model for interactive sessions (empty: your default)', set.sessionModel = h('input', { value: s.sessionModel || '', placeholder: 'opus' })),
        h('label', { class: 'block' }, '"Draft answers" runs in', set.answersIn = h('select', {},
          h('option', { value: 'session', selected: s.answersIn !== 'headless' }, 'the PR\'s Claude session (same context as the changes)'),
          h('option', { value: 'headless', selected: s.answersIn === 'headless' }, 'a separate headless Claude job (read-only)'))),
        h('label', { class: 'block' }, 'Model for headless jobs', set.workerModel = h('input', { value: s.workerModel || '' })),
        h('label', { class: 'block' }, 'Jobs at a time', set.maxWorkers = h('input', { type: 'number', min: 1, max: 6, value: s.maxWorkers })),
        h('label', { class: 'block' }, 'Sync every N minutes (0: only on demand)', set.syncMinutes = h('input', { type: 'number', min: 0, value: s.syncMinutes })),
        h('label', { class: 'block' }, 'Branch name prefix for new work', set.branchPrefix = h('input', { value: s.branchPrefix || '', placeholder: 'lh-' }))),
      st.tmux.error ? h('div', { class: 'warnings' }, st.tmux.error) : null,
      h('button', { class: 'primary', onclick: (e) => run('Saved', () => action('settings', Object.fromEntries(Object.entries(set).map(([k, el]) => [k, el.value]))), e.target).then(render) }, 'Save')),
    st.repos.map(repoPanel),
    h('div', { class: 'panel' }, h('h2', {}, 'Follow a repository'),
      h('div', { class: 'formGrid' }, h('label', {}, 'Repository', add.slug), h('label', {}, 'Local checkout', add.checkout),
        h('button', { class: 'primary', onclick: (e) => run('Added; syncing', () => action('repo', { add: true, slug: add.slug.value.trim(), checkout: add.checkout.value.trim() }).then(() => action('sync', { repo: add.slug.value.trim() })), e.target).then(render) }, 'Add')),
      h('h3', {}, 'Where you have open PRs'), cand));
  api('candidates').then((list) => {
    const known = new Set(st.repos.filter((r) => r.enabled).map((r) => r.slug));
    fill(cand, ...list.filter((c) => !known.has(c.slug)).map((c) => h('li', {}, h('span', { class: 'grow' }, `${c.slug} `, h('span', { class: 'muted small' }, `${c.n} open`)),
      h('button', { class: 'small', onclick: () => { add.slug.value = c.slug; add.checkout.focus(); } }, 'Use'))));
  }).catch((e) => fill(cand, h('li', { class: 'muted' }, e.message)));
}

// --- dialogs: new work, register ---
const slugify = (s) => String(s || '').toLowerCase().replace(/\[[^\]]*\]/g, ' ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
$('#newBtn').onclick = async () => {
  await loadState();
  const d = $('#newDialog'); const f = $('#newForm');
  const repos = S.state.repos.filter((r) => r.enabled && r.checkout);
  if (!repos.length) { toast('Add a repository with a local checkout in Settings first', true); location.hash = '#/settings'; return; }
  fill(f.elements.namedItem('repo'), ...repos.map((r) => h('option', { value: r.slug, selected: r.slug === storage('pdk-new-repo') }, r.slug)));
  const draftNew = JSON.parse(storage('pdk-new-draft') || '{}');
  for (const k of ['title', 'branch', 'base', 'prompt']) f[k].value = draftNew[k] || '';
  const prefix = S.state.settings.branchPrefix || '';
  let touched = !!draftNew.branch;
  f.branch.oninput = () => { touched = true; keep(); };
  f.title.oninput = () => { if (!touched) f.branch.value = `${prefix}${slugify(f.title.value)}`; keep(); };
  const keep = () => storage('pdk-new-draft', JSON.stringify({ title: f.title.value, branch: f.branch.value, base: f.base.value, prompt: f.prompt.value }));
  f.prompt.oninput = keep; f.base.oninput = keep;
  f.base.placeholder = repos.find((r) => r.slug === f.repo.value)?.config.baseBranch || 'master';
  d.onclose = async () => {
    if (d.returnValue !== 'ok') return;
    storage('pdk-new-repo', f.repo.value);
    try {
      const r = await action('new-work', { repo: f.repo.value, branch: f.branch.value.trim(), base: f.base.value.trim() || null, title: f.title.value, prompt: f.prompt.value, open: f.open.checked });
      storage('pdk-new-draft', null);
      toast(r.session?.error ? `Worktree created; Claude did not start: ${r.session.error}` : f.open.checked ? 'Worktree created; Claude is starting in tmux' : 'Worktree created', !!r.session?.error);
      location.hash = `#/item/${r.id}/session`;
    } catch (e) { toast(e.message, true); d.showModal(); }
  };
  d.showModal();
};

$('#registerBtn').onclick = async () => {
  const d = $('#registerDialog'); const list = $('#regList');
  const go = async (p, btn) => {
    try {
      const r = await run(null, () => action('register', { path: p, open: $('#regOpen').value || null }), btn);
      d.close(); toast(r.existing ? 'Already on the desk; opened it' : r.pr ? `Linked to PR #${r.pr}` : 'Registered as local work', false);
      location.hash = `#/item/${r.id}`;
    } catch { /* toasted */ }
  };
  $('#regGo').onclick = (e) => go($('#regPath').value.trim(), e.target);
  $('#regClose').onclick = () => d.close();
  d.showModal();
  try {
    const found = await api('discover');
    const flt = $('#regFilter');
    const show = () => { const q = flt.value.trim().toLowerCase(); const rows = found.filter((w) => !q || `${w.branch} ${w.display} ${w.subject}`.toLowerCase().includes(q));
    fill(list, ...(rows.length ? rows.slice(0, 80).map((w) => h('li', {},
      h('div', { class: 'grow' }, h('div', {}, h('code', {}, w.branch), ' ', h('span', { class: 'small muted' }, `${w.repo} · ${ago(w.at)}`), w.dirty ? chip(`${w.dirty} uncommitted`, 'warn') : null,
        w.claudeAt ? chip(`Claude conversation ${ago(w.claudeAt)}`, 'resumable', 'Registering it with "resume its earlier conversation" picks it up') : null),
        h('div', { class: 'pathline' }, w.display), h('div', { class: 'small' }, w.subject)),
      h('button', { class: 'small', onclick: (e) => go(w.path, e.target) }, 'Register'))) : [h('li', { class: 'muted' }, found.length ? 'No match.' : 'None: every worktree on a topic branch is on the desk already.')])); };
    flt.oninput = show; show();
  } catch (e) { fill(list, h('li', { class: 'muted' }, e.message)); }
};

$('#syncBtn').onclick = (e) => run('Synced', () => action('sync'), e.target).then(render);

// Refresh what is on screen every 20 s, unless you are typing.
setInterval(async () => {
  if (document.hidden || busyTyping() || document.querySelector('dialog[open]')) return;
  const r = route();
  if (r.view === 'board') { await loadState().catch(() => {}); renderBoard($('#main')).catch(() => {}); }
  else if (r.view === 'item' && S.tab !== 'session' && !(S.tab === 'changes' && (S.chg.newAt || S.chg.editing.size))) renderItem($('#main'), r.id, { keepScroll: true }).catch(() => {});
}, 20_000);

render();
