// PR review desk UI. Everything from a pull request (titles, bodies, diff text, comments) is untrusted: it is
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
const ext = (href, ...kids) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, ...kids);
const chip = (text, cls = '', title = null) => h('span', { class: `chip ${cls}`, title }, text);
const ago = (iso) => {
  if (!iso) return '';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};

// --- token, API ---
function storage(k, v) {
  try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { return null; }
  return null;
}
let TOKEN = null;
{
  const hash = location.hash.slice(1);
  if (hash && !hash.startsWith('/')) { TOKEN = hash; storage('prd-token', hash); history.replaceState(null, '', '#/'); }
  else TOKEN = storage('prd-token');
}
async function api(path, { method = 'GET', body } = {}) {
  const r = await fetch(`/api/${path}`, { method, headers: { 'x-prd-token': TOKEN || '', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { status: r.status, code: j.code, lint: j.lint });
  return j;
}
const action = (name, args = {}) => api('action', { method: 'POST', body: { action: name, ...args } });
let toastTimer;
function toast(msg, err = false, href = null) {
  const t = $('#toast'); t.textContent = msg; t.className = `toast${err ? ' err' : ''}${href ? ' link' : ''}`; t.hidden = false;
  t.onclick = href ? () => { t.hidden = true; location.hash = href; } : null;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, err ? (href ? 15000 : 9000) : 3500);
}
async function run(label, fn) {
  try { const r = await fn(); if (label) toast(label); return r; } catch (e) { toast(e.message, true); throw e; }
}

// --- drafts: text you typed survives re-renders, tab and view switches and reloads until it is saved or discarded ---
// Every text field whose content is not saved to the server as you type is bound to a draft key (bindDraft). The
// drafts live in localStorage (read and written whole each time, so two open tabs do not overwrite each other's
// keys) and expire after 30 days. A field with no draft key that holds unsaved text makes leaving the view ask first.
const DRAFTS_KEY = 'prd-drafts'; const DRAFT_TTL_MS = 30 * 86400000;
function loadDrafts() {
  let all = {};
  try { all = JSON.parse(storage(DRAFTS_KEY) || '{}') || {}; } catch { all = {}; }
  const now = Date.now();
  for (const [k, d] of Object.entries(all)) if (!d || typeof d.v !== 'string' || now - Date.parse(d.at) > DRAFT_TTL_MS) delete all[k];
  return all;
}
const storeDrafts = (all) => storage(DRAFTS_KEY, Object.keys(all).length ? JSON.stringify(all) : null);
const draft = {
  get: (key) => loadDrafts()[key] || null,
  set(key, v, base, meta) { const all = loadDrafts(); all[key] = { v, base, meta, at: new Date().toISOString() }; storeDrafts(all); },
  drop(...keys) { const all = loadDrafts(); let n = 0; for (const k of keys) if (k in all) { delete all[k]; n++; } if (n) storeDrafts(all); },
  keys: (prefix) => Object.keys(loadDrafts()).filter((k) => k.startsWith(prefix)),
};
/** Draft keys of the PR page are prefixed with the PR. */
const prKey = (repo = S.pr?.pr.repo, number = S.pr?.pr.number) => `pr:${repo}#${number}`;
/**
 * Bind a text field to a draft: it shows the draft (else `original`), every keystroke is kept, and the draft goes
 * away when the text is back to `original`. `meta.label` names the field in the "Unsaved text" list of the PR page;
 * `meta.tab` (and `newAt` / `issueFor`) say how to show it again.
 */
function bindDraft(el, key, original = '', meta = null) {
  const orig = original ?? '';
  const d = draft.get(key);
  el.value = d ? d.v : orig;
  el.dataset.draft = key;
  el.classList.toggle('drafted', !!d);
  if (d) el.title = `Unsaved draft from ${ago(d.at)}, kept in this browser until you save or discard it`;
  S.shownDrafts?.add(key);
  el.addEventListener('input', () => {
    const dirty = el.value !== orig;
    if (dirty) draft.set(key, el.value, orig, meta); else draft.drop(key);
    el.classList.toggle('drafted', dirty);
  });
  return el;
}
/** Focus a drafted field when the click that opened it asked for that (S.focus), not on every re-render. */
function focusIfAsked(el) {
  if (S.focus && S.focus === el.dataset.draft) { S.focus = null; setTimeout(() => el.focus(), 0); }
}
/** A note under an editor restored from a draft whose original text changed since the draft was started. */
function draftConflict(key, original) {
  const d = draft.get(key);
  return d && d.base !== undefined && d.base !== (original ?? '')
    ? h('div', { class: 'warnings small' }, `This text changed since you started your unsaved draft (${ago(d.at)}). Saving replaces it with your draft; Cancel keeps the new text.`) : null;
}

/** Text fields in the view with typed text that is neither saved nor kept as a draft. */
function unsavedFields() {
  return [...document.querySelectorAll('#main textarea, #main input:not([type]), #main input[type=text]')]
    .filter((el) => !el.dataset.draft && !el.disabled && el.value !== el.defaultValue);
}
/** True when the view may be left: nothing would be lost, or the user agreed to lose it. */
function confirmLeave() {
  const lost = unsavedFields();
  if (!lost.length) return true;
  const names = lost.map((el) => `• ${el.placeholder || el.closest('label')?.textContent?.trim().slice(0, 60) || el.name || 'a text field'}: "${firstLine(el.value).slice(0, 60)}"`);
  return confirm(`${lost.length} field(s) have changes that are not saved and would be reset:\n\n${names.join('\n')}\n\nLeave anyway?`);
}
window.addEventListener('beforeunload', (e) => { if (unsavedFields().length) e.preventDefault(); });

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

// --- app state ---
const S = { sort: { key: 'score', dir: 'desc' }, state: null, repo: storage('prd-repo') || '', lane: storage('prd-lane') || 'check', filter: '', pr: null, diff: null, tab: 'review',
  editing: new Set(), sel: null, newAt: null, openReasons: new Set(), submitting: new Map(), shownDrafts: null, focus: null };
// Submissions run in the background (staging, GitHub's submit, replies, a re-read): the UI goes straight back to
// the lane and shows them here, on the row and on the PR page until they finish.
const subKey = (repo, number) => `${repo}#${number}`;
function showSubmitting() {
  const c = $('#submitChip'); const n = S.submitting.size;
  c.hidden = !n;
  c.textContent = n ? `Submitting ${[...S.submitting.keys()].map((k) => `#${k.split('#')[1]}`).join(', ')}…` : '';
  c.title = n ? 'Staging, submitting and posting replies on GitHub' : '';
}
const LANE_INTRO = {
  backlog: 'Open PRs you have not engaged with, best first. The score reasons explain the order (committers, review requests and fixes rank up). "AI review" queues a Claude Code review; nothing is posted.',
  queued: 'AI reviews waiting for a Claude Code worker.',
  reviewing: 'AI reviews running now. Open the log to follow along.',
  check: 'Review drafts written for the PR\'s current head, waiting for you: first reviews and re-reviews of new commits (filter with kind:re-review or kind:initial). Read each comment next to its code, edit or drop it, add your own, then stage it on GitHub or submit.',
  staged: 'Pending reviews on GitHub, visible only to you. Add more comments on GitHub, then submit here (or with GitHub\'s "Finish your review").',
  'follow-up': 'PRs that changed since your review: new commits, replies waiting on you, threads resolved without a code change, or a draft of yours that fell behind the head. Highest priority first. "Re-review" drafts a new round: it checks each of your threads against the new code, reviews the new commits and drafts your replies; the draft then waits in Drafts to check.',
  waiting: 'You reviewed these and nothing has happened since.',
  approved: 'You approved these and the head has not moved.',
  security: 'Red-flagged by the security scan or a reviewer. Nothing from these PRs runs on this machine. Read the evidence and decide.',
  parked: 'Parked, snoozed or ignored by you, or by an ignore rule. "Snooze" lasts until there is new activity (new commits, or a comment, reply or review by someone else); a timed snooze until its time.',
  done: 'Closed or merged.',
};

async function refreshState() {
  try {
    S.state = await api('state');
    $('#conn').textContent = '';
  } catch (e) {
    $('#conn').textContent = e.status === 401 ? 'wrong token: open the link printed by prd ui' : 'server unreachable';
    return;
  }
  const pick = $('#repoPick'); const cur = S.repo;
  const slugs = S.state.repos.map((r) => r.slug).join(',');
  if (pick.dataset.slugs !== slugs) {
    pick.dataset.slugs = slugs;
    pick.replaceChildren(h('option', { value: '' }, 'All repositories'), ...S.state.repos.map((r) => h('option', { value: r.slug }, r.slug)));
    pick.value = S.state.repos.some((r) => r.slug === cur) ? cur : '';
  }
  const r = repoObj();
  $('#autoWrap').hidden = !r; $('#autopilot').checked = !!r?.autopilot;
  $('#syncBtn').textContent = S.state.repos.some((x) => x.syncing) ? 'Syncing…' : 'Sync';
  const b = S.state.budget;
  $('#budget').textContent = b?.available ? `Claude ${b.claude?.tier} · Codex ${b.codex?.budget}` : 'budget: unknown';
  $('#budget').title = b?.available ? `${b.claude?.why}\n${b.codex?.why}\nread ${ago(b.at)}` : 'review-budget.sh gave no reading';
  const running = S.state.jobs.filter((j) => j.status === 'running').length; const queued = S.state.jobs.filter((j) => j.status === 'queued').length;
  const waiting = S.state.jobs.filter((j) => j.status === 'waiting').length;
  $('#jobsChip').textContent = `jobs: ${running} running · ${queued} queued${waiting ? ` · ${waiting} waiting for you` : ''}`;
  $('#jobsChip').className = `chip ${waiting ? 'attn' : running ? 'running' : ''}`;
}
const repoObj = () => S.state?.repos.find((r) => r.slug === S.repo) || null;
function laneCounts() {
  const c = {};
  for (const r of S.state?.repos || []) if (!S.repo || r.slug === S.repo) for (const [k, v] of Object.entries(r.lanes)) c[k] = (c[k] || 0) + v;
  return c;
}

// --- router ---
function route() {
  const p = location.hash.replace(/^#\/?/, '').split('/');
  document.querySelectorAll('.topnav a').forEach((a) => a.classList.toggle('on', a.dataset.nav === (p[0] === 'pr' || !p[0] || p[0] === 'lane' ? 'board' : p[0])));
  if (p[0] === 'pr') return showPr(`${p[1]}/${p[2]}`, Number(p[3]), p[4]);
  S.pr = null; S.diff = null;
  if (p[0] === 'jobs') return showJobs();
  if (p[0] === 'activity') return showActivity();
  if (p[0] === 'settings') return showSettings();
  if (p[0] === 'lane' && p[1]) { S.lane = p[1]; S.laneChosen = true; storage('prd-lane', S.lane); }
  return showBoard();
}
// Leaving a view with unsaved text that has no draft asks first; "stay" puts the old address back without a route.
let shownHash = location.hash;
window.addEventListener('hashchange', () => {
  if (!confirmLeave()) { history.replaceState(null, '', shownHash); return; }
  shownHash = location.hash;
  route();
});
$('#repoPick').addEventListener('change', (e) => { if (!confirmLeave()) { e.target.value = S.repo; return; } S.repo = e.target.value; storage('prd-repo', S.repo); refreshState().then(route); });
$('#autopilot').addEventListener('change', (e) => run(e.target.checked ? 'Autopilot on: AI reviews are queued by the rules (nothing posts)' : 'Autopilot off',
  () => action('repo', { slug: S.repo, autopilot: e.target.checked })).then(refreshState));
$('#syncBtn').addEventListener('click', () => {
  const repos = S.repo ? [S.repo] : (S.state?.repos || []).map((r) => r.slug);
  $('#syncBtn').textContent = 'Syncing…';
  Promise.all(repos.map((slug) => action('sync', { repo: slug }))).then(() => toast('Synced')).catch((e) => toast(e.message, true)).finally(() => refreshState().then(route));
});

// --- board ---
let boardItems = [];
function laneNav(counts = laneCounts()) {
  return h('nav', { class: 'lanes', id: 'laneNav' }, S.state.lanes.flatMap((l) => [
    ['follow-up', 'security'].includes(l.id) ? h('div', { class: 'sep' }) : null,
    h('button', { class: `${l.id === S.lane ? 'on' : ''} ${l.id}`, onclick: () => { location.hash = `#/lane/${l.id}`; } },
      h('span', {}, l.title), h('span', { class: 'n' }, counts[l.id] || 0)),
  ]));
}

const itemsUrl = () => `items?lane=${S.lane}${S.repo ? `&repo=${encodeURIComponent(S.repo)}` : ''}`;
let boardSig = '';

/**
 * Background refresh of the board: no rebuild, no flash. The lane counts are swapped in place, and the rows are
 * re-rendered only when the data changed, keeping the scroll position and anything open in the table.
 */
async function refreshBoard() {
  const nav = $('#laneNav'); const rows = $('#rows');
  if (!nav || !rows) return showBoard();
  nav.replaceWith(laneNav());
  const fresh = await api(itemsUrl()).catch(() => null);
  if (!fresh) return;
  const sig = JSON.stringify(fresh);
  if (sig === boardSig) return;
  boardSig = sig; boardItems = fresh;
  const y = window.scrollY;
  renderRows();
  window.scrollTo(0, y);
}

async function showBoard() {
  const main = $('#main');
  if (!S.state?.repos.length) {
    main.replaceChildren(h('div', { class: 'empty' }, h('h1', {}, 'No repositories yet'),
      h('p', {}, 'Run the skill in a clone: ', h('code', {}, '/pr-review-desk triage'), ', or ', h('code', {}, 'prd repo add owner/repo'), '.')));
    return;
  }
  const counts = laneCounts();
  if (!S.laneChosen && !counts[S.lane]) S.lane = ['security', 'check', 'staged', 'follow-up', 'backlog'].find((l) => counts[l]) || 'backlog';
  const lanes = laneNav(counts);
  const body = h('section', {}, h('p', { class: 'laneIntro muted small' }, LANE_INTRO[S.lane] || ''));
  const search = h('input', { type: 'search', id: 'boardSearch', placeholder: 'Filter: title, #, author:login, label…', value: S.filter,
    oninput: (e) => setFilter(e.target.value, { fromInput: true }), onkeydown: (e) => { if (e.key === 'Escape') setFilter(''); } });
  const filters = h('div', { class: 'filters' }, search,
    h('button', { class: 'small ghost', id: 'clearFilter', hidden: !S.filter, onclick: () => setFilter('') }, 'Clear filter'),
    h('span', { class: 'small muted', id: 'filterCount' }),
    h('span', { class: 'grow' }),
    h('button', { class: 'small ghost', title: 'Sort by last update, newest first', onclick: () => { S.sort = { key: 'updated', dir: 'desc' }; renderRows(); } }, 'Newest activity'),
    h('button', { class: 'small ghost', title: 'Back to the default order', onclick: () => { S.sort = { key: 'score', dir: 'desc' }; renderRows(); } }, 'Reset sort'));
  if (S.lane === 'backlog' && S.repo) filters.append(h('button', { class: 'ghost small', onclick: previewRules }, 'What would Autopilot queue?'));
  if (S.lane === 'follow-up') {
    const n = h('select', { class: 'small', title: 'How many of the PRs shown (in the current order) to queue' },
      ...[3, 5, 10, 20].map((v) => h('option', { value: v, selected: v === 5 ? true : null }, String(v))));
    filters.append(h('span', { class: 'bulk' }, h('button', { class: 'small primary', onclick: () => bulkReReview(Number(n.value)) }, 'Re-review top'), n));
  }
  if (S.lane === 'approved') {
    const tok = 'is:others-resolved'; const on = S.filter.split(/\s+/).includes(tok);
    filters.append(h('button', { class: `small ${on ? 'primary' : 'ghost'}`, title: 'Only PRs where every thread started by someone else is resolved: what is left open, if anything, is your own threads',
      onclick: () => setFilter(on ? S.filter.split(/\s+/).filter((w) => w && w !== tok).join(' ') : `${S.filter} ${tok}`.trim()) }, 'Others\' threads resolved'));
    const n = h('select', { class: 'small', title: 'How many of the PRs shown (in the current order) with open threads to queue' },
      ...[3, 5, 10, 20].map((v) => h('option', { value: v, selected: v === 5 ? true : null }, String(v))));
    filters.append(h('span', { class: 'bulk' }, h('button', { class: 'small primary', title: 'Claude checks every open thread of approved PRs that cannot merge because of them, and proposes resolve / nudge / follow-up issue for each; nothing posts until you apply it', onclick: () => bulkSettle(Number(n.value)) }, 'Settle threads top'), n));
  }
  if (!['security', 'parked', 'done'].includes(S.lane) && S.repo) {
    const n = h('select', { class: 'small', title: 'How many of the PRs shown (in the current order) to check' },
      ...[5, 10, 20, 40].map((v) => h('option', { value: v, selected: v === 10 ? true : null }, String(v))));
    filters.append(h('span', { class: 'bulk' }, h('button', { class: 'small', title: 'Approve the workflow runs GitHub holds for approval on the current head of the top PRs shown. Refused for a head the security scan did not read or flagged.', onclick: () => bulkApproveCi(Number(n.value)) }, 'Approve CI top'), n));
  }
  body.append(filters, h('div', { id: 'laneNote' }), h('div', { id: 'rows' }));
  main.replaceChildren(h('div', { class: 'board' }, lanes, body));
  boardItems = await api(itemsUrl()).catch((e) => { toast(e.message, true); return []; });
  boardSig = JSON.stringify(boardItems);
  renderRows();
  if (S.lane === 'follow-up') {
    const drafts = (await api(`items?lane=check${S.repo ? `&repo=${encodeURIComponent(S.repo)}` : ''}`).catch(() => [])).filter((it) => it.review?.kind === 're-review');
    if (drafts.length) $('#laneNote')?.replaceChildren(h('p', { class: 'small' }, `${drafts.length} PR(s) with new commits already have a re-review draft for the current head: `,
      h('a', { href: '#/lane/check', onclick: () => { S.filter = 'kind:re-review'; } }, 'check them in Drafts to check'), '.'));
  }
}

async function previewRules() {
  const c = await run(null, () => api(`rules?repo=${encodeURIComponent(S.repo)}`));
  if (!c.length) { toast('No PR matches the auto-review rules right now'); return; }
  // A dialog, not a toast: the reasons a PR waits are worth reading.
  const now = c.filter((x) => x.slot); const later = c.filter((x) => !x.slot);
  const reasons = [...new Set(later.map((x) => x.wait).filter(Boolean))].map((w) => w.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/, (t) => new Date(t).toLocaleString()));
  const line = (x) => `#${x.number} ${x.type} (score ${x.score}${x.why ? `, ${x.why}` : ''})`;
  $('#logTitle').textContent = 'What autopilot would queue';
  $('#logBody').textContent = [
    now.length ? `Queued on the next tick:\n${now.map((x) => `  ${line(x)}`).join('\n')}` : 'Nothing gets queued on the next tick.',
    later.length ? `\nMatching, waiting for a slot:\n${later.map((x) => `  ${line(x)}`).join('\n')}\n\nWhy they wait:\n${reasons.map((r) => `  ${r}`).join('\n')}` : '',
    '\nThe limits are in Rules & repos: auto.review.maxQueued, auto.reReview.maxQueued, and auto.review.maxPerDay (a number, or "budget" to keep going while auto.budget.maxPercent of every Claude and Codex window is left).',
  ].join('\n');
  $('#logDialog').showModal();
}

function rowActions(it) {
  const a = [];
  const go = (label, fn, cls = 'small') => h('button', { class: cls, onclick: (e) => { e.stopPropagation(); fn(); } }, label);
  const refresh = () => refreshState().then(refreshBoard);
  const isSec = ['flagged', 'suspicious'].includes(it.gate) && it.gateCurrent;
  if (['backlog', 'follow-up', 'waiting', 'approved'].includes(it.lane) && !isSec) {
    a.push(go(it.myLast ? 'Re-review' : 'AI review', () => run('Queued', () => action('review', { repo: it.repo, number: it.number })).then(refresh), 'small primary'));
  }
  if (it.mergeBlock && !it.job && !isSec) {
    a.push(go(it.threadPlan ? 'Thread plan' : 'Settle threads', () => (it.threadPlan ? (S.tab = 'threads', location.hash = `#/pr/${it.repo}/${it.number}`)
      : run('Queued', () => action('settle-threads', { repo: it.repo, number: it.number })).then(refresh))));
  }
  if (['backlog', 'follow-up', 'waiting', 'approved'].includes(it.lane)) {
    a.push(go('Snooze', () => run('Snoozed until there is new activity', () => action('hold', { repo: it.repo, number: it.number, hold: 'snoozed', until: 'activity' })).then(refresh)));
    a.push(go('Park', () => run('Parked', () => action('hold', { repo: it.repo, number: it.number, hold: 'parked' })).then(refresh)));
  }
  if (it.lane === 'parked') a.push(go('Unpark', () => run('Back in triage', () => action('hold', { repo: it.repo, number: it.number, hold: null })).then(refresh)));
  if (it.job && ['queued', 'running'].includes(it.job.status)) a.push(go('Log', () => openLog(it.job.id)), go('Cancel', () => run('Cancelled', () => action('cancel-job', { job: it.job.id })).then(refresh)));
  return h('div', { class: 'rowActions' }, a);
}

async function bulkSettle(n) {
  const shown = sortItems(boardItems.filter((it) => matchesFilter(it, S.filter)));
  const pick = shown.filter((it) => it.mergeBlock && !it.job && !it.threadPlan && !(['flagged', 'suspicious'].includes(it.gate) && it.gateCurrent)).slice(0, n);
  if (!pick.length) return toast('Nothing to queue: no PR shown has open threads without a job or a thread plan', true);
  if (!confirm(`Have Claude check the open threads of ${pick.length} approved PR(s)?\n\n${pick.map((it) => `#${it.number} (${it.mergeBlock.open} open) ${it.title}`).join('\n')}\n\nEach gets a thread plan (resolve, nudge the author, or a follow-up issue) for you to check and apply; nothing is posted until then.`)) return;
  let ok = 0;
  for (const it of pick) { try { await action('settle-threads', { repo: it.repo, number: it.number }); ok++; } catch (e) { toast(`#${it.number}: ${e.message}`, true); } }
  toast(`Queued ${ok} thread check(s)`);
  refreshState().then(refreshBoard);
}

async function bulkApproveCi(n) {
  const shown = sortItems(boardItems.filter((it) => matchesFilter(it, S.filter))).filter((it) => !(['flagged', 'suspicious'].includes(it.gate) && it.gateCurrent)).slice(0, n);
  if (!shown.length) return toast('No PR shown', true);
  toast(`Checking workflow runs of ${shown.length} PR(s)…`);
  const { prs } = await run(null, () => action('ci-check', { repo: S.repo, numbers: shown.map((it) => it.number) }));
  const ready = prs.filter((r) => !r.blocked && r.pending.length);
  const blocked = prs.filter((r) => r.blocked && r.pending.length);
  const line = (r) => `#${r.number} ${r.title.slice(0, 70)}: ${r.pending.length} run(s)`;
  if (!ready.length) return toast(`No workflow runs waiting for approval on the ${prs.length} PR(s) checked${blocked.length ? `; ${blocked.length} blocked: ${blocked.map((r) => `#${r.number} (${r.blocked})`).join(', ')}` : ''}`, !!blocked.length);
  if (!confirm(`Approve the workflow runs waiting on ${ready.length} PR(s)? CI then runs each PR's code.\n\n${ready.map(line).join('\n')}${blocked.length ? `\n\nNot approved (security):\n${blocked.map((r) => `#${r.number}: ${r.blocked}`).join('\n')}` : ''}`)) return;
  const res = await run(null, () => action('ci-approve', { repo: S.repo, numbers: ready.map((r) => r.number) }));
  const n2 = res.prs.reduce((s2, r) => s2 + (r.approved?.length || 0), 0); const errs = res.prs.flatMap((r) => (r.errors || []).map((e) => `#${r.number}: ${e}`));
  toast(`Approved ${n2} workflow run(s) on ${res.prs.filter((r) => r.approved?.length).length} PR(s)${errs.length ? `; ${errs.length} failed: ${errs.join('; ')}` : ''}`, !!errs.length);
}

async function bulkReReview(n) {
  const shown = sortItems(boardItems.filter((it) => matchesFilter(it, S.filter)));
  const pick = shown.filter((it) => !it.job && !(['flagged', 'suspicious'].includes(it.gate) && it.gateCurrent)).slice(0, n);
  if (!pick.length) return toast('Nothing to queue: every PR shown has a job or is on security hold', true);
  if (!confirm(`Queue re-reviews for ${pick.length} PR(s), in this order?\n\n${pick.map((it) => `#${it.number} ${it.title}`).join('\n')}\n\nThey run on Claude Code a few at a time (the worker limit); nothing is posted.`)) return;
  let ok = 0;
  for (const it of pick) {
    try { await action('review', { repo: it.repo, number: it.number }); ok++; } catch (e) { toast(`#${it.number}: ${e.message}`, true); }
  }
  toast(`Queued ${ok} re-review(s)`);
  refreshState().then(refreshBoard);
}

/** `author:login` matches the author exactly; every other word must appear in the PR's number, title, author, category or labels. */
function matchesFilter(it, filter) {
  const words = String(filter || '').toLowerCase().split(/\s+/).filter(Boolean);
  const hay = `#${it.number} ${it.title} ${it.author} ${it.category} ${it.component} ${it.labels.join(' ')}`.toLowerCase();
  return words.every((w) => (w.startsWith('author:') ? (it.author || '').toLowerCase() === w.slice(7)
    : w.startsWith('kind:') ? (it.review?.kind || '') === w.slice(5) : w === 'is:stale' ? !!it.review?.stale : w === 'is:others-resolved' ? it.othersOpen === 0 : hay.includes(w)));
}

function setFilter(value, { fromInput = false } = {}) {
  S.filter = value;
  const input = $('#boardSearch');
  if (input && !fromInput) input.value = value;
  const clear = $('#clearFilter');
  if (clear) clear.hidden = !value;
  renderRows();
}

// Column sorts. A missing value sorts last in either direction; ties fall back to score, then number.
const SORTS = {
  number: { dir: 'desc', val: (it) => it.number },
  title: { dir: 'asc', val: (it) => (it.title || '').toLowerCase() },
  score: { dir: 'desc', val: (it) => it.score },
  size: { dir: 'asc', val: (it) => it.size },
  ci: { dir: 'asc', val: (it) => (it.ci ? { FAILURE: 0, ERROR: 0, PENDING: 1, EXPECTED: 1, SUCCESS: 2 }[it.ci] ?? 1 : null) },
  gate: { dir: 'asc', val: (it) => ({ flagged: 0, suspicious: 0, inconclusive: 1, unscanned: 2, scanned: 3, clear: 4 }[it.gateCurrent ? it.gate : 'unscanned'] ?? 2) },
  me: { dir: 'desc', val: (it) => it.myLast?.at || null },
  review: { dir: 'desc', val: (it) => (it.review ? ({ staged: 3, draft: 2, submitted: 1 }[it.review.status] || 0) * 1000 + it.review.comments : it.job ? 500 : null) },
  updated: { dir: 'desc', val: (it) => it.updated_at || null },
  parked: { dir: 'asc', val: (it) => it.parkedWhy?.until || (it.parkedWhy ? `~${it.parkedWhy.kind}` : null) },
};
function sortItems(list) {
  const { key, dir } = SORTS[S.sort.key] ? S.sort : { key: 'score', dir: 'desc' };
  const val = SORTS[key].val; const sign = dir === 'asc' ? 1 : -1;
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return [...list].sort((x, y) => {
    const a = val(x); const b = val(y);
    if (a == null || b == null) { if (a == null && b == null) return y.score - x.score; return a == null ? 1 : -1; }
    return sign * cmp(a, b) || y.score - x.score || y.number - x.number;
  });
}
function sortTh(key, label, cls = '') {
  const on = S.sort.key === key;
  const next = () => {
    S.sort = on ? { key, dir: S.sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: SORTS[key].dir };
    renderRows();
  };
  return h('th', { class: `${cls} sortable ${on ? 'sorted' : ''}`, title: `Sort by ${label.toLowerCase()}`, 'aria-sort': on ? (S.sort.dir === 'asc' ? 'ascending' : 'descending') : 'none' },
    h('button', { class: 'thSort', onclick: next }, label, h('span', { class: 'arrow' }, on ? (S.sort.dir === 'asc' ? ' ▲' : ' ▼') : '')));
}

const inTime = (iso) => { const m = (Date.parse(iso) - Date.now()) / 60000; return m < 90 ? `${Math.max(1, Math.round(m))} min` : m < 2160 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`; };
const when = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
function parkedCell(it) {
  const w = it.parkedWhy; if (!w) return '';
  const main = w.kind === 'snoozed' ? [chip('snoozed', 'warn'), h('div', {}, `until ${when(w.until)}`), h('div', { class: 'muted' }, w.expired ? 'expired: back on the next sync' : `in ${inTime(w.until)}`)]
    : w.kind === 'activity' ? [chip('snoozed', 'warn'), h('div', {}, 'until new commits or a comment or review by someone else'), w.since ? h('div', { class: 'muted' }, `since ${ago(w.since)}`) : null]
      : w.kind === 'rule' ? [chip('ignore rule'), h('div', {}, w.text.replace(/^ignore rule: /, ''))] : [chip(`${w.kind} by you`, w.kind === 'parked' ? 'warn' : '')];
  return [...main, it.hold_note ? h('div', { class: 'muted' }, `note: ${it.hold_note}`) : null];
}

function renderRows() {
  const list = sortItems(boardItems.filter((it) => matchesFilter(it, S.filter)));
  const count = $('#filterCount');
  if (count) count.textContent = S.filter.trim() ? `${list.length} of ${boardItems.length} shown` : '';
  const rows = $('#rows'); if (!rows) return;
  if (!list.length) { rows.replaceChildren(h('div', { class: 'empty' }, 'Nothing here.')); return; }
  const showRepo = !S.repo;
  const withDrafts = new Set(Object.entries(loadDrafts()).filter(([k, d]) => k.startsWith('pr:') && d.meta?.label).map(([k]) => k.split(':')[1]));
  rows.replaceChildren(h('table', {},
    h('thead', {}, h('tr', {}, sortTh('number', 'PR'), sortTh('title', 'Title'), sortTh('score', 'Score', 'right'), sortTh('size', 'Size', 'hideS'),
      sortTh('ci', 'CI', 'hideS'), sortTh('gate', 'Security'), sortTh('me', 'Me', 'hideS'), sortTh('review', 'Review'), S.lane === 'parked' ? sortTh('parked', 'Why parked') : null, h('th', {}, ''))),
    h('tbody', {}, list.map((it) => {
      const key = `${it.repo}#${it.number}`; const open = S.openReasons.has(key);
      const prHref = `#/pr/${it.repo}/${it.number}`;
      const gate = it.gateCurrent || it.gate === 'unscanned' ? it.gate : 'unscanned';
      return h('tr', { class: 'row' },
        h('td', {}, h('a', { href: prHref }, `#${it.number}`), showRepo ? h('div', { class: 'muted small' }, it.repo) : null),
        h('td', { class: 'title' },
          h('a', { class: 't', href: prHref }, it.title), ' ', ext(it.url, '↗'),
          h('div', { class: 'meta' }, h('a', { href: '#', class: 'author', title: `Show only PRs by ${it.author}`,
            onclick: (e) => { e.preventDefault(); setFilter(`author:${it.author}`); } }, it.author), it.flags.includes('committer') ? chip('committer', 'committer') : null,
            it.flags.includes('review-requested') ? chip('review requested', 'attn') : null, it.flags.includes('first-timer') ? chip('first-timer', 'warn') : null,
            it.flags.includes('priority-author') ? chip('priority', 'attn') : null, it.draft ? chip('draft') : null,
            chip(`${it.category || 'other'}${it.component ? ` · ${it.component}` : ''}`, 'cat'), h('span', {}, `updated ${ago(it.updated_at)}`),
            it.note ? chip(`note: ${it.note.slice(0, 40)}`, 'info') : null),
          open ? h('ul', { class: 'reasons' }, it.reasons.map((r) => h('li', {}, r))) : null),
        h('td', { class: 'right' }, h('button', { class: 'ghost small', title: 'Why this score', onclick: () => { open ? S.openReasons.delete(key) : S.openReasons.add(key); renderRows(); } }, String(it.score))),
        h('td', { class: 'hideS small' }, `${it.size} lines`, h('div', { class: 'muted' }, `${it.files} files`)),
        h('td', { class: 'hideS' }, it.ci ? chip(it.ci.toLowerCase(), it.ci) : ''),
        h('td', {}, chip(gate, gate, it.scan), it.scanLevel === 'surface' ? h('div', { class: 'muted small', title: it.scan }, 'build/CI touched') : null),
        h('td', { class: 'hideS small' }, it.myLast ? [chip(it.myLast.state.toLowerCase().replace('_', ' '), it.myLast.state), h('div', { class: 'muted' }, ago(it.myLast.at))] : '',
          it.followUp?.length ? h('ul', { class: 'why' }, it.followUp.map((r) => h('li', {}, r))) : null),
        h('td', { class: 'small' }, S.submitting.has(key) ? h('div', {}, chip('submitting…', 'running')) : null,
          withDrafts.has(key) ? h('div', {}, chip('unsaved text', 'warn', 'Text you typed on the PR page and did not save yet; it is kept in this browser')) : null,
          it.job ? chip(`${it.job.type} ${it.job.status}`, it.job.status) : null,
          it.mergeable === 'CONFLICTING' ? h('div', {}, chip('merge conflicts', 'bad', 'The PR conflicts with its base branch; resolve from the PR page')) : null,
          it.mergeBlock ? h('div', {}, chip(`${it.mergeBlock.open} open thread(s) block merge`, 'warn', 'GitHub requires every conversation to be resolved before merging'),
            it.othersOpen === 0 ? h('div', { class: 'muted' }, 'only your own threads are open') : it.othersOpen ? h('div', { class: 'muted' }, `${it.othersOpen} by others`) : null) : null,
          it.threadPlan ? h('div', {}, chip(`thread plan: ${it.threadPlan} to check`, 'attn')) : null,
          it.review ? h('div', {}, chip(`${{ 're-review': 're-review', manual: 'your review', initial: 'first review' }[it.review.kind] || it.review.kind} ${it.review.status}`, it.review.status),
            it.review.stale ? [' ', chip('out of date', 'warn', 'The draft was written for an older head')] : null,
            h('div', { class: 'muted' }, `${it.review.comments} comment(s)`)) : null),
        S.lane === 'parked' ? h('td', { class: 'small' }, parkedCell(it)) : null,
        h('td', {}, rowActions(it)));
    }))));
}

