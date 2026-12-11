// Side views: "context" shows Architecture or Screens; "agents" shows the status summary and all projects.
const vscode = acquireVsCodeApi();
const kind = document.body.dataset.kind;
const app = document.getElementById('app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ago = (iso) => {
  if (!iso) return '';
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};
const LABEL = { needs_input: 'Needs you', working: 'Working', review: 'In review', idle: 'Idle' };
let mermaidReady = false;

function renderContext(s) {
  const tabs = `<div class="tabs"><button data-tab="architecture" class="${s.tab === 'architecture' ? 'on' : ''}">Architecture</button><button data-tab="screens" class="${s.tab === 'screens' ? 'on' : ''}">Screens</button></div>`;
  let body = '';
  if (s.tab === 'architecture') {
    const a = s.architecture;
    if (!a.exists) body = `<div class="muted">No <code>docs/ARCHITECTURE.md</code> yet. Agents are asked to keep one, as Mermaid diagrams.</div>`;
    else if (!a.blocks.length) body = `<div class="muted"><code>docs/ARCHITECTURE.md</code> has no Mermaid diagrams. <button class="link" data-file="docs/ARCHITECTURE.md">Open it</button></div>`;
    else body = `<div class="muted">docs/ARCHITECTURE.md · updated ${ago(a.updated)} · <button class="link" data-file="docs/ARCHITECTURE.md">Open</button></div>` +
      a.blocks.map((b) => `<pre class="mermaid">${esc(b)}</pre>`).join('');
  } else {
    body = s.screens.length
      ? `<div class="muted">screens/design/</div><div class="shots">${s.screens.map((x) => `<figure style="margin:0"><img src="${x.src}" alt="${esc(x.name)}"><figcaption class="muted">${esc(x.name)}</figcaption></figure>`).join('')}</div>`
      : `<div class="muted">No design screens in <code>screens/design/</code>. Before and after captures on Review come in Phase 2.</div>`;
  }
  app.innerHTML = `<div class="side">${tabs}${body}</div>`;
  app.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => vscode.postMessage({ type: 'tab', tab: b.dataset.tab })));
  app.querySelectorAll('[data-file]').forEach((b) => (b.onclick = () => vscode.postMessage({ type: 'openFile', file: b.dataset.file })));
  if (s.tab === 'architecture' && window.mermaid) {
    if (!mermaidReady) { window.mermaid.initialize({ startOnLoad: false, theme: document.body.classList.contains('vscode-light') ? 'default' : 'dark', securityLevel: 'strict' }); mermaidReady = true; }
    window.mermaid.run({ querySelector: '.mermaid' }).catch(() => {});
  }
}

function renderAgents(s) {
  const p = s.project;
  let mine = '';
  if (p) {
    // One entry per agent (a card's session or a plain chat), each with its own last report.
    const agents = p.agents || [];
    const one = (a) => {
      const st = a.status || {};
      const name = a.card_id ? `<span class="muted">#${a.card_id}</span> ${esc(a.title)}` : `<span class="muted">Chat:</span> ${esc(a.title || 'untitled')}`;
      const now = (st.doing || [])[0] || a.activity;
      return `<div class="agent"><span class="dot s-${a.state}"></span><div style="min-width:0">
        <div>${name}</div>
        ${st.goal ? `<div style="font-size:12px">${esc(st.goal)}</div>` : ''}
        ${now ? `<div class="muted" style="font-size:12px">${esc(now)}</div>` : ''}
        ${st.blocked ? `<div class="blocked"><strong>Needs you:</strong> ${esc(st.blocked)}</div>` : ''}
        ${(st.next || [])[0] ? `<div class="muted" style="font-size:12px">Next: ${esc(st.next[0])}</div>` : ''}
        <div class="muted" style="font-size:11px">${a.status_at ? `reported ${ago(a.status_at)}` : 'no report yet'} · active ${ago(a.updated_at)}</div>
      </div></div>`;
    };
    mine = `<div class="label">Agents in ${esc(p.name)}</div>${agents.map(one).join('') || '<div class="muted">No agents running in this project.</div>'}`;
  }
  const all = s.projects.map((x, i) => `<button class="proj ${x.mine ? 'mine' : ''}" data-switch="${esc(x.id)}"><span class="dot s-${x.state}"></span><span style="flex-grow:1">${esc(x.name)}</span><span class="muted">${LABEL[x.state]} · ${ago(x.updated_at)}</span><span class="muted">⌃⌥${i + 1}</span></button>`).join('');
  app.innerHTML = `<div class="side">${mine}<div class="label" style="margin-top:6px">All projects</div>${all || '<div class="muted">No projects yet.</div>'}</div>`;
  app.querySelectorAll('[data-switch]').forEach((b) => (b.onclick = () => vscode.postMessage({ type: 'switch', project: b.dataset.switch })));
}

window.addEventListener('message', (e) => {
  if (e.data.type !== 'state') return;
  const s = e.data.state;
  if (!s.connected) { app.innerHTML = '<div class="notice muted">Cockpit daemon not running.</div>'; return; }
  if (kind === 'context') return renderContext(s);
  renderAgents(s);
});
vscode.postMessage({ type: 'ready' });
