// The extension's commands: adding a repo, starting and opening cards, cleaning up worktrees, GitHub commands,
// choosing board projects and the window layout. Real git in temp repos; fake VS Code and a fake daemon.
const vscode = require('./fake-vscode');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { fakeDaemon } = require('./fake-daemon');
const S = require('../src/state');
const { refresh } = require('../src/daemon');
const projects = require('../src/projects');
const github = require('../src/github');
const layout = require('../src/layout');
const t = vscode._test;

const card = (id, extra = {}) => ({ id, title: `Card ${id}`, body: '', col: 'backlog', agent_state: 'none', activity: '', session_id: null, ...extra });
const project = (id, extra = {}) => ({ id, name: id, path: `/repos/${id}`, github: null, shown_on: null, state: 'idle', cards: [], agents: [], counts: {}, ...extra });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
function tempRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-repo-')));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'start');
  return dir;
}

let daemon;
before(async () => { daemon = await fakeDaemon(); t.settings['cockpit.home'] = daemon.home; });
after(() => daemon.close());
beforeEach(() => { t.reset(); daemon.requests.length = 0; S.extContext = null; });
async function load(list, folder) {
  t.setFolders([folder]);
  daemon.state = { projects: list, merge_order_all: [] };
  await refresh();
}

test('add repo: refuses a folder that is not a git repo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-plain-'));
  await load([], dir);
  await projects.addRepo();
  assert.ok(t.log.some(([k, m]) => k === 'warning' && /not a git repository/.test(m)));
  assert.equal(daemon.requests.length, 0);
});

test('add repo: gitignores worktrees, lists .env files to copy, registers it, and is safe twice', async () => {
  const repo = tempRepo();
  fs.writeFileSync(path.join(repo, '.gitignore'), 'dist');
  fs.writeFileSync(path.join(repo, '.env.local'), 'A=1');
  fs.writeFileSync(path.join(repo, '.env.sample'), 'A=');
  await load([], repo);
  await projects.addRepo();
  assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), 'dist\n.claude/worktrees/\n');
  const include = fs.readFileSync(path.join(repo, '.worktreeinclude'), 'utf8');
  assert.match(include, /^\.env\.local$/m);
  assert.doesNotMatch(include, /sample/);
  assert.deepEqual(daemon.requests.pop(), { method: 'POST', url: '/api/projects', body: { path: repo } });
  fs.writeFileSync(path.join(repo, '.worktreeinclude'), 'custom\n');
  await projects.addRepo();
  assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), 'dist\n.claude/worktrees/\n');
  assert.equal(fs.readFileSync(path.join(repo, '.worktreeinclude'), 'utf8'), 'custom\n', 'your own .worktreeinclude is kept');
});