// --- PR page ---
let prTimer = null;
async function showPr(repo, number, tab) {
  if (tab) S.tab = tab;
  const fresh = !S.pr || S.pr.pr.repo !== repo || S.pr.pr.number !== number;
  if (fresh) {
    S.sel = null; S.newAt = null; S.issueFor = null; S.editing.clear(); $('#main').replaceChildren(h('div', { class: 'empty' }, 'Loading…'));
    // Reopen the newest unsaved new comment where it was started (any others are listed under "Unsaved text").
    const newest = draft.keys(`${prKey(repo, number)}:new:`).map((k) => draft.get(k)).filter((d) => d?.meta?.newAt).sort((a, b) => b.at.localeCompare(a.at))[0];
    if (newest) S.newAt = newest.meta.newAt;
  }
  // The user may navigate away while a request is in flight (a submit takes seconds): then nothing here may
  // touch the page or S.pr, which by then belongs to another view.
  const stillHere = () => onPrRoute(repo, number);
  let view; let diff = S.diff;
  try {
    view = await api(`pr?repo=${encodeURIComponent(repo)}&number=${number}`);
    const sha = view.review?.head_sha || view.pr.head_sha;
    if (!diff || diff.sha !== sha || fresh) diff = await api(`diff?repo=${encodeURIComponent(repo)}&number=${number}&sha=${sha}`).catch(() => null);
  } catch (e) { if (stillHere()) $('#main').replaceChildren(h('div', { class: 'empty' }, e.message)); return; }
  if (!stillHere()) return;
  S.pr = view; S.diff = diff;
  renderPr();
  clearInterval(prTimer);
  prTimer = setInterval(() => {
    if (!onPrRoute(repo, number)) { clearInterval(prTimer); return; }
    if (S.editing.size || ['TEXTAREA', 'INPUT'].includes(document.activeElement?.tagName)) return;
    const busy = S.pr?.jobs.some((j) => ['queued', 'running'].includes(j.status)) || S.pr?.review?.status === 'staged';
    if (busy) showPr(repo, number);
  }, 6000);
}
function onPrRoute(repo, number) {
  const p = location.hash.replace(/^#\/?/, '').split('/');
  return p[0] === 'pr' && `${p[1]}/${p[2]}` === repo && Number(p[3]) === number;
}
/** Reload the PR page, but only while it is still the page being shown. */
const reloadPr = () => {
  const cur = S.pr?.pr;
  if (cur && onPrRoute(cur.repo, cur.number)) return showPr(cur.repo, cur.number);
  return undefined;
};

function renderPr() {
  const { pr, item, review } = S.pr;
  const scrollY = window.scrollY;
  // Keep the caret in the field being typed in when the page is rebuilt under it.
  const act = document.activeElement; const focusKey = act?.dataset?.draft;
  const caret = focusKey && typeof act.selectionStart === 'number' ? [act.selectionStart, act.selectionEnd] : null;
  S.shownDrafts = new Set();
  const head = h('div', { class: 'panel' },
    h('div', { class: 'prHead' },
      h('div', {},
        h('div', { class: 'muted small' }, h('a', { href: `#/lane/${item.lane}` }, `← ${S.state?.lanes.find((l) => l.id === item.lane)?.title || item.lane}`), ` · ${pr.repo}`),
        h('h1', {}, `#${pr.number} `, pr.title),
        h('div', { class: 'meta' }, h('span', {}, pr.author), chip(pr.association?.toLowerCase().replace('_', ' ') || 'unknown'),
          item.flags.includes('committer') ? chip('committer', 'committer') : null, chip(`${item.category}${item.component ? ` · ${item.component}` : ''}`, 'cat'),
          h('span', {}, `+${pr.additions} −${pr.deletions} in ${pr.changed_files} files`), h('span', {}, `base ${pr.base_ref}`),
          pr.ci ? chip(`CI ${pr.ci.toLowerCase()}`, pr.ci) : null, pr.draft ? chip('draft') : null,
          ...pr.labels.map((l) => chip(l)), h('span', { class: 'mono' }, `head ${pr.head_sha.slice(0, 10)}`))),
      h('div', { class: 'actions' }, item.hold
        ? h('button', { title: 'Clear the hold: back in triage', onclick: () => run('Back in triage', () => action('hold', { repo: pr.repo, number: pr.number, hold: null })).then(reloadPr) }, item.hold === 'snoozed' ? 'Unsnooze' : `Un${item.hold === 'ignored' ? 'ignore' : 'park'}`)
        : h('button', { title: 'Park the PR until there is new activity: new commits, or a comment, reply or review by someone else', onclick: () => run('Snoozed until there is new activity', () => action('hold', { repo: pr.repo, number: pr.number, hold: 'snoozed', until: 'activity' })).then(reloadPr) }, 'Snooze'),
      ext(pr.url, h('button', {}, 'PR on GitHub ↗')), ext(`${pr.url}/files`, h('button', {}, 'Files ↗')))));
  const tabs = h('nav', { class: 'tabs' }, [['review', `Review${review ? ` (${review.comments.filter((c) => c.include && c.state !== 'removed').length})` : ''}`], ['diff', `Diff (${S.diff?.files.length ?? '?'} files)`],
    ['threads', `Threads (${(pr.analysis?.openThreads || []).length})`], ['description', 'Description']]
    .map(([id, label]) => h('button', { class: S.tab === id ? 'on' : '', onclick: () => { if (S.tab !== id && !confirmLeave()) return; S.tab = id; renderPr(); } }, label)));
  const body = h('div', {}, S.tab === 'diff' ? renderDiff() : S.tab === 'threads' ? renderThreads() : S.tab === 'description' ? h('div', { class: 'panel' }, md(pr.body || '_No description._')) : renderReview());
  const side = renderSide();
  $('#main').replaceChildren(head, h('div', { class: 'cols' }, h('div', {}, hiddenDrafts(), tabs, body), h('aside', { class: 'side' }, side)));
  S.shownDrafts = null;
  window.scrollTo(0, scrollY);
  const again = focusKey && document.querySelector(`[data-draft="${CSS.escape(focusKey)}"]`);
  if (again) { again.focus({ preventScroll: true }); if (caret) again.setSelectionRange(...caret); }
}

/** Unsaved text of this PR that the current tab does not show (another tab, a closed editor, a comment that is gone). */
function hiddenDrafts() {
  const shown = S.shownDrafts;
  const keys = draft.keys(`${prKey()}:`).filter((k) => !shown.has(k));
  const items = keys.map((k) => [k, draft.get(k)]).filter(([, d]) => d?.meta?.label);
  if (!items.length) return null;
  const open = (k, m) => {
    if (m.newAt) S.newAt = m.newAt;
    if (m.issueFor) S.issueFor = m.issueFor;
    if (m.edit) S.editing.add(m.edit);
    S.focus = k; S.tab = m.tab || S.tab; renderPr();
    document.querySelector(`[data-draft="${CSS.escape(k)}"]`)?.scrollIntoView({ block: 'center' });
  };
  return h('div', { class: 'panel draftsPanel' }, h('strong', {}, `Unsaved text on this PR (${items.length})`),
    h('span', { class: 'small muted' }, ' kept in this browser until you save or discard it'),
    h('ul', { class: 'small' }, items.map(([k, d]) => h('li', {}, h('span', {}, `${d.meta.label}${d.meta.tab ? ` (${d.meta.tab} tab)` : ''}: `),
      h('span', { class: 'muted' }, `"${firstLine(d.v).slice(0, 100)}" · ${ago(d.at)} `),
      d.meta.tab ? h('button', { class: 'small', onclick: () => open(k, d.meta) }, 'Show') : null, ' ',
      h('button', { class: 'small ghost', onclick: () => navigator.clipboard?.writeText(d.v).then(() => toast('Copied')) }, 'Copy'), ' ',
      h('button', { class: 'small ghost danger', onclick: () => { if (confirm('Discard this unsaved text?')) { draft.drop(k); renderPr(); } } }, 'Discard')))));
}

function renderSide() {
  const { pr, item, jobs } = S.pr;
  const out = [];
  // security
  const bad = ['flagged', 'suspicious'].includes(item.gate) && item.gate_sha === pr.head_sha;
  const scan = item.scan;
  const sec = h('div', { class: `panel ${bad ? 'securityBad' : ''}` }, h('h2', {}, 'Security gate'),
    h('div', { class: 'kv' }, h('span', { class: 'muted' }, 'state'), h('span', {}, chip(item.gate, item.gate), item.gate_by ? ` by ${item.gate_by}` : '',
      item.gate_sha && item.gate_sha !== pr.head_sha ? h('div', { class: 'muted small' }, `decided for ${item.gate_sha.slice(0, 10)}, not the current head`) : null),
    h('span', { class: 'muted' }, 'scan'), h('span', { class: 'small' }, item.scanSummary),
    h('span', { class: 'muted' }, 'execution'), h('span', { class: 'small' }, S.pr.execAllowed ? 'allowed: workers may check out, build and test this head'
      : 'not allowed: workers review the diff only, with build and test commands denied')),
    item.gate_note ? h('p', { class: 'small' }, item.gate_note) : null,
    scan?.hits?.length ? h('ul', { class: 'hits' }, scan.hits.map((x) => h('li', {}, chip(x.severity, x.severity === 'high' ? 'bad' : 'warn'), ` ${x.rule} `,
      h('span', { class: 'mono small' }, `${x.path}${x.line ? `:${x.line}` : ''}`), x.text ? h('div', {}, h('code', {}, x.text)) : null))) : null,
    scan?.surfaces?.length ? h('details', {}, h('summary', { class: 'small' }, `${scan.surfaces.length} execution surface(s) changed`),
      h('ul', { class: 'hits' }, scan.surfaces.map((s) => h('li', {}, h('span', { class: 'mono' }, s.path), ` — ${s.why}`)))) : null,
    h('div', { class: 'actions', style: 'margin-top:8px' },
      h('button', { class: 'small', onclick: () => gateDecision('clear') }, 'I checked: clear'),
      h('button', { class: 'small danger', onclick: () => gateDecision('suspicious') }, 'Block (suspicious)'),
      h('button', { class: 'small ghost', onclick: () => run('Rescanned', () => action('scan', { repo: pr.repo, number: pr.number })).then(reloadPr) }, 'Rescan')));
  out.push(sec);
  // AI work
  const active = jobs.find((j) => ['queued', 'running', 'waiting'].includes(j.status));
  const instrKey = `${prKey()}:instr`;
  const instr = bindDraft(h('textarea', { rows: 2, placeholder: 'Optional instructions or a question for Claude…' }), instrKey, '', { label: 'Instructions for Claude' });
  const sent = (label, fn) => run(label, fn).then(() => draft.drop(instrKey)).then(reloadPr);
  const isSec = bad;
  const ai = h('div', { class: 'panel' }, h('h2', {}, 'Claude Code'),
    active ? h('div', { class: 'small' }, chip(`${active.type} ${active.status}`, active.status), ' ', h('button', { class: 'small ghost', onclick: () => openLog(active.id) }, 'Log'),
      ' ', h('button', { class: 'small ghost', onclick: () => run('Cancelled', () => action('cancel-job', { job: active.id })).then(reloadPr) }, 'Cancel'),
      active.status === 'waiting' ? h('div', { style: 'margin-top:6px' }, h('p', {}, h('strong', {}, 'The worker asks: '), active.result?.question || ''),
        (() => { const k = `${prKey()}:answer:${active.id}`;
          const t = bindDraft(h('textarea', { rows: 3, placeholder: 'Your answer (the worker session resumes with it)' }), k, '', { label: 'Answer to the worker' }); return h('div', {}, t,
          h('button', { class: 'small primary', onclick: () => run('Sent', () => action('reply-job', { job: active.id, text: t.value })).then(() => draft.drop(k)).then(reloadPr) }, 'Send answer')); })()) : null) : null,
    instr,
    h('div', { class: 'actions', style: 'margin-top:6px' },
      h('button', { class: 'small primary', disabled: isSec && !S.pr.execAllowed ? null : null, title: isSec ? 'Security hold: the worker reviews statically, nothing runs' : null,
        onclick: () => sent('Queued', () => action('review', { repo: pr.repo, number: pr.number, instructions: instr.value || null })) },
      pr.analysis?.myLastReview ? 'Re-review' : 'AI review'),
      S.pr.review && S.pr.review.status !== 'submitted' ? h('button', { class: 'small', onclick: () => { if (!instr.value.trim()) return toast('Say what to change', true);
        sent('Queued', () => action('revise', { repo: pr.repo, number: pr.number, instructions: instr.value })); } }, 'Revise draft') : null,
      h('button', { class: 'small', onclick: () => { if (!instr.value.trim()) return toast('Type the question first', true);
        sent('Asked', () => action('ask', { repo: pr.repo, number: pr.number, instructions: instr.value })); } }, 'Ask')),
    jobs.filter((j) => j.type === 'ask' && j.status === 'done' && j.result?.summary).slice(0, 3).map((j) =>
      h('div', { class: 'card' }, h('div', { class: 'cardHead' }, `Answer (job ${j.id}, ${ago(j.finished_at)})`), h('div', { class: 'cardBody' }, md(j.result.summary)))));
  out.push(ai);
  out.push(renderBranch(bad));
  // triage
  // Saved when the field loses focus; the draft covers the time until then (and a failed save).
  const noteKey = `${prKey()}:note`;
  const note = bindDraft(h('textarea', { rows: 2, placeholder: 'Private note (never posted)',
    onblur: (e) => { const v = e.target.value; if ((v || null) !== (item.note || null)) action('note', { repo: pr.repo, number: pr.number, note: v }).then(() => { item.note = v; draft.drop(noteKey); toast('Note saved'); }).catch((err) => toast(`Note not saved: ${err.message}`, true)); } }),
  noteKey, item.note || '', { label: 'Private note' });
  const hold = (hv, days, until) => run(hv ? `Marked ${hv}` : 'Back in triage', () => action('hold', { repo: pr.repo, number: pr.number, hold: hv, days, until })).then(reloadPr);
  out.push(h('div', { class: 'panel' }, h('h2', {}, `Triage · score ${item.score}`), h('ul', { class: 'reasons' }, item.reasons.map((r) => h('li', {}, r))),
    h('div', { class: 'actions', style: 'margin:8px 0' }, item.hold ? h('span', { class: 'small' }, chip(item.hold, 'warn'), item.hold_until ? ` until ${when(item.hold_until)}` : item.hold_mark ? ' until new activity' : '', ' ',
      h('button', { class: 'small', onclick: () => hold(null) }, 'Clear')) : [
      h('button', { class: 'small primary', title: 'Until new commits, or a comment, reply or review by someone else', onclick: () => hold('snoozed', null, 'activity') }, 'Snooze'),
      h('button', { class: 'small', onclick: () => hold('snoozed', 3) }, '3d'), h('button', { class: 'small', onclick: () => hold('snoozed', 14) }, '14d'),
      h('button', { class: 'small', onclick: () => hold('parked') }, 'Park'), h('button', { class: 'small ghost', onclick: () => hold('ignored') }, 'Ignore')]),
    note));
  // rounds + events
  out.push(h('div', { class: 'panel' }, h('h2', {}, 'History'),
    S.pr.rounds.map((r) => h('div', { class: 'small' }, `${r.created_at.slice(0, 16).replace('T', ' ')} `, chip(r.kind), ' ', chip(r.status, r.status), r.event ? ` ${r.event}` : '',
      r.gh_url ? [' ', ext(r.gh_url, 'GitHub')] : null)),
    h('div', { class: 'small muted', style: 'margin-top:8px' }, S.pr.events.slice(0, 12).map((e) => h('div', {}, `${ago(e.at)} — ${e.message}`)))));
  return out;
}

/** The PR's base branch as GitHub has it now and how far behind it the head is (loaded lazily, once per head). */
const branchInfo = new Map();
function baseInfo(pr) {
  const key = `${pr.repo}#${pr.number}@${pr.head_sha}`;
  if (!branchInfo.has(key)) {
    branchInfo.set(key, null);
    api(`ci?repo=${encodeURIComponent(pr.repo)}&number=${pr.number}`).then((c) => { branchInfo.set(key, c); if (onPrRoute(pr.repo, pr.number)) renderPr(); })
      .catch(() => branchInfo.set(key, { error: true }));
  }
  return branchInfo.get(key);
}

/** Merge the PR's latest base branch into it (Claude resolves any conflicts; you push), or GitHub's "Update branch" when it merges cleanly. */
function renderBranch(bad) {
  const { pr, jobs } = S.pr;
  const state = pr.analysis?.mergeable || 'UNKNOWN';
  const info = baseInfo(pr);
  const base = info?.base || pr.base_ref;
  const behind = info && !info.error ? info.behindBy : null;
  const mj = jobs.find((j) => j.type === 'merge');
  const active = mj && ['queued', 'running', 'waiting'].includes(mj.status) ? mj : null;
  const m = mj?.result?.merge; const pushed = mj?.result?.pushed;
  const fresh = m && m.head === pr.head_sha && !pushed;
  const conflicting = state === 'CONFLICTING';
  const queueMerge = (prev) => run('Queued', () => action('resolve-conflicts', { repo: pr.repo, number: pr.number, prev: prev || undefined })).then(reloadPr);
  const resolve = h('button', { class: (conflicting || behind > 0) && !fresh ? 'small primary' : 'small', disabled: bad || active ? true : null,
    title: bad ? 'Security hold: no checkout for this head' : `The engine re-reads the PR's base on GitHub (${base}), fetches its latest commit from the upstream remote and merges it into a checkout of the PR head; Claude resolves any conflicts; you check and push the merge commit`,
    onclick: () => queueMerge(null) }, conflicting ? `Resolve conflicts (merge latest ${base})` : `Merge latest ${base}`);
  const update = h('button', { class: 'small ghost', disabled: bad || conflicting || behind === 0 ? true : null, title: 'GitHub\'s "Update branch": merges the base into the PR branch when there is no conflict',
    onclick: () => { if (confirm(`Merge ${base} into #${pr.number} on GitHub ("Update branch")? Workflow runs it starts are approved as they appear.`)) run('Update requested', () => action('update-branch', { repo: pr.repo, number: pr.number })).then(reloadPr); } }, 'Update branch');
  const push = async () => {
    const mb = m.baseRef || base;
    if (!confirm(`Push merge commit ${m.mergeSha.slice(0, 10)} (${mb} ${m.base.slice(0, 10)} merged into ${m.head.slice(0, 10)}) to the PR branch?\n\n${m.stat || ''}\n\nThe latest ${mb} is fetched again first. It is a fast-forward of the PR head, pushed as you; check the combined diff first.`)) return;
    try { await action('merge-push', { job: mj.id }); toast('Pushed; approving the workflow runs it starts (Activity)'); } catch (e) {
      if (e.code === 'BASE_MOVED') {
        if (confirm(`${e.message}.\n\nMerge the latest ${mb} again before pushing? (Recommended: CI then runs on the latest base. Files ${mb} did not change again keep this resolution.)\n\nCancel to choose whether to push this merge anyway.`)) await queueMerge(mj.id);
        else if (confirm(`Push the merge of the older ${mb} (${m.base.slice(0, 10)}) anyway?`)) await run('Pushed; approving the workflow runs it starts (Activity)', () => action('merge-push', { job: mj.id, ack: ['base-moved'] }));
      } else toast(e.message, true);
    }
    reloadPr();
  };
  const behindText = info?.error ? 'could not read the base from GitHub' : behind == null ? 'checking…' : behind === 0 ? `up to date with ${base}` : `${behind} commit(s) behind ${base}`;
  return h('div', { class: 'panel' }, h('h2', {}, 'Branch'),
    h('div', { class: 'kv' }, h('span', { class: 'muted' }, 'base'), h('span', { class: 'mono small' }, base, info?.base && info.base !== pr.base_ref ? ` (was ${pr.base_ref})` : ''),
      h('span', { class: 'muted' }, 'mergeable'), h('span', {}, chip(state.toLowerCase(), conflicting ? 'bad' : state === 'MERGEABLE' ? 'ok' : '')),
      h('span', { class: 'muted' }, 'behind'), h('span', { class: 'small' }, chip(behindText, behind > 0 ? 'warn' : behind === 0 ? 'ok' : ''))),
    !active && !fresh && !bad && (conflicting || behind > 0) ? h('p', { class: 'small' }, conflicting
      ? `#${pr.number} conflicts with ${base}. Merge the latest ${base} into it: Claude resolves the conflicts, you check the merge and push it.`
      : `#${pr.number} is ${behind} commit(s) behind ${base}. Merge the latest ${base} into it so CI runs on the current base.`) : null,
    active ? h('div', { class: 'small' }, chip(`merge ${active.status}`, active.status), ' ', h('button', { class: 'small ghost', onclick: () => openLog(active.id) }, 'Log')) : null,
    m ? h('div', { class: 'small', style: 'margin-top:6px' }, pushed ? [chip('pushed', 'ok'), ` ${m.mergeSha.slice(0, 10)} to ${pushed.to} ${ago(pushed.at)}`]
      : fresh ? [h('p', {}, `Merge commit ${m.mergeSha.slice(0, 10)} of ${m.baseRef || base} ${m.base.slice(0, 10)} is ready (${m.stat || 'no stat'}).`),
        mj.result?.summary ? h('details', {}, h('summary', {}, 'How the conflicts were resolved'), md(mj.result.summary)) : null,
        h('details', {}, h('summary', {}, 'Combined diff of the merge'), h('pre', { class: 'small', style: 'max-height:420px;overflow:auto' }, m.combinedDiff || '(empty: no manual resolution)')),
        h('div', { class: 'actions', style: 'margin-top:6px' }, h('button', { class: 'small primary', disabled: mj.status !== 'done' ? true : null, onclick: push }, 'Push merge to the PR branch'))]
        : h('p', { class: 'muted' }, `A merge made for ${m.head.slice(0, 10)} is out of date: the head moved.`)) : null,
    h('div', { class: 'actions', style: 'margin-top:8px' }, resolve, update,
      h('button', { class: 'small ghost', title: 'Commits of your own on top of the PR head (addressing threads and/or your instructions), reviewed here and pushed to the PR branch', onclick: () => { S.tab = 'threads'; renderPr(); } }, 'Prepare a change…')));
}

async function gateDecision(gate) {
  const note = prompt(gate === 'clear' ? 'What did you check? (recorded with the decision; applies to this head only)' : 'Why is it suspicious?');
  if (!note) return;
  await run(gate === 'clear' ? 'Marked clear for this head' : 'Blocked', () => action('gate', { repo: S.pr.pr.repo, number: S.pr.pr.number, gate, note }));
  reloadPr();
}

// --- review tab ---
function snippetLines(c) {
  if (!S.diff || !c.path || !c.line) return null;
  const f = S.diff.files.find((x) => x.path === c.path); if (!f) return null;
  const side = c.side || 'RIGHT'; const key = side === 'LEFT' ? 'oldNo' : 'newNo';
  for (const hk of f.hunks) {
    const idx = hk.lines.findIndex((l) => l[key] === c.line && (side === 'LEFT' ? l.kind !== '+' : l.kind !== '-'));
    if (idx === -1) continue;
    const startNo = c.start_line || c.line;
    let from = hk.lines.findIndex((l) => l[key] === startNo); if (from === -1) from = idx;
    const lo = Math.max(0, Math.min(from, idx) - 3); const hi = Math.min(hk.lines.length, idx + 3);
    return hk.lines.slice(lo, hi).map((l) => ({ ...l, hl: l[key] >= startNo && l[key] <= c.line && (side === 'LEFT' ? l.kind !== '+' : l.kind !== '-') }));
  }
  return null;
}
function snippet(c) {
  const ls = snippetLines(c); if (!ls) return null;
  return h('pre', { class: 'snippet' }, ls.map((l) => h('div', { class: `${l.kind === '+' ? 'add' : l.kind === '-' ? 'del' : ''} ${l.hl ? 'hl' : ''}` },
    `${String(l.kind === '-' ? l.oldNo : l.newNo).padStart(5)} ${l.kind} ${l.text}`)));
}

function locLabel(c) {
  if (c.kind === 'reply') return 'reply in thread';
  if (c.kind === 'issue') return 'conversation reply';
  if (c.kind === 'file') return `${c.path} (file)`;
  return `${c.path}:${c.start_line ? `${c.start_line}-` : ''}${c.line}${c.side === 'LEFT' ? ' (old)' : ''}`;
}

function commentCard(c, { inDiff = false } = {}) {
  const rv = S.pr.review; const editable = rv && rv.status !== 'submitted' && c.state !== 'posted';
  const editKey = `${prKey()}:comment:${c.id}`;
  if (editable && draft.get(editKey)) S.editing.add(c.id);  // an unsaved edit reopens its editor
  const editing = editable && S.editing.has(c.id);
  const stopEditing = () => { draft.drop(editKey); S.editing.delete(c.id); };
  const thread = c.kind === 'reply' ? (S.pr.pr.analysis?.threads || []).find((t) => t.id === c.thread_id) : null;
  const toggle = h('input', { type: 'checkbox', checked: !!c.include, disabled: !editable || (!!c.anchor_error && !c.include),
    title: c.anchor_error || 'include in the review', onchange: (e) => run(null, () => action('comment-update', { id: c.id, patch: { include: e.target.checked } })).then(reloadPr) });
  const headBits = [h('label', { class: 'toggle' }, toggle, c.include ? 'post' : 'skip'),
    c.severity ? chip(c.severity, c.severity === 'BUG' || c.severity === 'SECURITY' ? 'bad' : c.severity === 'QUALITY' ? '' : 'warn') : null,
    h('a', { class: 'loc', href: '#', onclick: (e) => { e.preventDefault(); if (c.path) { S.tab = 'diff'; S.sel = c.id; renderPr(); setTimeout(() => document.getElementById(`c${c.id}`)?.scrollIntoView({ block: 'center' }), 50); } } }, locLabel(c)),
    chip(c.state, c.state), c.source !== 'ai' ? chip(c.source === 'github' ? 'added on GitHub' : 'yours', 'info') : null,
    c.meta.editedBy ? chip(`edited (${c.meta.editedBy})`) : null, c.resolve ? chip(c.meta.resolveOnly ? 'resolve only, no reply' : 'resolves thread', 'ok') : null,
    h('span', { class: 'grow' }), c.gh_url ? ext(c.gh_url, 'GitHub ↗') : null];
  const body = editing
    ? (() => {
      const cancel = () => { if (t.value !== c.body && !confirm('Discard your changes to this comment?')) return; stopEditing(); renderPr(); };
      const t = bindDraft(h('textarea', { rows: Math.min(24, Math.max(5, c.body.split('\n').length + 2)),
        onkeydown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save(); if (e.key === 'Escape') cancel(); } }),
      editKey, c.body, { label: `Edit of the comment on ${locLabel(c)}`, tab: 'review', edit: c.id });
      const save = () => run(c.state === 'staged' ? 'Saved (and updated on GitHub)' : 'Saved', () => action('comment-update', { id: c.id, patch: { body: t.value } }))
        .then(() => { stopEditing(); reloadPr(); });
      focusIfAsked(t);
      return h('div', {}, draftConflict(editKey, c.body), t, h('div', { class: 'editRow' }, h('button', { class: 'small primary', onclick: save }, 'Save (⌘↩)'),
        h('button', { class: 'small ghost', onclick: cancel }, 'Cancel'),
        c.body_ai && c.body_ai !== c.body ? h('button', { class: 'small ghost', onclick: () => { t.value = c.body_ai; t.dispatchEvent(new Event('input')); } }, 'Restore AI text') : null));
    })()
    : md(c.body);
  const aimeta = [c.meta.confidence ? `confidence ${c.meta.confidence}` : null, c.meta.agreement, c.meta.crossValidation, c.meta.assessment ? `assessment ${c.meta.assessment}` : null]
    .filter(Boolean).join(' · ');
  const reviseKey = `${prKey()}:revise:${c.id}`;
  const reviseInput = bindDraft(h('input', { placeholder: 'Ask Claude to change this comment…', style: 'flex:1; min-width:180px' }), reviseKey, '',
    { label: `Change request for the comment on ${locLabel(c)}`, tab: 'review' });
  return h('div', { class: `card ${c.include ? '' : 'off'} ${S.sel === c.id ? 'sel' : ''}`, id: inDiff ? `c${c.id}` : `rc${c.id}` },
    h('div', { class: 'cardHead' }, headBits),
    !inDiff ? snippet(c) : null,
    thread?.lastComment ? h('div', { class: 'cardBody small' }, h('div', { class: 'muted' }, `${thread.lastComment.author} wrote (${thread.state}):`), md(thread.lastComment.body)) : null,
    h('div', { class: 'cardBody' },
      aimeta ? h('div', { class: 'aimeta' }, aimeta) : null,
      c.meta.why ? h('div', { class: 'aimeta' }, `why: ${c.meta.why}`) : null,
      c.meta.notPostedWhy ? h('div', { class: 'aimeta' }, c.meta.notPostedWhy) : null,
      c.anchor_error ? h('div', { class: 'warnings' }, `Cannot be posted where it is: ${c.anchor_error}. Fold the point into the review body, or re-add it on a line of the diff.`) : null,
      c.error ? h('div', { class: 'warnings' }, `GitHub said: ${c.error}`) : null,
      body),
    editable && !editing ? h('div', { class: 'cardFoot' },
      h('button', { class: 'small', onclick: () => { S.editing.add(c.id); S.focus = editKey; renderPr(); } }, 'Edit'),
      c.kind === 'reply' ? h('label', { class: 'toggle small' }, h('input', { type: 'checkbox', checked: !!c.resolve,
        onchange: (e) => run(null, () => action('comment-update', { id: c.id, patch: { resolve: e.target.checked } })).then(reloadPr) }), 'resolve after submit') : null,
      reviseInput, h('button', { class: 'small', onclick: () => { if (!reviseInput.value.trim()) return;
        run('Queued a revision', () => action('revise', { repo: S.pr.pr.repo, number: S.pr.pr.number, instructions: `Comment ${c.id}: ${reviseInput.value}`, scope: [c.id] }))
          .then(() => draft.drop(reviseKey)).then(reloadPr); } }, 'Revise'),
      h('button', { class: 'small ghost danger', onclick: () => { if (confirm(c.source === 'ai' ? 'Exclude this comment?' : 'Delete this comment?')) run('Removed', () => action('comment-remove', { id: c.id })).then(reloadPr); } },
        c.source === 'ai' ? 'Drop' : 'Delete')) : null);
}

