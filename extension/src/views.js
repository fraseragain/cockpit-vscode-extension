// The webviews (board, context, agents, merge order), what each is sent, and the status bar item.
const vscode = require('vscode');
const S = require('./state');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { folders, myProject, boardProjects } = S;
const { api } = require('./daemon');
const { titleHasState, updateTitle } = require('./title');
const addRepo = (...a) => require('./projects').addRepo(...a);
const focusProject = (...a) => require('./projects').focusProject(...a);
const openCard = (...a) => require('./projects').openCard(...a);
const startCard = (...a) => require('./projects').startCard(...a);

// ---------- S.views
function readArchitecture(p) {
  const file = p && path.join(p.path, 'docs', 'ARCHITECTURE.md');
  if (!file || !fs.existsSync(file)) return { exists: false, blocks: [] };
  const text = fs.readFileSync(file, 'utf8');
  const blocks = [...text.matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m) => m[1]);
  return { exists: true, blocks, updated: fs.statSync(file).mtime.toISOString() };
}

function readScreens(p, webview) {
  const dir = p && path.join(p.path, 'screens', 'design');
  if (!dir || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /\.(png|jpe?g|gif|webp|svg)$/i.test(f)).sort()
    .map((f) => ({ name: f, src: webview.asWebviewUri(vscode.Uri.file(path.join(dir, f))).toString() }));
}

function viewState(kind, webview) {
  const p = myProject();
  const base = { connected: S.connected, hasProject: !!p, folder: folders()[0] || null, project: p, projects: S.snapshot.map((x) => ({ id: x.id, name: x.name, state: x.state, updated_at: x.updated_at, counts: x.counts, mine: p && x.id === p.id })) };
  if (kind === 'board') {
    // Cards from projects shown on this board sit with this window's own, each tagged with its project.
    const all = boardProjects(p);
    const tag = (x) => (c) => ({ ...c, project: { id: x.id, name: x.name, github: x.github } });
    const project = p && { ...p, cards: all.flatMap((x) => x.cards.map(tag(x))) };
    // One merge order across every repo on the board, so a portal PR that needs a studio PR sits after it.
    const boardOrder = ((p && p.board_merge_order) || []).map((pr) => pr.key);
    return { ...base, project, titleHasState: titleHasState(), blended: all.slice(1).map((x) => ({ id: x.id, name: x.name, github: x.github })), boardOrder };
  }
  if (kind === 'merge') {
    // One list each: this board's repos (this window's and any shown on its board), and every repo.
    const repos = S.snapshot.filter((x) => x.github).map((x) => ({ id: x.id, name: x.name, github: x.github, mine: !!(p && x.id === p.id), sync: x.github_sync }));
    const board = boardProjects(p).filter((x) => x.github);
    return { ...base, repos, boardRepos: board.map((x) => x.github), boardOrder: (p && p.board_merge_order) || [], allOrder: S.mergeOrderAll };
  }
  if (kind === 'context') return { ...base, tab: S.contextTab, architecture: readArchitecture(p), screens: readScreens(p, webview) };
  return base;
}