test('start a card: moves it, then opens Claude with the worktree prompt, issue and PR', async () => {
  const c = card(5, { project_id: 'shop', title: 'Checkout', body: 'Use Stripe', gh_issue: 7, gh_pr: 12, gh_pr_url: 'https://github.com/acme/shop/pull/12' });
  await load([project('shop', { github: 'acme/shop', cards: [c] })], '/repos/shop');
  await projects.startCard(c);
  assert.deepEqual(daemon.requests[0], { method: 'PATCH', url: '/api/cards/5', body: { col: 'in_progress' } });
  const opened = t.log.find(([k]) => k === 'open')[1];
  assert.match(opened, /^vscode:\/\/anthropic\.claude-code\/open\?prompt=/);
  const prompt = new URLSearchParams(opened.split('?')[1]).get('prompt');
  assert.match(prompt, /^Work in a worktree named card-5, then: Checkout\n\nUse Stripe/);
  assert.match(prompt, /GitHub issue acme\/shop#7\. Put "Closes #7"/);
  assert.match(prompt, /gh pr checkout 12/);
});

test('open a card: resumes its session, starts it, or explains', async () => {
  await load([project('shop')], '/repos/shop');
  await projects.openCard(card(1, { session_id: 'abc' }));
  assert.equal(t.log.find(([k]) => k === 'open')[1], 'vscode://anthropic.claude-code/open?session=abc');
  t.reset();
  await projects.openCard(card(2, { col: 'in_progress', agent_state: 'starting' }));
  assert.match(t.log.find(([k]) => k === 'open')[1], /prompt=Work/);
  t.reset();
  await projects.openCard(card(3));
  assert.ok(t.log.some(([k, m]) => k === 'info' && /no Claude session yet/.test(m)));
});

test('clean up worktrees: only finished or orphaned, unlocked ones, and only after you confirm', async () => {
  const repo = tempRepo();
  const wt = (id) => path.join(repo, '.claude', 'worktrees', `card-${id}`);
  for (const id of [1, 2, 3, 4]) git(repo, 'worktree', 'add', '-q', wt(id), '-b', `worktree-card-${id}`);
  git(repo, 'worktree', 'lock', wt(4));
  await load([project('shop', { path: repo, cards: [card(1, { col: 'done' }), card(2, { col: 'in_progress' }), card(4, { col: 'done' })] })], repo);

  t.answers.warning.push(undefined); // cancel
  await projects.cleanupWorktrees();
  assert.ok(fs.existsSync(wt(1)) && fs.existsSync(wt(3)));

  t.answers.warning.push('Remove');
  await projects.cleanupWorktrees();
  assert.ok(!fs.existsSync(wt(1)), 'done card removed');
  assert.ok(!fs.existsSync(wt(3)), 'orphan (no card) removed');
  assert.ok(fs.existsSync(wt(2)), 'card still in progress kept');
  assert.ok(fs.existsSync(wt(4)), 'locked worktree kept');
  const branches = git(repo, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean).sort();
  assert.deepEqual(branches, ['main', 'worktree-card-2', 'worktree-card-4']);
  git(repo, 'worktree', 'unlock', wt(4));
});

test('GitHub commands: connect after confirming, stop, and sync every repo on the board', async () => {
  await load([project('studio', { cards: [card(1)] })], '/repos/studio');
  t.answers.warning.push(undefined);
  await github.useGithubIssues();
  assert.equal(daemon.requests.length, 0, 'declined: nothing sent');
  t.answers.warning.push('Use GitHub issues');
  await github.useGithubIssues();
  assert.deepEqual(daemon.requests.pop(), { method: 'POST', url: '/api/projects/studio/github', body: {} });
  assert.match(t.log.find(([k]) => k === 'warning')[1], /Drive studio's board from GitHub issues/);

  await load([project('studio', { github: 'acme/studio' }), project('portal', { github: 'acme/portal', shown_on: 'studio' }), project('docs', { github: 'acme/docs' })], '/repos/studio');
  await github.syncGithub();
  assert.deepEqual(daemon.requests.map((r) => r.url).sort(), ['/api/projects/portal/github/sync', '/api/projects/studio/github/sync']);
  daemon.requests.length = 0;
  t.answers.warning.push('Stop');
  await github.stopGithubIssues();
  assert.deepEqual(daemon.requests.pop(), { method: 'DELETE', url: '/api/projects/studio/github', body: null });
});

test('choose board projects: only allowed projects are offered, and changes are saved', async () => {
  await load([project('studio'), project('portal', { shown_on: 'studio' }), project('docs'), project('host'), project('guest', { shown_on: 'host' })], '/repos/studio');
  t.answers.quickPick.push([{ id: 'docs' }]);
  await projects.chooseBoardProjects();
  const offered = t.log.find(([k]) => k === 'quickPick')[1];
  assert.deepEqual(offered.map((o) => [o.id, o.picked]), [['portal', true], ['docs', false]], 'a board host and its guest are not offered');
  assert.deepEqual(daemon.requests.map((r) => [r.url, r.body.shown_on]).sort(), [['/api/projects/docs', 'studio'], ['/api/projects/portal', null]]);
});

test('window layout: opens Claude and a terminal when missing, and only adds what is missing', async () => {
  await load([project('shop')], '/repos/shop');
  vscode.window.tabGroups.all = [];
  await layout.applyWindowLayout();
  let ran = t.log.filter(([k]) => k === 'command').map(([, id]) => id);
  assert.ok(ran.includes('workbench.action.positionPanelTop'));
  assert.ok(ran.includes('claude-vscode.editor.open'));
  assert.ok(ran.some((id) => /^workbench\.action\.newGroup(Right|Below)$/.test(id)));
  t.reset();
  const term = { label: 'zsh', input: new vscode.TabInputTerminal() };
  vscode.window.tabGroups.all = [{ viewColumn: 1, tabs: [{ label: 'Claude Code', input: {} }] }, { viewColumn: 2, tabs: [term] }];
  await layout.applyWindowLayout();
  ran = t.log.filter(([k]) => k === 'command').map(([, id]) => id);
  assert.ok(!ran.includes('claude-vscode.editor.open'), 'Claude already open');
  assert.ok(!ran.some((id) => /newGroup/.test(id)), 'terminal already open');
  assert.ok(ran.includes('vscode.setEditorLayout'));
  vscode.window.tabGroups.all = [];
});