function renderReview() {
  const { review, pr } = S.pr;
  if (!review) {
    return h('div', { class: 'panel empty' }, h('p', {}, 'No review round yet.'),
      h('div', { class: 'actions', style: 'justify-content:center' },
        h('button', { class: 'primary', onclick: () => run('Queued', () => action('review', { repo: pr.repo, number: pr.number })).then(reloadPr) }, pr.analysis?.myLastReview ? 'Re-review with Claude' : 'AI review'),
        h('button', { onclick: () => run('Started', () => action('start-manual', { repo: pr.repo, number: pr.number })).then(() => { S.tab = 'diff'; reloadPr(); }) }, 'Review it myself (in the diff)')));
  }
  const editable = review.status !== 'submitted';
  const cs = review.comments.filter((c) => c.state !== 'removed');
  const order = { inline: 0, file: 0, reply: 1, issue: 2 };
  cs.sort((a, b) => order[a.kind] - order[b.kind] || String(a.path).localeCompare(String(b.path)) || (a.line || 0) - (b.line || 0) || a.seq - b.seq);
  const warnings = review.meta.warnings || [];
  const bodyKey = `${prKey()}:body:${review.id}`;
  if (editable && draft.get(bodyKey)) S.editing.add('body');  // an unsaved edit reopens its editor
  const bodyEditing = editable && S.editing.has('body');
  const bodyBox = bodyEditing ? (() => {
    const t = bindDraft(h('textarea', { rows: 10 }), bodyKey, review.body || '', { label: 'Edit of the review body', tab: 'review', edit: 'body' });
    const done = () => { draft.drop(bodyKey); S.editing.delete('body'); };
    const save = () => run('Saved', () => action('body', { review: review.id, body: t.value })).then(() => { done(); reloadPr(); });
    const cancel = () => { if (t.value !== (review.body || '') && !confirm('Discard your changes to the review body?')) return; done(); renderPr(); };
    t.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save(); if (e.key === 'Escape') cancel(); });
    focusIfAsked(t);
    return h('div', {}, draftConflict(bodyKey, review.body || ''), t, h('div', { class: 'editRow' }, h('button', { class: 'small primary', onclick: save }, 'Save (⌘↩)'), h('button', { class: 'small ghost', onclick: cancel }, 'Cancel')));
  })() : h('div', {}, review.body ? md(review.body) : h('p', { class: 'muted' }, 'No review body.'), editable ? h('button', { class: 'small', onclick: () => { S.editing.add('body'); S.focus = bodyKey; renderPr(); } }, 'Edit body') : null);
  const m = review.meta;
  const staleBox = review.stale?.length && review.status !== 'submitted' ? h('div', { class: 'staleBox' },
    h('strong', {}, 'Submitting is blocked: this draft is out of date.'),
    h('ul', {}, review.stale.map((r) => h('li', {}, r))),
    h('p', {}, 'Revisit it first: a re-review reads the new commits and replies, keeps the points that still apply, carries over your own comments, and replaces this draft.'),
    h('button', { class: 'primary small', onclick: () => run('Re-review queued', () => action('review', { repo: pr.repo, number: pr.number,
      type: pr.analysis?.myLastReview ? 're-review' : 'review' })).then(reloadPr) }, 'Re-review to revisit the draft')) : null;
  const top = h('div', { class: 'panel' },
    h('div', { class: 'actions' }, h('h2', { style: 'margin:0' }, `${review.kind === 're-review' ? 'Re-review' : review.kind === 'manual' ? 'Your review' : 'Review'} `), chip(review.status, review.status),
      review.recommended_event ? chip(`recommended: ${review.recommended_event.toLowerCase().replace('_', ' ')}`, review.recommended_event === 'APPROVE' ? 'ok' : review.recommended_event === 'REQUEST_CHANGES' ? 'bad' : '') : null,
      h('span', { class: 'mono small muted' }, `read ${review.head_sha?.slice(0, 10)}`), review.head_sha !== pr.head_sha ? chip('head moved since', 'warn') : null),
    review.recommended_why ? h('p', { class: 'small muted' }, review.recommended_why) : null,
    h('p', { class: 'small muted' }, [m.reviewers?.length ? `Draft by ${m.reviewers.join(', ')}` : null, m.coverage, m.tier ? `tier ${m.tier}` : null, m.gate?.state ? `gate ${m.gate.state}` : null].filter(Boolean).join(' · '), ' (private, never posted)'),
    warnings.length ? h('ul', { class: 'warnings' }, warnings.map((w) => h('li', {}, w))) : null,
    m.guidance?.length ? h('p', { class: 'small' }, h('strong', {}, 'Contributor guidance in the body: '),
      ...m.guidance.flatMap((x, i) => [i ? ' · ' : '', chip(x.key, 'warn'), ` ${x.why}${x.appended ? ' (appended by the desk)' : ''}`])) : null,
    h('h3', {}, 'Review body'), bodyBox);
  const dropped = m.dropped?.length ? h('details', { class: 'panel' }, h('summary', {}, `${m.dropped.length} dropped candidate finding(s)`),
    h('ul', { class: 'small' }, m.dropped.map((d) => h('li', {}, h('strong', {}, d.claim), ` — ${d.reason}`)))) : null;
  const assess = m.threads?.length ? h('details', { class: 'panel' }, h('summary', {}, `${m.threads.length} thread assessment(s)`),
    h('ul', { class: 'small' }, m.threads.map((t) => h('li', {}, chip(t.assessment, /ADDRESSED$/.test(t.assessment) && !/NOT|PARTIALLY/.test(t.assessment) ? 'ok' : 'warn'), ' ', md(t.why || ''),
      t.evidence?.length ? h('ul', {}, t.evidence.map((e) => h('li', {}, md(e)))) : null)))) : null;
  return h('div', {}, staleBox, top, cs.length ? cs.map((c) => commentCard(c)) : h('p', { class: 'muted' }, 'No comments. Add some in the Diff tab.'), assess, dropped, footbar());
}

