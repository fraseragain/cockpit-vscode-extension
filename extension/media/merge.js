// Merge order view: a table of open PRs in the order they should be merged (computed by the daemon).
const vscode = acquireVsCodeApi();
const app = document.getElementById('app');
const STATUS = {
  ready: ['Ready for review', 'ok'], approved: ['Approved', 'ok'], behind: ['Needs branch update', 'warn'], changes_requested: ['Changes requested', 'warn'],
  checks_running: ['Checks running', 'info'], checks_failing: ['Checks failing', 'bad'], conflicts: ['Conflicts', 'bad']
};
let state = null;
let scope = (vscode.getState() || {}).scope || 'mine';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const age = (iso) => {
  const d = Math.floor((Date.now() - new Date(iso)) / 86400000);
  return !iso ? '' : d < 1 ? 'today' : d < 60 ? `${d}d` : `${Math.floor(d / 30)}mo`;
};

function render() {
  if (!state) return;
  if (!state.connected) { app.innerHTML = '<div class="notice">The Cockpit daemon isn\'t running.</div>'; return; }
  const repos = state.repos || [];
  if (!repos.length) {
    app.innerHTML = '<div class="notice">No board follows GitHub yet. Click <b>Use GitHub issues</b> on a board to see its pull requests here.</div>';
    return;
  }
  const mine = repos.find((r) => r.mine);
  // One list, never split by repo: a portal or docs PR often has to wait for a studio PR to go live first.
  const boardRepos = state.boardRepos || [];
  const onBoard = scope === 'mine' && mine;
  const order = onBoard ? state.boardOrder || [] : state.allOrder || [];
  const shownRepos = onBoard ? repos.filter((r) => boardRepos.includes(r.github)) : repos;
  const multi = shownRepos.length > 1;
  const name = (key) => { const [repo, n] = key.split('#'); return `${multi ? esc(repo) : ''}#${esc(n)}`; };
  const rows = order.map((pr, i) => {
    const [label, cls] = STATUS[pr.status] || [pr.status, 'mute'];
    const next = i === 0 && pr.status === 'approved';
    const waits = (pr.after || []).filter((k) => order.some((o) => o.key === k));
    return `<tr class="${next ? 'next' : ''}">
        <td class="n">${i + 1}</td>
        <td class="title"><button class="link" data-url="${esc(pr.url)}">#${pr.number}</button> ${esc(pr.title)}${next ? ' <span class="chip ok">Merge next</span>' : ''}</td>
        <td><span class="chip repo">${esc(pr.repo)}</span></td>
        <td><span class="chip ${cls}">${label}${pr.status === 'behind' && pr.behind_by ? ` (${pr.behind_by} behind)` : ''}</span></td>
        <td class="muted">${waits.length ? `after ${waits.map(name).join(', ')}` : ''}</td>
        <td class="muted">${esc(pr.author)}</td>
        <td class="muted" title="Last commit">${age(pr.last_commit_at || pr.updated_at || pr.created_at)}</td>
        <td><button class="pr-link" data-url="${esc(pr.url)}">${pr.status === 'ready' ? 'Review' : 'Open'} ↗</button></td>
      </tr>`;
  }).join('');
  const failed = shownRepos.filter((r) => r.sync && r.sync.error).map((r) => r.github);
  const drafts = shownRepos.reduce((n, r) => n + ((r.sync && r.sync.drafts) || 0), 0);
  const synced = shownRepos.every((r) => r.sync && r.sync.synced_at);
  const sections = `${failed.length ? `<div class="notice" style="color:var(--vscode-errorForeground)">Sync failed for ${esc(failed.join(', '))}.</div>` : ''}
      ${order.length ? `<table class="merge"><thead><tr><th>#</th><th>Pull request</th><th>Repo</th><th>Status</th><th>Depends on</th><th>Author</th><th>Last commit</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
        : `<div class="notice muted">${synced ? 'No open pull requests to merge.' : 'Checking GitHub…'}</div>`}
      ${drafts ? `<div class="notice muted" style="padding-top:4px">${drafts} draft${drafts > 1 ? 's' : ''} not listed.</div>` : ''}`;
  app.innerHTML = `<div class="toolbar"><span class="label">Merge order</span>
      <span class="muted">Newest last commit first, each PR right after the PRs it builds on or depends on ("Needs owner/repo#N" in its description)</span>
      <span class="grow"></span>
      ${mine ? `<div class="tabs"><button data-scope="mine" class="${scope === 'mine' ? 'on' : ''}">${boardRepos.length > 1 ? 'This board' : 'This repo'}</button><button data-scope="all" class="${scope === 'all' ? 'on' : ''}">All repos</button></div>` : ''}
      <button id="sync">Sync</button></div>
    <div style="padding: 6px 12px 12px">${sections}</div>`;
  app.querySelectorAll('[data-url]').forEach((b) => (b.onclick = () => vscode.postMessage({ type: 'openPr', url: b.dataset.url })));
  app.querySelectorAll('[data-scope]').forEach((b) => (b.onclick = () => { scope = b.dataset.scope; vscode.setState({ scope }); render(); }));
  document.getElementById('sync').onclick = () => vscode.postMessage({ type: 'syncAll' });
}

window.addEventListener('message', (e) => { if (e.data.type === 'state') { state = e.data.state; render(); } });
vscode.postMessage({ type: 'ready' });