class View {
  constructor(context, kind, script) { this.context = context; this.kind = kind; this.script = script; this.view = null; }
  resolveWebviewView(view) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const roots = [media, ...folders().map((f) => vscode.Uri.file(f))];
    view.webview.options = { enableScripts: true, localResourceRoots: roots };
    const w = view.webview;
    const nonce = require('crypto').randomBytes(16).toString('base64');
    const csp = `default-src 'none'; img-src ${w.cspSource} data:; style-src ${w.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${w.cspSource};`;
    w.html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<link rel="stylesheet" href="${w.asWebviewUri(vscode.Uri.joinPath(media, 'style.css'))}"></head>
<body data-kind="${this.kind}"><div id="app"></div>
${this.kind === 'context' ? `<script nonce="${nonce}" src="${w.asWebviewUri(vscode.Uri.joinPath(media, 'vendor', 'mermaid.min.js'))}"></script>` : ''}
<script nonce="${nonce}" src="${w.asWebviewUri(vscode.Uri.joinPath(media, this.script))}"></script></body></html>`;
    w.onDidReceiveMessage((m) => this.onMessage(m).catch((e) => vscode.window.showErrorMessage(`Cockpit: ${e.message}`)));
    view.onDidChangeVisibility(() => view.visible && this.post());
    this.post();
  }
  post() { if (this.view) this.view.webview.postMessage({ type: 'state', state: viewState(this.kind, this.view.webview) }); }
  async onMessage(m) {
    const p = myProject();
    // A card on this board may belong to a project shown on it; actions use the card's own project.
    const cp = m.id ? boardProjects(p).find((x) => x.cards.some((c) => c.id === m.id)) : null;
    const card = cp ? cp.cards.find((c) => c.id === m.id) : null;
    // Its worktree and Claude session live in that repo, so starting or opening it happens in that repo's window.
    const foreign = !!(cp && p && cp.id !== p.id);
    switch (m.type) {
      case 'ready': return this.post();
      case 'addRepo': return addRepo();
      case 'command': if (['cockpit.setupLayout', 'cockpit.applyLayout', 'cockpit.cleanupWorktrees', 'cockpit.useGithubIssues', 'cockpit.stopGithubIssues', 'cockpit.syncGithub', 'cockpit.showStateInTabs', 'cockpit.chooseBoardProjects'].includes(m.command)) return vscode.commands.executeCommand(m.command); return;
      case 'syncAll':
        await Promise.all(S.snapshot.filter((x) => x.github).map((x) => api('POST', `/api/projects/${x.id}/github/sync`, {}, 60000).catch((e) => vscode.window.showErrorMessage(`Cockpit: ${x.github}: ${e.message}`))));
        return vscode.window.setStatusBarMessage('Cockpit: synced with GitHub', 3000);
      case 'openPr': return /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(m.url || '') && vscode.env.openExternal(vscode.Uri.parse(m.url));
      case 'openIssue': {
        const url = card && (m.pr ? card.gh_pr_url : card.gh_url);
        return url && /^https:\/\/github\.com\//.test(url) && vscode.env.openExternal(vscode.Uri.parse(url));
      }
      case 'edit': return card && api('PATCH', `/api/cards/${card.id}`, { title: m.title, body: m.body || '' });
      case 'add': return api('POST', '/api/cards', { project_id: p.id, title: m.title, body: m.body || '' });
      case 'move':
        if (!card) return;
        if (m.col === 'in_progress' && card.col !== 'in_progress' && !card.session_id) {
          if (foreign) {
            focusProject(cp);
            return vscode.window.showInformationMessage(`Card ${card.id} is in ${cp.name}: drag it to In progress in that window, so Claude works in its repo.`);
          }
          return startCard(card);
        }
        return api('PATCH', `/api/cards/${card.id}`, { col: m.col });
      case 'open':
        if (card && foreign) { focusProject(cp); return vscode.window.setStatusBarMessage(`Cockpit: card ${card.id} is in ${cp.name}'s window`, 5000); }
        return card && openCard(card);
      case 'delete': {
        if (!card) return;
        const closes = cp.github && card.gh_issue && card.col !== 'done' ? ` This closes GitHub issue #${card.gh_issue} as not planned.` : '';
        const ok = await vscode.window.showWarningMessage(`Delete card ${card.id} "${card.title}"?${closes}`, { modal: true }, 'Delete');
        return ok === 'Delete' && api('DELETE', `/api/cards/${card.id}`);
      }
      case 'switch': return focusProject(S.snapshot.find((x) => x.id === m.project));
      case 'tab': S.contextTab = m.tab; return this.post();
      case 'openFile': return vscode.window.showTextDocument(vscode.Uri.file(path.join(p.path, m.file)));
    }
  }
}

function render() {
  for (const v of S.views) v.post();
  updateTitle();
  if (!S.statusItem) return;
  if (!S.connected) { S.statusItem.text = '$(debug-disconnect) Cockpit: daemon not running'; S.statusItem.show(); return; }
  const needs = S.snapshot.filter((p) => p.state === 'needs_input');
  const working = S.snapshot.reduce((n, p) => n + p.counts.working, 0);
  const review = S.snapshot.reduce((n, p) => n + p.counts.review, 0);
  S.statusItem.text = `$(layout) Cockpit: ${working} working · ${needs.length} need you · ${review} in review`;
  const mine = myProject();
  const next = needs.find((p) => !mine || p.id !== mine.id);
  S.statusItem.tooltip = `Click to show the board (⌃⌥B). ${next ? `Next needing you: ${next.name} (⌃⌥N)` : 'No other project needs you.'}`;
  S.statusItem.show();
}

module.exports = { View, viewState, render };
