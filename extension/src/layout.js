// Window layout: board in the top panel, Claude and a terminal in the editor area, context in the sidebar.
const vscode = require('vscode');
const S = require('./state');
const { execFile } = require('child_process');
const { folders, myProject } = S;
const addRepo = (...a) => require('./projects').addRepo(...a);
const titleHasState = (...a) => require('./title').titleHasState(...a);
const showStateInTabs = (...a) => require('./title').showStateInTabs(...a);

let autoLayoutChecked = false;
async function maybeAutoLayout() {
  if (autoLayoutChecked || !S.extContext) return;
  autoLayoutChecked = true;
  const mode = vscode.workspace.getConfiguration('cockpit').get('autoLayout') || 'allWindows';
  if (mode === 'off' || !folders().length || S.extContext.workspaceState.get('cockpit.layoutApplied')) return;
  if (mode === 'cockpitRepos' && !myProject()) return;
  await applyWindowLayout();
  S.extContext.workspaceState.update('cockpit.layoutApplied', true);
}


// ---------- layout
const GROUP_CMDS = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'];
const run = (c, ...a) => vscode.commands.executeCommand(c, ...a).then(undefined, () => {});
const allTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => ({ col: g.viewColumn, t })));
const isTerm = (t) => t.input instanceof vscode.TabInputTerminal;

// Per-window layout: board in the top panel, Claude in the editor area, a terminal beside (or under) Claude,
// Architecture / Agents in the right sidebar. Safe to run again: it only adds what's missing.
async function applyWindowLayout() {
  await run('workbench.action.positionPanelTop');
  await run('workbench.action.focusPanel');
  await run('cockpit.board.focus');
  await run('workbench.action.focusAuxiliaryBar');
  await run('cockpit.context.focus');

  let claude = allTabs().find((x) => !isTerm(x.t) && /claude/i.test(x.t.label));
  if (!claude) {
    await run('workbench.action.focusFirstEditorGroup');
    await run('claude-vscode.editor.open');
    await new Promise((r) => setTimeout(r, 800));
    claude = allTabs().find((x) => !isTerm(x.t) && /claude/i.test(x.t.label));
  }
  if (!allTabs().some((x) => isTerm(x.t))) {
    const col = claude ? claude.col : 1;
    await run(`workbench.action.focus${GROUP_CMDS[Math.min(col, 8) - 1]}EditorGroup`);
    const side = vscode.workspace.getConfiguration('cockpit').get('terminalPosition') === 'below' ? 'Below' : 'Right';
    await run(`workbench.action.newGroup${side}`);
    vscode.window.createTerminal({ cwd: folders()[0], location: { viewColumn: vscode.ViewColumn.Active } }).show(false);
  }
  // With exactly Claude + terminal groups, (re)arrange them to match cockpit.terminalPosition.
  // This also fixes windows laid out earlier with the terminal in the other position.
  if (vscode.window.tabGroups.all.length === 2) {
    const below = vscode.workspace.getConfiguration('cockpit').get('terminalPosition') === 'below';
    await run('vscode.setEditorLayout', { orientation: below ? 1 : 0, groups: [{ size: 0.6 }, { size: 0.4 }] });
  }
  await run('workbench.action.focusFirstEditorGroup');
}

// One-off, global: native tabs, macOS window tabbing, terminals and Claude opening in the editor area.
async function setupLayout() {
  const pick = await vscode.window.showInformationMessage(
    'Set up the Cockpit layout? For all VS Code windows this turns on native tabs (needs a restart), makes macOS open VS Code windows as tabs, makes tab titles show when a project needs you, and opens new terminals and Claude sessions in the editor area. It then lays out this window.',
    { modal: true }, 'Set up');
  if (pick !== 'Set up') return;
  const G = vscode.ConfigurationTarget.Global;
  await vscode.workspace.getConfiguration('window').update('nativeTabs', true, G);
  await vscode.workspace.getConfiguration('terminal.integrated').update('defaultLocation', 'editor', G).then(undefined, () => {});
  await vscode.workspace.getConfiguration('claudeCode').update('preferredLocation', 'panel', G).then(undefined, () => {});
  if (process.platform === 'darwin') execFile('defaults', ['write', 'com.microsoft.VSCode', 'AppleWindowTabbingMode', 'always'], () => {});
  if (!titleHasState()) await showStateInTabs();
  if (!myProject()) await addRepo().catch((e) => vscode.window.showErrorMessage(e.message));
  await applyWindowLayout();
  if (S.extContext) S.extContext.workspaceState.update('cockpit.layoutApplied', true);
  const r = await vscode.window.showInformationMessage('Layout set. Quit and reopen VS Code if native tabs were not already on.', 'Quit VS Code now');
  if (r === 'Quit VS Code now') vscode.commands.executeCommand('workbench.action.quit');
}

module.exports = { maybeAutoLayout, applyWindowLayout, setupLayout };
