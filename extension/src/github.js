// Commands that connect a board to GitHub issues, stop that, and sync now.
const vscode = require('vscode');
const S = require('./state');
const { myProject, boardProjects } = S;
const { api, refresh } = require('./daemon');

// ---------- GitHub issues as the board
async function useGithubIssues() {
  const p = myProject();
  if (!p) return vscode.window.showWarningMessage('Add this repo to Cockpit first.');
  if (p.github) return vscode.window.showInformationMessage(`${p.name}'s board already follows GitHub issues in ${p.github}.`);
  const local = p.cards.filter((c) => !c.gh_issue && c.col !== 'done').length;
  const ok = await vscode.window.showWarningMessage(`Drive ${p.name}'s board from GitHub issues?`, {
    modal: true,
    detail: 'Cockpit uses your gh login to:\n' +
      '• add two labels to the repo: cockpit:in-progress and cockpit:review\n' +
      '• show every open issue as a card (no label = Backlog, closed = Done)\n' +
      (local ? `• create ${local} issue(s) for cards that are not on GitHub yet\n` : '') +
      '• change labels and close or reopen issues when cards move, and create an issue for each new card\n\n' +
      'It checks GitHub for changes every minute.'
  }, 'Use GitHub issues');
  if (ok !== 'Use GitHub issues') return;
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Cockpit: connecting to GitHub issues' },
    () => api('POST', `/api/projects/${p.id}/github`, {}, 120000));
  await refresh();
  const after = myProject();
  vscode.window.showInformationMessage(`${p.name}'s board now follows ${after && after.github}.`);
}

async function stopGithubIssues() {
  const p = myProject();
  if (!p || !p.github) return vscode.window.showInformationMessage('This board is not following GitHub issues.');
  const ok = await vscode.window.showWarningMessage(`Stop following ${p.github}? Cards stay on the board; GitHub is no longer read or changed.`, { modal: true }, 'Stop');
  if (ok === 'Stop') await api('DELETE', `/api/projects/${p.id}/github`);
}

async function syncGithub() {
  // Every repo on this board: this window's and any shown on it.
  const repos = boardProjects(myProject()).filter((x) => x.github);
  if (!repos.length) return;
  await Promise.all(repos.map((x) => api('POST', `/api/projects/${x.id}/github/sync`, {}, 60000)));
  vscode.window.setStatusBarMessage(`Cockpit: synced with ${repos.map((x) => x.github).join(', ')}`, 3000);
}

module.exports = { useGithubIssues, stopGithubIssues, syncGithub };
