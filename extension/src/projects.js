// Cards, Claude sessions, switching projects, adding repos and cleaning up worktrees.
const vscode = require('vscode');
const S = require('./state');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { folders, myProject, boardProjects } = S;
const { api, refresh } = require('./daemon');
const applyWindowLayout = (...a) => require('./layout').applyWindowLayout(...a);

/** Picks which other projects' cards appear on this window's board. */
async function chooseBoardProjects() {
  const mine = myProject();
  if (!mine) return vscode.window.showWarningMessage('Add this repo to Cockpit first.');
  if (mine.shown_on) return vscode.window.showInformationMessage(`${mine.name}'s cards are shown on ${mine.shown_on}'s board. Choose projects from that window.`);
  // Projects that host other boards, or sit on a third board, cannot move here: each card is on exactly one board.
  const candidates = S.snapshot.filter((x) => x.id !== mine.id && !S.snapshot.some((y) => y.shown_on === x.id) && (!x.shown_on || x.shown_on === mine.id));
  if (!candidates.length) return vscode.window.showInformationMessage('No other projects can be shown on this board.');
  const picked = await vscode.window.showQuickPick(
    candidates.map((x) => ({ label: x.name, description: x.github || x.path, picked: x.shown_on === mine.id, id: x.id })),
    { canPickMany: true, title: `Projects shown on ${mine.name}'s board` }
  );
  if (!picked) return;
  const want = new Set(picked.map((x) => x.id));
  await Promise.all(candidates.filter((x) => want.has(x.id) !== (x.shown_on === mine.id))
    .map((x) => api('PATCH', `/api/projects/${encodeURIComponent(x.id)}`, { shown_on: want.has(x.id) ? mine.id : null })));
  await refresh();
}

// ---------- Claude Code sessions
function openClaude(params) {
  const q = new URLSearchParams(params).toString();
  return vscode.env.openExternal(vscode.Uri.parse(`vscode://anthropic.claude-code/open${q ? '?' + q : ''}`));
}

async function startCard(card) {
  await api('PATCH', `/api/cards/${card.id}`, { col: 'in_progress' });
  const p = S.snapshot.find((x) => x.id === card.project_id);
  let issue = card.gh_issue && p && p.github ? `\n\nThis is GitHub issue ${p.github}#${card.gh_issue}. Put "Closes #${card.gh_issue}" in the pull request description.` : '';
  if (card.gh_pr && p && p.github) issue += `\n\nPull request ${p.github}#${card.gh_pr} is open for this (${card.gh_pr_url}). Check it out with gh pr checkout ${card.gh_pr} and push to it.`;
  const prompt = `Work in a worktree named card-${card.id}, then: ${card.title}${card.body ? '\n\n' + card.body : ''}${issue}`;
  await openClaude({ prompt });
  vscode.window.setStatusBarMessage(`Cockpit: review the prompt for card ${card.id} in the Claude panel and press Send`, 8000);
}

async function openCard(card) {
  if (card.session_id) return openClaude({ session: card.session_id });
  if (card.col === 'in_progress' && card.agent_state === 'starting') return startCard(card);
  vscode.window.showInformationMessage(`Card ${card.id} has no Claude session yet. Drag it to In progress to start one.`);
}

// ---------- switching projects (each project is its own window; with native tabs they share one window)
function focusProject(p) {
  if (!p) return;
  if (process.platform === 'darwin') {
    const app = vscode.workspace.getConfiguration('cockpit').get('vscodeApp') || 'Visual Studio Code';
    execFile('open', ['-a', app, p.path], (err) => { if (err) vscode.window.showErrorMessage(`Could not open ${p.path}: ${err.message}`); });
  } else {
    vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(p.path), { forceNewWindow: true });
  }
}

// ---------- repo setup
async function addRepo() {
  const fs_ = folders();
  if (!fs_.length) return vscode.window.showWarningMessage('Open a repo folder first.');
  const root = fs_[0];
  if (!fs.existsSync(path.join(root, '.git'))) return vscode.window.showWarningMessage(`${root} is not a git repository.`);
  const gi = path.join(root, '.gitignore');
  const gitignore = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  if (!/^\.claude\/worktrees\/?$/m.test(gitignore)) fs.appendFileSync(gi, (gitignore && !gitignore.endsWith('\n') ? '\n' : '') + '.claude/worktrees/\n');
  const wi = path.join(root, '.worktreeinclude');
  if (!fs.existsSync(wi)) {
    const envs = fs.readdirSync(root).filter((f) => /^\.env(\..+)?$/.test(f) && !/\.(example|sample)$/.test(f));
    fs.writeFileSync(wi, ['# Gitignored files Claude Code copies into each new worktree', ...(envs.length ? envs : ['.env', '.env.local'])].join('\n') + '\n');
  }
  await api('POST', '/api/projects', { path: root });
  await refresh();
  if (S.extContext && !S.extContext.workspaceState.get('cockpit.layoutApplied')) {
    await applyWindowLayout();
    S.extContext.workspaceState.update('cockpit.layoutApplied', true);
  }
  vscode.window.showInformationMessage(`Added ${path.basename(root)} to Cockpit. .claude/worktrees/ is gitignored and .worktreeinclude lists the .env files to copy into worktrees.`);
}

// ---------- worktree cleanup
function git(cwd, args) {
  return new Promise((resolve, reject) => execFile('git', args, { cwd }, (err, out, errOut) => (err ? reject(new Error(errOut || err.message)) : resolve(out))));
}

async function cleanupWorktrees() {
  const p = myProject();
  if (!p) return vscode.window.showWarningMessage('This window\'s repo is not in Cockpit yet.');
  const list = await git(p.path, ['worktree', 'list', '--porcelain']);
  const wts = list.split('\n\n').map((b) => ({ path: (/^worktree (.+)$/m.exec(b) || [])[1], locked: /^locked/m.test(b) })).filter((w) => w.path);
  const ours = wts.map((w) => ({ ...w, id: Number((/[\\/]\.claude[\\/]worktrees[\\/]card-(\d+)$/.exec(w.path) || [])[1]) })).filter((w) => w.id);
  const doomed = ours.filter((w) => {
    const card = p.cards.find((c) => c.id === w.id);
    return !w.locked && (!card || card.col === 'done');
  });
  if (!doomed.length) return vscode.window.showInformationMessage('No finished or orphaned card worktrees to remove.');
  const detail = doomed.map((w) => `${w.path}  (branch worktree-card-${w.id})`).join('\n');
  const ok = await vscode.window.showWarningMessage(`Remove ${doomed.length} worktree(s) and their branches? Uncommitted changes in them are lost.`, { modal: true, detail }, 'Remove');
  if (ok !== 'Remove') return;
  for (const w of doomed) {
    try {
      await git(p.path, ['worktree', 'remove', '--force', w.path]);
      await git(p.path, ['branch', '-D', `worktree-card-${w.id}`]).catch(() => {});
    } catch (e) { vscode.window.showErrorMessage(`Could not remove ${w.path}: ${e.message}`); }
  }
  vscode.window.showInformationMessage(`Removed ${doomed.length} worktree(s).`);
}

module.exports = { chooseBoardProjects, openClaude, startCard, openCard, focusProject, addRepo, cleanupWorktrees };
