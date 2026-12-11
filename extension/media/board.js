// Board webview: four columns, drag and drop between them, add and delete cards.
const vscode = acquireVsCodeApi();
const COLS = [['backlog', 'Backlog'], ['in_progress', 'In progress'], ['review', 'Review'], ['done', 'Done']];
const app = document.getElementById('app');
let state = null;
let adding = false;
let editing = null;    // id of the card being edited
let showOldDone = false;
// Done keeps a week of cards; older ones are hidden until you ask for them.
const DONE_DAYS = 7;

// PR status chips.
const PR_STATUS = {
  ready: ['Ready for review', 'ok'], approved: ['Approved', 'ok'], behind: ['Needs branch update', 'warn'], changes_requested: ['Changes requested', 'warn'],
  checks_running: ['Checks running', 'info'], checks_failing: ['Checks failing', 'bad'], conflicts: ['Conflicts', 'bad'],
  draft: ['Draft', 'mute'], closed: ['Closed', 'mute']
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function render() {
  if (!state) return;
  if (!state.connected) {
    app.innerHTML = `<div class="notice">The Cockpit daemon isn't running. Start it with <code>node daemon/bin/cockpitd.js</code> from the Cockpit repo, or run <code>cockpit install</code> so it starts at login.</div>`;
    return;
  }
  if (!state.hasProject) {
    app.innerHTML = `<div class="notice">This window's folder${state.folder ? ` (<code>${esc(state.folder)}</code>)` : ''} isn't in Cockpit yet.
      <div style="display:flex;gap:8px;margin-top:8px"><button class="primary" id="add-repo">Add this repo</button><button id="setup">Set up layout</button></div></div>`;
    document.getElementById('add-repo').onclick = () => vscode.postMessage({ type: 'addRepo' });
    document.getElementById('setup').onclick = () => vscode.postMessage({ type: 'command', command: 'cockpit.setupLayout' });
    return;
  }
  const p = state.project;
  // Cards from projects shown on this board carry their project. Merge order is per repo, so step numbers are too.
  const blended = state.blended || [];
  const ownOf = (c) => c.project || { id: p.id, name: p.name, github: p.github };
  // One merge order across the board's repos (keys "owner/repo#N"), so dependencies between repos hold.
  const boardOrder = state.boardOrder || [];
  const step = (c) => { const own = ownOf(c); const i = own.github && c.gh_pr ? boardOrder.indexOf(`${own.github.toLowerCase()}#${c.gh_pr}`) : -1; return i < 0 ? null : i; };
  // Review follows the merge order: the PR to merge first at the top; drafts, then cards without a PR, after.
  const rank = (c) => (!c.gh_pr ? 2e9 : step(c) !== null ? step(c) : 1e9);
  const cutoff = new Date(Date.now() - DONE_DAYS * 86400000).toISOString();
  const allDone = p.cards.filter((c) => c.col === 'done');
  const oldDone = allDone.filter((c) => c.updated_at < cutoff).length;
  const cards = (col) => {
    const list = p.cards.filter((c) => c.col === col && (col !== 'done' || showOldDone || c.updated_at >= cutoff));
    return col === 'review' ? list.map((c, i) => [c, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([c]) => c) : list;
  };
  const sync = p.github_sync || {};
  const synced = sync.synced_at ? new Date(sync.synced_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
  const gh = p.github
    ? `<span class="gh ${sync.error || sync.push_error ? 'err' : ''}" title="${esc([sync.error, sync.push_error].filter(Boolean).join('\n') || 'Cards follow open issues: labels set the column, closed is Done')}">GitHub: ${esc(p.github)}${sync.error ? ' · sync failed' : synced ? ` · synced ${synced}` : ' · syncing'}${sync.pending ? ` · ${sync.pending} change${sync.pending > 1 ? 's' : ''} not on GitHub yet` : sync.push_error ? ' · a change was not sent' : ''}</span><button id="gh-sync" title="Check GitHub now, and retry changes not sent yet">Sync</button>`
    : `<button id="gh-use">Use GitHub issues</button>`;
  app.innerHTML = `
    <div class="toolbar"><span class="label">${esc([p.name, ...blended.map((x) => x.name)].join(' + '))}</span>${gh}<span class="grow"></span>
      <span class="muted">Drag a card to In progress to start Claude in its own worktree</span>
      ${state.titleHasState ? '' : '<button id="tabs" title="Make this window\'s tab say when an agent needs you">Show state in tabs</button>'}
      <button id="projects" title="Show other projects' cards on this board">Projects</button>
      <button id="setup">Layout</button><button id="cleanup">Clean up worktrees</button>
      <button class="primary" id="new-card">New card</button></div>
    ${adding ? `<div class="new"><input id="title" placeholder="Card title"><textarea id="body" rows="3" placeholder="What should the agent do? (optional)"></textarea>
      <div style="display:flex;gap:6px"><button class="primary" id="save">Add to backlog</button><button id="cancel">Cancel</button></div></div>` : ''}
    <div class="board">${COLS.map(([col, name]) => `
      <div class="col ${col === 'done' ? 'done' : ''}" data-col="${col}">
        <div class="col-head"><span>${name}</span><span class="muted">${cards(col).length}${col === 'done' && oldDone && !showOldDone ? ` of ${allDone.length}` : ''}</span></div>
        ${cards(col).map((c) => editing === c.id ? `
          <div class="card editing" data-id="${c.id}">
            <input id="edit-title" value="${esc(c.title)}">
            <textarea id="edit-body" rows="4">${esc(c.body)}</textarea>
            ${c.gh_issue && ownOf(c).github ? `<div class="row">Saving also updates issue #${c.gh_issue} on GitHub</div>` : ''}
            <div style="display:flex;gap:6px"><button class="primary" id="edit-save">Save</button><button id="edit-cancel">Cancel</button></div>
          </div>` : `
          <div class="card ${c.agent_state === 'needs_input' ? 'needs' : ''}" draggable="true" data-id="${c.id}">
            <div><span class="id">#${c.id}</span> ${esc(c.title)}</div>
            ${(() => { const own = ownOf(c); const n = step(c);
              const chips = [own.github && c.gh_pr && n !== null ? `<span class="chip step" title="Position in the merge order">${n + 1}</span>` : '',
                (own.github && c.gh_pr) || blended.length ? `<span class="chip repo" title="${esc(own.github || own.name)}">${esc(own.github || own.name)}</span>` : '',
                own.github && c.gh_pr && PR_STATUS[c.gh_pr_status] ? `<span class="chip ${PR_STATUS[c.gh_pr_status][1]}"${c.gh_pr_behind ? ` title="${c.gh_pr_behind} commit${c.gh_pr_behind > 1 ? 's' : ''} behind its base branch"` : ''}>${PR_STATUS[c.gh_pr_status][0]}${c.gh_pr_status === 'behind' && c.gh_pr_behind ? ` (${c.gh_pr_behind} behind)` : ''}</span>` : ''].join('');
              return (chips ? `<div class="chips">${chips}</div>` : '')
                + (own.github && c.gh_pr ? `<div class="row"><button class="pr-link" data-pr="${c.id}" title="${esc(c.gh_pr_url || '')}">${c.gh_pr_status === 'ready' ? 'Review' : 'Open'} PR #${c.gh_pr} on GitHub ↗</button></div>` : '')
                + (own.github && c.gh_issue ? `<div class="row"><button class="link id" data-issue="${c.id}">Issue #${c.gh_issue} ↗</button></div>` : ''); })()}
            ${c.agent_state !== 'none' ? `<div class="row"><span class="dot s-${c.agent_state}"></span>${esc(c.activity || c.agent_state)}</div>` : ''}
            ${c.worktree && c.col !== 'done' ? `<div class="row"><span class="id">.claude/worktrees/${esc(c.worktree)}</span></div>` : ''}
            <div class="actions">${c.session_id || c.agent_state === 'starting' ? `<button class="link" data-open="${c.id}">Open session</button>` : ''}
              ${c.gh_pr && !c.gh_issue ? '' : `<button class="link" data-edit="${c.id}">Edit</button>`}
              <button class="link" data-delete="${c.id}">Delete</button></div>
          </div>`).join('')}
        ${col === 'done' && oldDone ? `<button class="link old-done" id="old-done">${showOldDone ? `Hide cards done over ${DONE_DAYS} days ago` : `Show ${oldDone} older`}</button>` : ''}
      </div>`).join('')}
    </div>`;

  const cmd = (id, command) => { const el = document.getElementById(id); if (el) el.onclick = () => vscode.postMessage({ type: 'command', command }); };
  cmd('gh-use', 'cockpit.useGithubIssues');
  cmd('gh-sync', 'cockpit.syncGithub');
  cmd('tabs', 'cockpit.showStateInTabs');
  cmd('projects', 'cockpit.chooseBoardProjects');
  document.getElementById('setup').onclick = () => vscode.postMessage({ type: 'command', command: 'cockpit.applyLayout' });
  document.getElementById('cleanup').onclick = () => vscode.postMessage({ type: 'command', command: 'cockpit.cleanupWorktrees' });
  document.getElementById('new-card').onclick = () => { adding = !adding; render(); if (adding) document.getElementById('title').focus(); };
  if (adding) {
    const save = () => {
      const title = document.getElementById('title').value.trim();
      if (!title) return;
      vscode.postMessage({ type: 'add', title, body: document.getElementById('body').value.trim() });
      adding = false; render();
    };
    document.getElementById('save').onclick = save;
    document.getElementById('title').onkeydown = (e) => { if (e.key === 'Enter') save(); };
    document.getElementById('cancel').onclick = () => { adding = false; render(); };
  }
  app.querySelectorAll('[data-open]').forEach((b) => (b.onclick = () => vscode.postMessage({ type: 'open', id: Number(b.dataset.open) })));
  app.querySelectorAll('[data-issue]').forEach((b) => (b.onclick = () => vscode.postMessage({ type: 'openIssue', id: Number(b.dataset.issue) })));
  app.querySelectorAll('[data-pr]').forEach((b) => (b.onclick = () => vscode.postMessage({ type: 'openIssue', pr: true, id: Number(b.dataset.pr) })));
  const old = document.getElementById('old-done');
  if (old) old.onclick = () => { showOldDone = !showOldDone; render(); };
  app.querySelectorAll('[data-edit]').forEach((b) => (b.onclick = () => { editing = Number(b.dataset.edit); render(); document.getElementById('edit-title')?.focus(); }));
  if (editing !== null) {
    const title = document.getElementById('edit-title');
    if (!title) editing = null; // the card has gone
    else {
      const save = () => {
        if (!title.value.trim()) return;
        vscode.postMessage({ type: 'edit', id: editing, title: title.value.trim(), body: document.getElementById('edit-body').value.trim() });
        editing = null; render();
      };
      document.getElementById('edit-save').onclick = save;
      title.onkeydown = (e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') { editing = null; render(); } };
      document.getElementById('edit-cancel').onclick = () => { editing = null; render(); };
    }
  }
  app.querySelectorAll('[data-delete]').forEach((b) => (b.onclick = () => vscode.postMessage({ type: 'delete', id: Number(b.dataset.delete) })));
  app.querySelectorAll('.card:not(.editing)').forEach((el) => {
    el.ondragstart = (e) => e.dataTransfer.setData('text/plain', el.dataset.id);
    el.ondblclick = () => vscode.postMessage({ type: 'open', id: Number(el.dataset.id) });
  });
  app.querySelectorAll('.col').forEach((el) => {
    el.ondragover = (e) => { e.preventDefault(); el.classList.add('over'); };
    el.ondragleave = () => el.classList.remove('over');
    el.ondrop = (e) => { e.preventDefault(); el.classList.remove('over'); vscode.postMessage({ type: 'move', id: Number(e.dataTransfer.getData('text/plain')), col: el.dataset.col }); };
  });
}

window.addEventListener('message', (e) => { if (e.data.type === 'state') { state = e.data.state; if (!adding && editing === null) render(); } });
vscode.postMessage({ type: 'ready' });