function footbar() {
  const { review, pr } = S.pr;
  if (!review || review.status === 'submitted') {
    return review ? h('div', { class: 'footbar' }, chip('submitted', 'ok'), review.event ? ` as ${review.event}` : '', review.gh_url ? ext(review.gh_url, ' View on GitHub ↗') : '') : null;
  }
  if (S.submitting.has(subKey(pr.repo, pr.number))) {
    return h('div', { class: 'footbar' }, chip('submitting…', 'running'), h('span', { class: 'small muted' }, ' Being submitted to GitHub; this page updates when it is done.'));
  }
  const inc = review.comments.filter((c) => c.include && c.state !== 'removed' && !c.anchor_error);
  const staged = inc.filter((c) => c.state === 'staged').length;
  const local = inc.filter((c) => c.state !== 'staged' && c.kind !== 'issue').length;
  const lint = review.lints;
  return h('div', { class: 'footbar' },
    h('span', { class: 'small' }, `${inc.length} comment(s) to post`, review.status === 'staged' ? ` · ${staged} on GitHub (pending)${local ? ` · ${local} not staged yet` : ''}` : ''),
    lint?.blocking ? chip('lint: check before posting', 'bad') : null,
    h('span', { class: 'grow' }),
    h('button', { title: 'Create (or update) a pending review on GitHub. Only you see it. Add more comments there and submit when ready.',
      disabled: review.status === 'staged' && !local ? true : null,
      onclick: () => run(null, () => action('stage', { review: review.id })).then((r) => { toast(`Staged ${r.staged} comment(s)${r.failed.length ? `, ${r.failed.length} failed` : ''}. Continue on GitHub or submit here.`, !!r.failed.length); reloadPr(); }) },
    review.status === 'staged' ? 'Stage the rest' : 'Stage on GitHub'),
    review.status === 'staged' ? h('button', { onclick: () => run(null, () => action('sync-staged', { review: review.id })).then((r) => { toast(r.status === 'submitted' ? 'It was submitted on GitHub' : `Synced: ${r.added} added, ${r.edited} edited, ${r.removed} removed on GitHub`); reloadPr(); }) }, 'Sync from GitHub') : null,
    review.status === 'staged' ? ext(`${pr.url}/files`, h('button', {}, 'Continue on GitHub ↗')) : null,
    h('button', { class: 'primary', onclick: openSubmit, disabled: review.stale?.length ? true : null,
      title: review.stale?.length ? 'Out of date: revisit the draft first (see the note at the top)' : null }, 'Submit…'),
    h('button', { class: 'ghost danger', onclick: () => { if (confirm(review.status === 'staged' ? 'Discard this round and delete the pending review on GitHub?' : 'Discard this review round?')) run('Discarded', () => action('discard', { review: review.id })).then(reloadPr); } }, 'Discard'));
}

