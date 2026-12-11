const vscode = require('vscode');
const S = require('./state');
const { myProject } = S;

// ---------- tab title
// macOS native tabs show each window's title. Cockpit registers a ${cockpitState} title variable whose value
// comes from a per-window context key, so each project's tab can say when it needs you.
const TITLE_VAR = 'cockpitState';
const TITLE_KEY = 'cockpit.titleState';
const DEFAULT_TITLE = `\${${TITLE_VAR}}\${rootName}\${separator}\${activeEditorShort}`;
let lastTitleState = null;

function titleState() {
  const p = myProject();
  if (!S.connected || !p) return '';
  const agents = p.counts.agents_need ?? p.counts.needs;
  const prs = p.counts.prs_ready || 0;
  if (agents) return agents + prs > 1 ? `🔴 ${agents + prs} need you · ` : '🔴 Needs you · ';
  if (prs) return prs > 1 ? `🔴 ${prs} PRs ready · ` : '🔴 PR ready · ';
  if (p.counts.review) return '🟢 Review · ';
  return '';
}

function updateTitle() {
  const t = titleState();
  if (t === lastTitleState) return;
  lastTitleState = t;
  vscode.commands.executeCommand('setContext', TITLE_KEY, t);
}

function titleHasState() {
  const v = vscode.workspace.getConfiguration('window').get('title');
  return typeof v === 'string' && v.includes(`\${${TITLE_VAR}}`);
}

async function showStateInTabs() {
  if (titleHasState()) return vscode.window.showInformationMessage('Tab titles already show when a project needs you.');
  const cfg = vscode.workspace.getConfiguration('window');
  const custom = cfg.inspect('title')?.globalValue;
  const value = typeof custom === 'string' ? `\${${TITLE_VAR}}${custom}` : DEFAULT_TITLE;
  await cfg.update('title', value, vscode.ConfigurationTarget.Global);
  vscode.window.showInformationMessage(`Tab titles now start with "🔴 Needs you" when an agent is waiting for you. (window.title is now ${value})`);
}

module.exports = { TITLE_VAR, TITLE_KEY, DEFAULT_TITLE, titleState, updateTitle, titleHasState, showStateInTabs };
