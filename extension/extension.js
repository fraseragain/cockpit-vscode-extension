// Cockpit VS Code extension. One VS Code window per project; this window shows its project's board,
// agent summaries and architecture/screens, all read from the local Cockpit daemon.
// The work is split across src/: state, daemon (API client), views, projects, layout, github and title.
const vscode = require('vscode');
const S = require('./src/state');
const { refresh, subscribe } = require('./src/daemon');
const { View, render } = require('./src/views');
const { chooseBoardProjects, focusProject, addRepo, cleanupWorktrees } = require('./src/projects');
const { applyWindowLayout, setupLayout } = require('./src/layout');
const { useGithubIssues, stopGithubIssues, syncGithub } = require('./src/github');
const { TITLE_VAR, TITLE_KEY, showStateInTabs } = require('./src/title');
const { myProject } = S;

const STATE_LABEL = { needs_input: 'needs you', working: 'working', review: 'in review', idle: 'idle' };

function activate(context) {
  S.extContext = context;
  S.views = [new View(context, 'board', 'board.js'), new View(context, 'context', 'side.js'), new View(context, 'agents', 'side.js'), new View(context, 'merge', 'merge.js')];
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('cockpit.board', S.views[0], { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('cockpit.context', S.views[1], { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('cockpit.agents', S.views[2], { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('cockpit.merge', S.views[3], { webviewOptions: { retainContextWhenHidden: true } })
  );
  S.statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  S.statusItem.command = 'cockpit.showBoard';
  context.subscriptions.push(S.statusItem);

  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, (...a) => Promise.resolve(fn(...a)).catch((e) => vscode.window.showErrorMessage(`Cockpit: ${e.message}`))));
  reg('cockpit.setupLayout', setupLayout);
  reg('cockpit.applyLayout', async () => { await applyWindowLayout(); context.workspaceState.update('cockpit.layoutApplied', true); });
  reg('cockpit.showBoard', async () => {
    await vscode.commands.executeCommand('workbench.action.focusPanel').then(undefined, () => {});
    await vscode.commands.executeCommand('cockpit.board.focus');
  });
  reg('cockpit.showMergeOrder', async () => {
    await vscode.commands.executeCommand('workbench.action.focusPanel').then(undefined, () => {});
    await vscode.commands.executeCommand('cockpit.merge.focus');
  });
  reg('cockpit.addRepo', addRepo);
  reg('cockpit.refresh', refresh);
  reg('cockpit.chooseBoardProjects', chooseBoardProjects);
  reg('cockpit.cleanupWorktrees', cleanupWorktrees);
  reg('cockpit.useGithubIssues', useGithubIssues);
  reg('cockpit.stopGithubIssues', stopGithubIssues);
  reg('cockpit.syncGithub', syncGithub);
  reg('cockpit.showStateInTabs', showStateInTabs);
  vscode.commands.executeCommand('registerWindowTitleVariable', TITLE_VAR, TITLE_KEY).then(undefined, () => {});
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('window.title')) S.views[0].post(); }));
  reg('cockpit.switchProject', async (n) => {
    if (typeof n === 'number') return focusProject(S.snapshot[n - 1]);
    const pick = await vscode.window.showQuickPick(S.snapshot.map((p, i) => ({ label: `${i + 1}. ${p.name}`, description: STATE_LABEL[p.state], p })));
    if (pick) focusProject(pick.p);
  });
  reg('cockpit.nextNeedingYou', () => {
    const mine = myProject();
    const next = S.snapshot.find((p) => p.state === 'needs_input' && (!mine || p.id !== mine.id));
    if (next) focusProject(next); else vscode.window.setStatusBarMessage('Cockpit: no other project needs you', 4000);
  });
  reg('cockpit.toggleContext', () => { S.contextTab = S.contextTab === 'architecture' ? 'screens' : 'architecture'; S.views[1].post(); });

  const watcher = vscode.workspace.createFileSystemWatcher('**/{docs/ARCHITECTURE.md,screens/design/*}');
  watcher.onDidChange(() => S.views[1].post()); watcher.onDidCreate(() => S.views[1].post()); watcher.onDidDelete(() => S.views[1].post());
  context.subscriptions.push(watcher, vscode.workspace.onDidChangeWorkspaceFolders(() => render()));
  subscribe(context);
  refresh();
}

function deactivate() {}
module.exports = { activate, deactivate };