// --- submit ---
function openSubmit() {
  const { review, pr } = S.pr; const d = $('#submitDialog'); const f = $('#submitForm');
  const rec = review.recommended_event || 'COMMENT';
  f.event.value = rec === 'APPROVE' ? 'COMMENT' : rec;
  // The same draft as the review body editor: closing the dialog keeps what was typed (it reopens the editor).
  const bodyKey = `${prKey()}:body:${review.id}`; const orig = review.body || '';
  f.body.value = draft.get(bodyKey)?.v ?? orig;
  f.body.oninput = () => { if (f.body.value !== orig) draft.set(bodyKey, f.body.value, orig, { label: 'Edit of the review body', tab: 'review', edit: 'body' }); else draft.drop(bodyKey); };
  const inc = review.comments.filter((c) => c.include && c.state !== 'removed' && !c.anchor_error);
  $('#submitSummary').replaceChildren(...[h('p', {}, `${inc.length} comment(s): ${inc.filter((c) => c.kind === 'inline' || c.kind === 'file').length} on code, ${inc.filter((c) => c.kind === 'reply').length} thread replies, ${inc.filter((c) => c.kind === 'issue').length} conversation replies.`,
    review.status === 'staged' ? ' Comments added on GitHub to the pending review are included.' : ' They are staged and submitted in one go.'),
  rec === 'APPROVE' ? h('p', { class: 'warnings' }, 'The draft recommends approving. Choose Approve yourself if you agree.') : null].filter(Boolean));
  const lint = review.lints; const box = $('#submitLints'); box.replaceChildren();
  const acks = [];
  if (lint?.security?.length) { const cb = h('input', { type: 'checkbox', value: 'security' }); acks.push(cb); box.append(h('div', { class: 'lintBox' }, `The text mentions ${lint.security.join(', ')}. Never disclose a vulnerability on a public PR.`, h('label', {}, cb, 'This is not a disclosure'))); }
  for (const t of lint?.tooling || []) { const cb = h('input', { type: 'checkbox', value: t.label }); acks.push(cb); box.append(h('div', { class: 'lintBox' }, `The text describes how the review was run (${t.label}, in ${t.where.join(', ')}).`, h('label', {}, cb, 'Intended; post it'))); }
  // CI on approval: approve held workflow runs; update the branch from its base when the PR has been quiet.
  const ciBox = $('#submitCi'); const ciOpts = { approveRuns: null, updateBranch: null };
  const showCi = () => { ciBox.hidden = f.event.value !== 'APPROVE'; };
  for (const r of f.querySelectorAll('input[name=event]')) r.onchange = showCi;
  ciBox.replaceChildren(h('div', { class: 'muted' }, 'Checking workflow runs and the branch…')); showCi();
  const ciReq = S.pr.pr;
  api(`ci?repo=${encodeURIComponent(ciReq.repo)}&number=${ciReq.number}`).then((c) => {
    if (!d.open) return;
    const day = (t) => (t ? t.slice(0, 10) : 'never');
    const ap = h('input', { type: 'checkbox', checked: c.defaults.approveRuns, disabled: c.gateBlocks });
    const up = h('input', { type: 'checkbox', checked: c.defaults.updateBranch, disabled: c.gateBlocks || !c.canUpdate || c.behindBy === 0 });
    ciOpts.approveRuns = ap; ciOpts.updateBranch = up;
    ciBox.replaceChildren(...[
      c.gateBlocks ? h('div', { class: 'lintBox' }, `Security gate is "${c.gate}": workflow runs and branch updates are disabled.`) : null,
      h('label', {}, ap, h('span', {}, 'Approve workflow runs waiting for approval')),
      h('div', { class: 'why' }, c.pending.length ? `${c.pending.length} run(s) waiting: ${c.pending.map((r) => r.name).join(', ')}` : `None waiting right now on ${c.head.slice(0, 7)} (${c.runs} run(s) in total). Runs started by a branch update are approved too.`),
      h('label', {}, up, h('span', {}, `Update the branch from ${c.base} and approve the new runs`)),
      h('div', { class: 'why' }, [
        c.behindBy === 0 ? `Already up to date with ${c.base}.` : c.behindBy != null ? `${c.behindBy} commit(s) behind ${c.base}.` : '',
        !c.canUpdate ? 'Not possible: the fork does not allow maintainer edits.' : '',
        `Last commit ${day(c.lastCommitAt)}, last workflow run ${day(c.lastRunAt)}.`,
        c.quiet ? `No activity in ${c.quietDays} days: on by default so CI passes on the latest changes before merging.` : `Recent activity: off by default.`,
      ].filter(Boolean).join(' ')),
    ].filter(Boolean));
  }).catch((e) => { if (d.open) ciBox.replaceChildren(h('div', { class: 'lintBox' }, `Could not check workflow runs: ${e.message}`)); });
  d.onclose = async () => {
    if (d.returnValue !== 'ok') return;
    try {
      if (acks.length) {
        if (acks.some((a) => !a.checked)) throw new Error('acknowledge the lint findings, or edit the text');
        await action('ack', { review: review.id, labels: acks.map((a) => a.value) });
      }
    } catch (e) { toast(e.message, true); return; }
    // Straight back to the lane; the submission carries on in the background.
    const key = subKey(pr.repo, pr.number); const prHref = `#/pr/${pr.repo}/${pr.number}`;
    S.submitting.set(key, { at: Date.now() }); showSubmitting();
    toast(`Submitting #${pr.number} to GitHub…`);
    if (onPrRoute(pr.repo, pr.number)) location.hash = `#/lane/${S.lane}`;
    action('submit', { review: review.id, event: f.event.value, body: f.body.value,
      ci: { approveRuns: !!ciOpts.approveRuns?.checked, updateBranch: !!ciOpts.updateBranch?.checked } })
      .then((r) => { draft.drop(bodyKey); return r; })
      .then((r) => toast(r.submittedOnGitHub ? `#${pr.number} had already been submitted on GitHub`
        : `#${pr.number}: review submitted (${r.event.toLowerCase().replace('_', ' ')})${r.ci?.updateBranch === 'requested' ? '; branch update requested, new runs get approved as they start' : ''}${r.ci?.approved?.length ? `; approved ${r.ci.approved.length} workflow run(s)` : ''}${r.errors?.length ? ` with follow-up errors: ${r.errors.join('; ')}` : ''}`,
      !!r.errors?.length, r.errors?.length ? prHref : null))
      .catch((e) => toast(`#${pr.number}: not submitted — ${e.message} (click to open)`, true, prHref))
      .finally(async () => {
        S.submitting.delete(key); showSubmitting();
        await refreshState();
        if ($('#rows')) { boardSig = ''; refreshBoard(); }
        if (onPrRoute(pr.repo, pr.number)) reloadPr();
      });
  };
  d.showModal();
}

// --- diff tab ---
function renderDiff() {
  if (!S.diff) return h('div', { class: 'panel empty' }, 'The diff could not be loaded.');
  const { review, pr } = S.pr;
  const cs = (review?.comments || []).filter((c) => c.state !== 'removed' && c.path);
  const at = new Map();
  for (const c of cs) { const k = `${c.path}|${c.side || 'RIGHT'}|${c.line ?? 'file'}`; if (!at.has(k)) at.set(k, []); at.get(k).push(c); }
  const canComment = !review || review.status !== 'submitted';
  const note = h('p', { class: 'small muted' }, canComment ? 'Click a line number to comment (old-side number for removed lines). Shift-click a second line in the same hunk for a range.' : 'This round is submitted.');
  return h('div', {}, note, S.diff.sha !== pr.head_sha ? h('p', { class: 'warnings' }, `Showing the diff at ${S.diff.sha.slice(0, 10)}, the commit this review read. The PR head is ${pr.head_sha.slice(0, 10)}.`) : null,
    S.diff.files.map((f) => {
      const fileCs = at.get(`${f.path}|RIGHT|file`) || [];
      const big = f.lines > 800 && !S.editing.has(`open:${f.path}`) && !cs.some((c) => c.path === f.path) && S.newAt?.path !== f.path;
      const bodyEl = h('div', { class: 'diffBody' });
      if (!big) {
        for (const hk of f.hunks) {
          bodyEl.append(h('div', { class: 'hunk' }, `@@ -${hk.oldStart},${hk.oldLines} +${hk.newStart},${hk.newLines} @@`));
          for (const l of hk.lines) {
            const side = l.kind === '-' ? 'LEFT' : 'RIGHT'; const no = side === 'LEFT' ? l.oldNo : l.newNo;
            const selKey = `${f.path}|${side}|${no}`;
            const pick = (sideClicked, e) => {
              if (!canComment) return;
              const s = sideClicked; const n = s === 'LEFT' ? l.oldNo : l.newNo; if (!n) return;
              if (e.shiftKey && S.newAt && !S.newAt.file && S.newAt.path === f.path && S.newAt.side === s) openNewComment({ ...S.newAt, start: Math.min(S.newAt.line, n), line: Math.max(S.newAt.line, n) }, { widen: true });
              else openNewComment({ path: f.path, side: s, line: n, start: null });
            };
            const inSel = S.newAt && S.newAt.path === f.path && S.newAt.side === side && no >= (S.newAt.start || S.newAt.line) && no <= S.newAt.line;
            bodyEl.append(h('div', { class: `row ${inSel ? 'sel' : ''}` },
              h('span', { class: 'num', onclick: (e) => pick('LEFT', e), title: l.oldNo ? 'comment on the old line' : null }, l.oldNo ?? ''),
              h('span', { class: 'num', onclick: (e) => pick(l.kind === '-' ? 'LEFT' : 'RIGHT', e), title: 'comment on this line' }, l.newNo ?? ''),
              h('span', { class: `ln ${l.kind === '+' ? 'add' : l.kind === '-' ? 'del' : ''}` }, `${l.kind === ' ' ? ' ' : l.kind} ${l.text}`)));
            const here = at.get(selKey) || [];
            if (here.length) bodyEl.append(h('div', { class: 'inlineCards' }, here.map((c) => commentCard(c, { inDiff: true }))));
            if (S.newAt && S.newAt.path === f.path && S.newAt.side === side && S.newAt.line === no) bodyEl.append(h('div', { class: 'inlineCards' }, newCommentBox()));
          }
        }
        if (f.truncated) bodyEl.append(h('div', { class: 'hunk' }, 'Diff truncated here; the rest is on GitHub.'));
      } else {
        bodyEl.append(h('div', { class: 'hunk' }, h('button', { class: 'small', onclick: () => { S.editing.add(`open:${f.path}`); renderPr(); S.editing.delete(`open:${f.path}`); } }, `Show ${f.lines} lines`)));
      }
      return h('div', { class: 'diff' },
        h('div', { class: 'diffHead' }, chip(f.status), h('span', {}, f.path), f.oldPath && f.oldPath !== f.path ? h('span', { class: 'muted' }, `← ${f.oldPath}`) : null, h('span', { class: 'grow' }),
          canComment ? h('button', { class: 'small ghost', onclick: () => openNewComment({ path: f.path, side: 'RIGHT', line: null, file: true }) }, 'Comment on file') : null),
        S.newAt?.file && S.newAt.path === f.path ? h('div', { class: 'inlineCards' }, newCommentBox()) : null,
        fileCs.length ? h('div', { class: 'inlineCards' }, fileCs.map((c) => commentCard(c, { inDiff: true }))) : null,
        bodyEl);
    }));
}

const newCommentKey = (a) => `${prKey()}:new:${a.path}|${a.side}|${a.file ? 'file' : `${a.start || ''}-${a.line}`}`;
/** Open the new-comment box at `at`; a shift-click that widens the range takes the text typed so far along. */
function openNewComment(at, { widen = false } = {}) {
  const was = S.newAt;
  S.newAt = at;
  const key = newCommentKey(at);
  if (widen && was) {
    const d = draft.get(newCommentKey(was));
    if (d && !draft.get(key)) { draft.drop(newCommentKey(was)); draft.set(key, d.v, '', { ...d.meta, newAt: { ...at } }); }
  }
  S.focus = key;
  renderPr();
}

function newCommentBox() {
  const a = S.newAt;
  const where = `${a.path}${a.file ? ' (file)' : `:${a.start ? `${a.start}-` : ''}${a.line}${a.side === 'LEFT' ? ' (old)' : ''}`}`;
  const key = newCommentKey(a);
  const t = bindDraft(h('textarea', { rows: 5, placeholder: 'Your comment (markdown). ⌘↩ to add.' }), key, '', { label: `New comment on ${where}`, tab: 'diff', newAt: { ...a } });
  const close = () => { draft.drop(key); S.newAt = null; S.editing.delete('new'); };
  const add = async () => {
    if (!t.value.trim()) return;
    await run('Added', async () => {
      let rid = S.pr.review?.id;
      if (!rid) rid = (await action('start-manual', { repo: S.pr.pr.repo, number: S.pr.pr.number })).review;
      await action('comment-add', { review: rid, path: a.path, line: a.line, startLine: a.start, side: a.side, kind: a.file ? 'file' : 'inline', body: t.value });
    });
    close(); reloadPr();
  };
  const cancel = () => { if (t.value.trim() && !confirm('Discard this comment?')) return; close(); renderPr(); };
  t.addEventListener('focus', () => S.editing.add('new'));
  t.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) add(); if (e.key === 'Escape') cancel(); });
  focusIfAsked(t);
  return h('div', { class: 'card' }, h('div', { class: 'cardHead' }, `New comment on ${where}`),
    h('div', { class: 'cardBody' }, t, h('div', { class: 'editRow' }, h('button', { class: 'small primary', onclick: add }, 'Add comment'),
      h('button', { class: 'small ghost', onclick: cancel }, 'Cancel'))));
}

// --- threads tab ---
const ACTION_LABEL = { resolve: 'Resolve', 'reply-resolve': 'Reply and resolve', nag: 'Nudge the author (reply, keep open)', issue: 'Follow-up issue, reply and resolve', leave: 'Leave open' };
const firstLine = (t) => String(t || '').replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' ').trim();

/** A prefilled follow-up issue for a thread: the reviewer's point, quoted, with links back. */
function issueDraft(t) {
  const { pr, item } = S.pr;
  const first = t.comments[0] || {};
  const head = String(first.body || '').split('\n').find((l) => l.trim()) || '';
  const sev = /\[(BUG|SECURITY|CORRECTNESS)\]/i.test(head) ? 'fix' : 'improve';
  const point = firstLine(head.replace(/\*\*|__|`/g, '').replace(/^\s*\[[A-Z_-]+\]\s*/, '').replace(/^#+\s*/, '')) || firstLine(first.body);
  const type = sev;
  const quote = String(first.body || '').slice(0, 1200).split('\n').map((l) => `> ${l}`).join('\n');
  const later = t.comments.slice(1).filter((c) => c.author !== first.author).slice(-1)[0];
  return {
    title: `[${type}]${item.component ? `[${item.component}]` : ''} ${point.slice(0, 90)}${point.length > 90 ? '…' : ''}`,
    body: `While reviewing #${pr.number} (${pr.title}), ${first.author || 'a reviewer'} raised this point on \`${t.path}${t.line ? `:${t.line}` : ''}\`:\n\n${quote}\n\n${later ? `${later.author} replied:\n\n${String(later.body).slice(0, 800).split('\n').map((l) => `> ${l}`).join('\n')}\n\n` : ''}It is out of scope for #${pr.number}, so it is tracked here.`,
    reply: 'Thanks, let\'s handle this separately: {issue}.',
  };
}

async function applyThreadActions(ids, rows) {
  const n = rows.length;
  const lines = rows.map((r) => `${r.path}:${r.line ?? ''} — ${ACTION_LABEL[r.action]}${r.action === 'issue' ? `: "${r.issue_title}"` : ''}`);
  if (!confirm(`Apply ${n} thread action(s) on GitHub now?\n\n${lines.join('\n')}\n\nReplies and issues are posted as you; resolved threads unblock the merge.`)) return;
  const go = (ack) => action('threads-apply', { repo: S.pr.pr.repo, number: S.pr.pr.number, ids, ack });
  let res;
  try { res = await go([]); } catch (e) {
    if (e.code !== 'LINT') { toast(e.message, true); return; }
    if (!confirm(`${e.message}\n\nPost it anyway?`)) return;
    const ack = [...(e.lint?.security?.length ? ['security'] : []), ...(e.lint?.tooling || []).map((x) => x.label)];
    try { res = await go(ack); } catch (e2) { toast(e2.message, true); return; }
  }
  const ok = res.results.filter((r) => r.status === 'applied'); const bad = res.results.filter((r) => r.status !== 'applied');
  toast(`${ok.length} applied${ok.filter((r) => r.issue).length ? ` (issue ${ok.filter((r) => r.issue).map((r) => `#${r.issue}`).join(', ')})` : ''}${bad.length ? `; ${bad.length} not: ${bad.map((r) => r.error || r.note).join('; ')}` : ''}`, bad.some((r) => r.status === 'failed'));
  reloadPr();
}

function renderThreadPlan() {
  const rows = S.pr.threadActions || [];
  if (!rows.length) return null;
  const live = rows.filter((r) => ['proposed', 'failed'].includes(r.status));
  const save = (r, patch) => action('thread-action-update', { id: r.id, patch }).then(() => Object.assign(r, { ...patch.action ? { action: patch.action } : {},
    ...patch.reply !== undefined ? { reply: patch.reply } : {}, ...patch.issueTitle !== undefined ? { issue_title: patch.issueTitle } : {},
    ...patch.issueBody !== undefined ? { issue_body: patch.issueBody } : {}, ...patch.include !== undefined ? { include: patch.include } : {} })).then(() => true)
    .catch((e) => { toast(e.message, true); return false; });
  const editKey = (r) => `ta${r.id}`;
  // Saved when a field loses focus; the draft covers the time until then (and a failed save).
  const field = (r, el, val, key, label) => {
    const dk = `${prKey()}:ta:${r.id}:${key}`;
    if (!['proposed', 'failed'].includes(r.status)) { el.value = val || ''; return el; }
    bindDraft(el, dk, val || '', { label: `${label} for the thread on ${r.path}:${r.line ?? ''}`, tab: 'threads' });
    el.addEventListener('focus', () => S.editing.add(editKey(r)));
    el.addEventListener('blur', () => {
      S.editing.delete(editKey(r));
      if ((el.value || '') !== (val || '')) save(r, { [key]: el.value }).then((ok) => { if (ok) draft.drop(dk); });
    });
    return el;
  };
  const card = (r) => {
    const editable = ['proposed', 'failed'].includes(r.status);
    const sel = h('select', { class: 'small', disabled: editable ? null : true, onchange: (e) => save(r, { action: e.target.value }).then(renderPr) },
      ...Object.entries(ACTION_LABEL).map(([k, v]) => h('option', { value: k, selected: r.action === k ? true : null }, v)));
    const text = (val, key, rowsN, ph) => field(r, h('textarea', { rows: rowsN, placeholder: ph, disabled: editable ? null : true }), val, key, key === 'reply' ? 'Reply' : 'Issue body');
    const mine = r.reviewer && r.reviewer === S.state?.login;
    return h('div', { class: 'card' },
      h('div', { class: 'cardHead' }, editable ? h('input', { type: 'checkbox', checked: r.include ? true : null, title: 'Apply this one', onchange: (e) => save(r, { include: e.target.checked }).then(renderPr) }) : null,
        h('span', { class: 'loc' }, `${r.path}:${r.line ?? ''}`), r.reviewer ? chip(mine ? 'your thread' : `${r.reviewer}'s thread`, mine ? '' : 'info') : null,
        r.verdict ? chip(r.verdict.toLowerCase().replace('_', ' '), { ADDRESSED: 'ok', OBSOLETE: 'ok', NOT_ADDRESSED: 'warn', FOLLOW_UP: 'attn', NEEDS_HUMAN: 'warn' }[r.verdict] || '') : null,
        chip(r.status, { applied: 'ok', failed: 'bad', skipped: '' }[r.status] || ''), h('span', { class: 'grow' }), r.url ? ext(r.url, 'GitHub ↗') : null),
      h('div', { class: 'cardBody' },
        r.evidence ? h('div', { class: 'small muted' }, md(r.evidence)) : null,
        h('div', { class: 'editRow' }, sel),
        r.action === 'issue' ? [field(r, h('input', { type: 'text', class: 'wide', placeholder: 'Issue title', disabled: editable ? null : true }), r.issue_title, 'issueTitle', 'Issue title'),
        text(r.issue_body, 'issueBody', 6, 'Issue body (a link back to the thread is added)')] : null,
        ['issue', 'nag', 'reply-resolve'].includes(r.action) ? text(r.reply, 'reply', 2, r.action === 'issue' ? 'Thread reply; {issue} becomes the issue reference' : 'Thread reply') : null,
        r.result?.issueUrl ? h('div', { class: 'small' }, 'Issue: ', ext(r.result.issueUrl, `#${r.result.issue}`)) : null,
        r.result?.replyUrl ? h('div', { class: 'small' }, ext(r.result.replyUrl, 'Reply ↗')) : null,
        r.result?.error ? h('div', { class: 'small bad' }, r.result.error) : r.result?.note ? h('div', { class: 'small muted' }, r.result.note) : null));
  };
  const ticked = live.filter((r) => r.include && r.action !== 'leave');
  return h('div', { class: 'panel' }, h('div', { class: 'actions' }, h('h2', { style: 'margin:0' }, 'Thread plan'), h('span', { class: 'grow' }),
    live.length ? h('button', { class: 'small primary', disabled: ticked.length ? null : true, onclick: () => applyThreadActions(ticked.map((r) => r.id), ticked) }, `Apply ${ticked.length} ticked`) : null),
  h('p', { class: 'small muted' }, 'One action per open thread. Other reviewers\' threads start unticked: resolving them is their call unless they agreed. Nothing is posted until you apply.'),
  rows.map(card));
}

const issueKeys = (threadId) => Object.fromEntries(['title', 'body', 'reply'].map((f) => [f, `${prKey()}:issue:${threadId}:${f}`]));
/** The follow-up issue form is open for the thread: opened by a click, or holding unsaved text. */
const issueOpen = (threadId) => S.issueFor === threadId || Object.values(issueKeys(threadId)).some((k) => draft.get(k));

function issueForm(t) {
  const d = issueDraft(t);
  const k = issueKeys(t.id);
  const meta = (what) => ({ label: `Follow-up issue ${what} for ${t.path}:${t.line ?? ''}`, tab: 'threads', issueFor: t.id });
  const title = bindDraft(h('input', { type: 'text', class: 'wide', onfocus: () => S.editing.add('issue') }), k.title, d.title, meta('title'));
  const body = bindDraft(h('textarea', { rows: 8, onfocus: () => S.editing.add('issue') }), k.body, d.body, meta('body'));
  const reply = bindDraft(h('textarea', { rows: 2, onfocus: () => S.editing.add('issue') }), k.reply, d.reply, meta('reply'));
  const forget = () => { draft.drop(k.title, k.body, k.reply); S.issueFor = null; S.editing.delete('issue'); };
  const close = () => { if (draft.get(k.title) || draft.get(k.body) || draft.get(k.reply)) { if (!confirm('Discard your changes to this follow-up issue?')) return; } forget(); renderPr(); };
  return h('div', { class: 'card' }, h('div', { class: 'cardHead' }, `Follow-up issue for ${t.path}:${t.line ?? ''}`),
    h('div', { class: 'cardBody' }, h('label', { class: 'small muted' }, 'Title'), title, h('label', { class: 'small muted' }, 'Body (a link back to the thread is added)'), body,
      h('label', { class: 'small muted' }, 'Reply in the thread ({issue} becomes the issue reference); the thread is then resolved'), reply,
      h('div', { class: 'editRow' }, h('button', { class: 'small primary', onclick: async () => {
        if (!title.value.trim()) return toast('The issue needs a title', true);
        const { id } = await run(null, () => action('thread-action-add', { repo: S.pr.pr.repo, number: S.pr.pr.number, threadId: t.id, kind: 'issue', issueTitle: title.value, issueBody: body.value, reply: reply.value }));
        forget();  // it is saved as a thread action now (shown in the thread plan if applying it fails)
        await applyThreadActions([id], [{ path: t.path, line: t.line, action: 'issue', issue_title: title.value }]);
      } }, 'Create issue and resolve'), h('button', { class: 'small ghost', onclick: close }, 'Cancel'))));
}

// --- a change to the PR: commits on top of its head that address threads (any number) and/or free-text instructions ---
// The ticked threads are kept like a draft, so they survive leaving the PR page too.
const changeTicksKey = () => `${prKey()}:change:threads`;
function changeSel() {
  try { return new Set(JSON.parse(draft.get(changeTicksKey())?.v || '[]')); } catch { return new Set(); }
}
function setChangeSel(sel) {
  if (sel.size) draft.set(changeTicksKey(), JSON.stringify([...sel]), '[]'); else draft.drop(changeTicksKey());
}
function changeBox(t) {
  const sel = changeSel();
  const cb = h('input', { type: 'checkbox', checked: sel.has(t.id) ? true : null, onchange: (e) => { if (e.target.checked) sel.add(t.id); else sel.delete(t.id); setChangeSel(sel); renderPr(); } });
  return h('label', { class: 'small', title: 'Address this thread in a change you push to the PR branch (several threads can go in one batch)' }, cb, ' address in a change');
}
function diffPre(text) {
  return h('div', { class: 'diff' }, h('div', { class: 'diffBody', style: 'max-height:520px;overflow:auto' },
    String(text || '').split('\n').map((l) => h('div', { class: `ln ${l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : l.startsWith('@@') ? 'hunk' : ''}` }, l || ' '))));
}
function renderChange() {
  const { pr } = S.pr; const sel = changeSel();
  const cj = S.pr.jobs.find((j) => j.type === 'change' && !j.result?.discarded && !(j.status === 'cancelled' && !j.result?.change));
  const live = cj && !cj.result?.pushed && !['failed', 'cancelled'].includes(cj.status) ? cj : null;
  const open = new Map((S.pr.openThreads || []).map((t) => [t.id, t]));
  const blocked = !S.pr.execAllowed ? 'The security gate is not clear for this head: clear it (after checking the diff) before anything from the PR is checked out.' : null;
  const form = () => {
    const textKey = `${prKey()}:change:text`;
    const ta = bindDraft(h('textarea', { rows: 3, placeholder: 'What else to change (optional when threads are ticked): e.g. "Rename the flag to fooEnabled and update the docs"' }),
      textKey, '', { label: 'Instructions for a change', tab: 'threads' });
    const go = (manual) => async () => {
      const threadIds = [...sel].filter((id) => open.has(id));
      if (!threadIds.length && !ta.value.trim()) return toast('Tick at least one thread below, or write what to change', true);
      await run(manual ? 'Worktree ready' : 'Queued', () => action('change-prepare', { repo: pr.repo, number: pr.number, threadIds, instructions: ta.value, manual }));
      draft.drop(textKey, changeTicksKey()); reloadPr();
    };
    return [h('p', { class: 'small muted' }, `New commits on top of the PR head, pushed to the PR branch as you after you review them. ${sel.size ? `${sel.size} thread(s) ticked.` : 'Tick the threads to address below.'}`),
      ta, h('div', { class: 'actions', style: 'margin-top:6px' },
        h('button', { class: 'small primary', disabled: blocked ? true : null, title: blocked || 'Claude makes the commits in a worktree of the PR head, builds and tests them, and proposes the thread replies', onclick: go(false) }, 'Prepare with Claude'),
        h('button', { class: 'small', disabled: blocked ? true : null, title: blocked || 'Only the worktree is created; you commit there yourself, then "Check commits"', onclick: go(true) }, 'I\'ll make it in a worktree')),
      blocked ? h('p', { class: 'small muted' }, blocked) : null];
  };
  if (!live) {
    const last = cj?.result?.pushed ? h('p', { class: 'small' }, chip('pushed', 'ok'), ` ${cj.result.change?.commits?.length || ''} commit(s) to ${cj.result.pushed.to} ${ago(cj.result.pushed.at)}`,
      (cj.result.threadResults || []).length ? ` · ${(cj.result.threadResults || []).filter((x) => x.resolved).length} thread(s) resolved` : '') : cj?.status === 'failed' ? h('p', { class: 'small' }, chip('change failed', 'bad'), ` ${cj.result?.error || ''} `, h('button', { class: 'small ghost', onclick: () => openLog(cj.id) }, 'Log')) : null;
    return h('div', { class: 'panel' }, h('h2', {}, 'Prepare a change'), last, ...form());
  }
  const c = live.result?.change; const stale = c && c.head !== pr.head_sha;
  const running = ['queued', 'running'].includes(live.status);
  const replies = (c?.replies || []).map((r) => ({ ...r }));
  const save = () => action('change-replies', { job: live.id, replies }).then(() => true).catch((e) => { toast(e.message, true); return false; });
  const replyRows = replies.map((r) => {
    // Saved on change (when the field loses focus); the draft covers the time until then and a failed save.
    const k = `${prKey()}:change-reply:${live.id}:${r.threadId}`;
    const ta = bindDraft(h('textarea', { rows: 2, onchange: (e) => { r.reply = e.target.value; save().then((ok) => { if (ok) draft.drop(k); }); } }),
      k, r.reply || '', { label: `Reply after the push in the thread on ${r.path}:${r.line ?? ''}`, tab: 'threads' });
    if (ta.value !== (r.reply || '')) r.reply = ta.value;  // a restored draft is what the push posts
    return h('div', { class: 'card' }, h('div', { class: 'cardHead' }, h('span', { class: 'loc' }, `${r.path}:${r.line ?? ''}`), r.reviewer ? chip(r.reviewer === S.state?.login ? 'your thread' : `${r.reviewer}'s thread`, 'info') : null,
      h('span', { class: 'grow' }), r.url ? ext(r.url, 'GitHub ↗') : null),
    h('div', { class: 'cardBody' }, ta, h('div', { class: 'actions small' },
      h('label', {}, h('input', { type: 'checkbox', checked: r.post !== false ? true : null, onchange: (e) => { r.post = e.target.checked; save(); } }), ' post'),
      h('label', {}, h('input', { type: 'checkbox', checked: r.resolve ? true : null, onchange: (e) => { r.resolve = e.target.checked; save(); } }), ' resolve the thread'),
      h('span', { class: 'muted' }, '{commits} becomes links to the pushed commits'))));
  });
  const push = async () => {
    const posting = replies.filter((r) => r.post !== false && (r.reply?.trim() || r.resolve));
    if (!confirm(`Push ${c.commits.length} commit(s) to the PR branch of #${pr.number} as you?\n\n${c.commits.map((x) => `${x.sha.slice(0, 10)} ${x.subject}`).join('\n')}\n${c.stat}\n\nA fast-forward of ${c.head.slice(0, 10)}. Then ${posting.length} thread(s): ${posting.filter((r) => r.reply?.trim()).length} reply, ${posting.filter((r) => r.resolve).length} resolve.`)) return;
    const go = (ack) => action('change-push', { job: live.id, replies, ack });
    let res;
    try { res = await go([]); } catch (e) {
      if (e.code !== 'LINT') { toast(e.message, true); return; }
      if (!confirm(`${e.message}\n\nPush and post anyway?`)) return;
      const ack = [...(e.lint?.security?.length ? ['security'] : []), ...(e.lint?.tooling || []).map((x) => x.label)];
      try { res = await go(ack); } catch (e2) { toast(e2.message, true); return; }
    }
    const bad = (res.threads || []).filter((x) => x.status === 'failed');
    toast(`Pushed ${res.pushed.slice(0, 10)} to ${res.to}${bad.length ? `; ${bad.length} thread(s) failed: ${bad.map((x) => x.error).join('; ')}` : ''}`, bad.length > 0);
    reloadPr();
  };
  const askKey = `${prKey()}:change-ask:${live.id}`;
  const ask = bindDraft(h('textarea', { rows: 2, placeholder: 'Ask Claude to change something in these commits (it continues in the same worktree)' }), askKey, '',
    { label: 'Request to Claude about the prepared change', tab: 'threads' });
  const threadsOf = (live.args.threadIds || []).map((id) => open.get(id)).filter(Boolean);
  return h('div', { class: 'panel' }, h('h2', {}, 'Prepared change'),
    h('div', { class: 'small' }, chip(`change ${live.status}`, live.status), ' ', h('button', { class: 'small ghost', onclick: () => openLog(live.id) }, 'Log'),
      running ? h('button', { class: 'small ghost', onclick: () => run('Cancelled', () => action('cancel-job', { job: live.id })).then(reloadPr) }, 'Cancel') : null,
      ` · ${threadsOf.length} thread(s)${live.args.instructions ? ' + instructions' : ''}`),
    live.args.instructions ? h('div', { class: 'small muted' }, 'Instructions: ', live.args.instructions) : null,
    live.worktree ? h('div', { class: 'small', style: 'margin-top:4px' }, 'Worktree: ', h('code', {}, live.worktree), ' ',
      h('button', { class: 'small ghost', onclick: () => action('open-editor', { path: live.worktree }) }, 'Open in VS Code'),
      h('button', { class: 'small ghost', onclick: () => navigator.clipboard?.writeText(live.worktree).then(() => toast('Copied')) }, 'Copy path')) : null,
    live.status === 'waiting' && live.result?.question ? h('p', { class: 'small' }, live.result.question) : null,
    live.result?.summary ? h('details', {}, h('summary', {}, 'What Claude did'), md(live.result.summary)) : null,
    stale ? h('p', { class: 'small' }, chip('out of date', 'bad'), ` The PR head moved to ${pr.head_sha.slice(0, 10)} since this change was made on ${c.head.slice(0, 10)}: discard it and prepare it again.`) : null,
    c ? [h('h3', {}, `${c.commits.length} commit(s) · ${c.stat}`),
      h('ul', { class: 'small mono' }, c.commits.map((x) => h('li', {}, `${x.sha.slice(0, 10)} ${x.subject} `, h('span', { class: 'muted' }, x.author)))),
      h('details', { open: true }, h('summary', {}, `Diff on top of the PR head${c.diffTruncated ? ' (truncated)' : ''}`), diffPre(c.diff)),
      replies.length ? [h('h3', {}, 'Thread replies (posted after the push)'), ...replyRows] : null]
      : h('p', { class: 'small muted' }, running ? 'Claude is preparing the commits…' : 'No commits checked yet.'),
    h('div', { class: 'actions', style: 'margin-top:8px' },
      h('button', { class: 'small', disabled: running || !live.worktree ? true : null, title: 'Check the commits in the worktree (on top of the head, no merge commit, clean tree) and show them here; run it again after editing them', onclick: () => run('Checked', () => action('change-check', { job: live.id })).then(reloadPr) }, 'Check commits'),
      h('button', { class: 'small primary', disabled: !c || running || stale ? true : null, onclick: push }, c ? `Push ${c.commits.length} commit(s) to the PR branch` : 'Push to the PR branch'),
      h('span', { class: 'grow' }),
      h('button', { class: 'small ghost', disabled: running ? true : null, onclick: () => { if (confirm('Discard this change (its worktree and commits)?')) run('Discarded', () => action('change-discard', { job: live.id })).then(reloadPr); } }, 'Discard')),
    !running ? h('div', { class: 'editRow', style: 'margin-top:8px' }, ask, h('button', { class: 'small', onclick: async () => {
      if (!ask.value.trim()) return;
      await run('Sent; Claude continues', () => action('reply-job', { job: live.id, text: ask.value })); draft.drop(askKey); reloadPr();
    } }, 'Ask Claude')) : null);
}

function renderThreads() {
  const { pr } = S.pr;
  const a = pr.analysis || {};
  const mine = a.threads || []; const full = new Map((S.pr.openThreads || []).map((t) => [t.id, t]));
  const others = (S.pr.openThreads || []).filter((t) => !mine.some((m) => m.id === t.id));
  const reply = (t) => {
    const k = `${prKey()}:reply:${t.id}`;
    const box = bindDraft(h('textarea', { rows: 3, placeholder: 'Reply (added to the review round; posted when you submit)' }), k, '', { label: `Reply in the thread on ${t.path}:${t.line ?? ''}`, tab: 'threads' });
    return h('div', { class: 'editRow' }, box, h('button', { class: 'small', onclick: async () => {
      if (!box.value.trim()) return;
      await run('Reply added', async () => {
        let rid = S.pr.review?.id;
        if (!rid || S.pr.review.status === 'submitted') rid = (await action('start-manual', { repo: S.pr.pr.repo, number: S.pr.pr.number })).review;
        await action('comment-add', { review: rid, kind: 'reply', threadId: t.id, body: box.value });
      });
      draft.drop(k);
      reloadPr();
    } }, 'Add reply'));
  };
  const quick = (t) => {
    if (!full.has(t.id)) return null;
    const one = (kind, label) => h('button', { class: 'small ghost', onclick: async () => {
      const { id } = await run(null, () => action('thread-action-add', { repo: pr.repo, number: pr.number, threadId: t.id, kind, verdict: 'ADDRESSED' }));
      await applyThreadActions([id], [{ path: t.path, line: t.line, action: kind }]);
    } }, label);
    return h('div', { class: 'actions', style: 'margin-top:6px' }, h('button', { class: 'small', onclick: () => { S.issueFor = t.id; renderPr(); } }, 'Follow-up issue and resolve'), one('resolve', 'Resolve'));
  };
  const active = S.pr.jobs.find((j) => j.type === 'threads' && ['queued', 'running', 'waiting'].includes(j.status));
  const block = S.pr.mergeBlock;
  return h('div', {},
    block ? h('div', { class: 'panel' }, h('div', { class: 'actions' }, h('strong', {}, `Approved, but ${block.open} open thread(s) block the merge${block.outdated ? ` (${block.outdated} outdated)` : ''}.`), h('span', { class: 'grow' }),
      active ? chip(`threads ${active.status}`, active.status) : h('button', { class: 'small primary', onclick: () => run('Queued', () => action('settle-threads', { repo: pr.repo, number: pr.number })).then(reloadPr) },
        S.pr.threadActions?.some((r) => ['proposed', 'failed'].includes(r.status)) ? 'Re-check threads with Claude' : 'Settle threads with Claude')),
    h('p', { class: 'small muted' }, 'Claude checks each open thread against the code and proposes: resolve (addressed or obsolete), nudge the author, a follow-up issue, or leave it to you.')) : null,
    renderThreadPlan(),
    renderChange(),
    h('h3', {}, `Your threads (${mine.length})`),
    mine.length ? mine.map((t) => h('div', { class: 'card' }, h('div', { class: 'cardHead' }, chip(t.state, t.state === 'awaiting-my-reply' ? 'attn' : t.isResolved ? 'ok' : ''), h('span', { class: 'loc' }, `${t.path}:${t.line ?? ''}`),
      t.isOutdated ? chip('outdated') : null, h('span', { class: 'grow' }), t.url ? ext(t.url, 'GitHub ↗') : null),
    h('div', { class: 'cardBody' }, t.myLastComment ? h('div', { class: 'small muted' }, 'You:', md(t.myLastComment.body)) : null,
      t.lastComment && t.lastComment.author !== S.state?.login ? h('div', { class: 'small' }, `${t.lastComment.author}:`, md(t.lastComment.body)) : null,
      !t.isResolved ? reply(t) : null, !t.isResolved ? quick(t) : null, !t.isResolved && full.has(t.id) ? changeBox(t) : null, issueOpen(t.id) && full.has(t.id) ? issueForm(full.get(t.id)) : null))) : h('p', { class: 'muted' }, 'None.'),
    h('h3', {}, `Other open threads (${others.length})`),
    others.map((t) => h('div', { class: 'card' }, h('div', { class: 'cardHead' }, h('span', { class: 'loc' }, `${t.path}:${t.line ?? ''}`), t.reviewer ? chip(t.reviewer, 'info') : null,
      t.isOutdated ? chip('outdated') : null, h('span', { class: 'grow' }), t.url ? ext(t.url, 'GitHub ↗') : null),
    h('div', { class: 'cardBody' }, t.comments[0] ? h('div', { class: 'small' }, `${t.comments[0].author}:`, md(firstLine(t.comments[0].body).slice(0, 400))) : null,
      t.comments.length > 1 ? h('div', { class: 'small muted' }, `${t.comments.at(-1).author} (latest):`, md(firstLine(t.comments.at(-1).body).slice(0, 300))) : null,
      quick(t), changeBox(t), issueOpen(t.id) ? issueForm(t) : null))));
}

// --- jobs, activity, settings ---
async function openLog(id) {
  const d = $('#logDialog'); $('#logTitle').textContent = `Job ${id}`; const pre = $('#logBody'); pre.textContent = 'Loading…'; d.showModal();
  let offset = 0; pre.textContent = '';
  const pull = async () => {
    if (!d.open) return;
    const r = await api(`job-log?id=${id}&offset=${offset}`).catch(() => null);
    if (r) { offset = r.offset; for (const l of r.lines) pre.append(h('div', { class: l.kind }, l.text)); pre.scrollTop = pre.scrollHeight; }
    setTimeout(pull, 3000);
  };
  pull();
}
$('#logClose').addEventListener('click', () => $('#logDialog').close());

async function showJobs() {
  const list = await api('jobs').catch((e) => { toast(e.message, true); return []; });
  $('#main').replaceChildren(h('h1', {}, 'Jobs'), h('p', { class: 'muted small' }, 'Claude Code workers run headless (claude -p) on your Claude Code login, or are claimed by an interactive session (prd job claim). They draft; they never post.'),
    h('table', {}, h('thead', {}, h('tr', {}, ['Job', 'PR', 'Type', 'Status', 'Result', 'Created', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, list.map((j) => h('tr', {}, h('td', {}, String(j.id)), h('td', {}, h('a', { href: `#/pr/${j.repo}/${j.number}` }, `${j.repo}#${j.number}`)),
        h('td', {}, j.type, j.args?.auto ? chip('auto') : null), h('td', {}, chip(j.status, j.status), j.claimed_by && j.claimed_by !== 'server' ? h('div', { class: 'small muted' }, j.claimed_by) : null),
        h('td', { class: 'small' }, String(j.result?.summary || j.result?.error || j.result?.question || '').slice(0, 300)), h('td', { class: 'small' }, ago(j.created_at)),
        h('td', {}, h('div', { class: 'rowActions' }, h('button', { class: 'small ghost', onclick: () => openLog(j.id) }, 'Log'),
          ['queued', 'running', 'waiting'].includes(j.status) ? h('button', { class: 'small ghost', onclick: () => run('Cancelled', () => action('cancel-job', { job: j.id })).then(showJobs) }, 'Cancel') : null)))))));
}

async function showActivity() {
  const ev = await api(`events${S.repo ? `?repo=${encodeURIComponent(S.repo)}` : ''}`).catch(() => []);
  $('#main').replaceChildren(h('h1', {}, 'Activity'), ev.length ? h('div', { class: 'feed' }, ev.map((e) => h('div', { class: `ev ${e.level}` },
    h('span', { class: 'small muted' }, e.at.slice(0, 19).replace('T', ' ')),
    h('span', { class: 'small evRef' }, e.number ? h('a', { href: `#/pr/${e.repo}/${e.number}` }, `${e.repo}#${e.number}`) : e.repo || ''),
    h('span', { class: 'evMsg' }, e.message)))) : h('div', { class: 'empty' }, 'No activity yet.'));
}

const RULES_EXAMPLE = {
  priorityAuthors: ['merlimat'],
  ignoreTitle: ['^\\[improve\\]\\[ci\\]'],
  weights: { committer: 150, labels: { 'release/blocker': 300 }, paths: [{ pattern: '^pulsar-broker/src/main/', weight: 30, why: 'broker code' }] },
  auto: { review: { minScore: 300, maxQueued: 2, maxPerDay: 6, committersOnly: true }, reReview: { onHeadMoved: true, onAuthorReply: true } },
  maxClaudeWorkers: 2,
};

function showSettings() {
  const repos = (S.state?.repos || []).filter((r) => !S.repo || r.slug === S.repo);
  const b = S.state?.budget;
  const laneLine = (r) => S.state.lanes.filter((l) => r.lanes[l.id]).map((l) => `${l.title} ${r.lanes[l.id]}`).join(' · ') || 'no PRs yet';
  $('#main').replaceChildren(
    h('div', { class: 'pageHead' }, h('h1', {}, 'Rules & repositories'),
      h('span', { class: 'small muted' }, b?.available ? `Claude ${b.claude?.tier} (${b.claude?.why}) · Codex ${b.codex?.budget} (${b.codex?.why}) · read ${ago(b.at)}` : 'No budget reading.'),
      h('button', { class: 'small ghost', onclick: () => run('Budget refreshed', () => action('budget')).then(refreshState).then(showSettings) }, 'Refresh budget')),
    ...(repos.length ? [] : [h('div', { class: 'empty' }, 'No repositories yet. Run /pr-review-desk in a clone, or prd repo add owner/repo.')]),
    ...repos.map((r) => {
      const cfgText = JSON.stringify(r.config, null, 2);
      const dk = (f) => `settings:${r.slug}:${f}`;
      const ta = bindDraft(h('textarea', { class: 'rulesEdit', rows: Math.max(8, cfgText.split('\n').length + 2), spellcheck: 'false' }), dk('rules'), cfgText);
      const checkout = bindDraft(h('input', { placeholder: 'local clone (empty: diff-only reviews)' }), dk('checkout'), r.checkout || '');
      const remote = bindDraft(h('input', { placeholder: 'remote' }), dk('remote'), r.remote || '');
      const save = () => run('Saved; scores update on the next sync', async () => {
        let cfg; try { cfg = JSON.parse(ta.value || '{}'); } catch (e) { throw new Error(`rules are not valid JSON: ${e.message}`); }
        await action('repo', { slug: r.slug, checkout: checkout.value, remote: remote.value, config: cfg });
        draft.drop(dk('rules'), dk('checkout'), dk('remote'));
      }).then(refreshState).then(showSettings);
      const unsaved = [dk('rules'), dk('checkout'), dk('remote')].some((k) => draft.get(k));
      return h('section', { class: 'panel repoPanel' },
        h('div', { class: 'repoHead' }, h('h2', {}, r.slug),
          r.syncing ? chip('syncing', 'running') : r.sync_error ? chip('sync failed', 'bad', r.sync_error) : h('span', { class: 'small muted' }, `synced ${ago(r.synced_at)}`),
          h('span', { class: 'grow' }),
          h('label', { class: 'toggle small' }, h('input', { type: 'checkbox', checked: r.enabled, onchange: (e) => action('repo', { slug: r.slug, enabled: e.target.checked }).then(refreshState) }), 'Sync'),
          h('label', { class: 'toggle small', title: 'Queue AI reviews by the rules below. Nothing posts without you.' },
            h('input', { type: 'checkbox', checked: r.autopilot, onchange: (e) => action('repo', { slug: r.slug, autopilot: e.target.checked }).then(refreshState) }), 'Autopilot')),
        h('p', { class: 'small muted' }, laneLine(r)),
        unsaved ? h('p', { class: 'warnings' }, 'You have unsaved changes here (kept in this browser). Save them, or ',
          h('button', { class: 'small ghost', onclick: () => { if (confirm('Discard your unsaved changes to this repository\'s settings?')) { draft.drop(dk('rules'), dk('checkout'), dk('remote')); showSettings(); } } }, 'discard them'), '.') : null,
        r.sync_error ? h('p', { class: 'warnings' }, `Last sync failed: ${r.sync_error}`) : null,
        h('div', { class: 'formGrid' },
          h('label', {}, h('span', {}, 'Checkout'), checkout),
          h('label', {}, h('span', {}, 'Remote'), remote),
          h('button', { class: 'small', onclick: save }, 'Save')),
        h('details', { class: 'rules', open: draft.get(dk('rules')) ? true : null },
          h('summary', {}, 'Rules and priorities', Object.keys(r.config).length ? chip(`${Object.keys(r.config).length} override(s)`, 'info') : h('span', { class: 'small muted' }, ' (defaults)')),
          h('div', { class: 'rulesGrid' },
            h('div', {}, h('div', { class: 'small muted' }, 'Your overrides (JSON, merged over the defaults)'), ta,
              h('div', { class: 'editRow' }, h('button', { class: 'primary small', onclick: save }, 'Save rules'),
                h('button', { class: 'small ghost', onclick: () => { ta.value = JSON.stringify(RULES_EXAMPLE, null, 2); ta.rows = ta.value.split('\n').length + 2; ta.dispatchEvent(new Event('input')); } }, 'Insert example'),
                h('button', { class: 'small ghost', onclick: () => { S.repo = r.slug; previewRules(); } }, 'Preview auto-review'))),
            h('div', {}, h('div', { class: 'small muted' }, 'Effective configuration (read-only)'), h('pre', { class: 'log effective' }, JSON.stringify(r.effective, null, 2))))));
    }));
}

// --- boot ---
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[href^="http"]');
  if (a && !a.target) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
});
await refreshState();
route();
setInterval(async () => {
  await refreshState();
  const onBoard = !location.hash.replace(/^#\/?/, '') || location.hash.startsWith('#/lane');
  if (onBoard && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) refreshBoard();
}, 15000);

// Phones show each table row as a card (app.css): label every cell with its column heading
// (not the PR number and title, which speak for themselves).
const NO_LABEL = new Set(['#', 'PR', 'Title']);
function labelCells(root = document) {
  for (const t of root.querySelectorAll('table')) {
    const heads = [...(t.tHead?.rows[0]?.cells || [])].map((c) => c.textContent.replace(/[▲▼↑↓]/g, '').trim());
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
