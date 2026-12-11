// Drives the extension host code against a fake VS Code and a fake daemon.
const vscode = require('./fake-vscode');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { fakeDaemon } = require('./fake-daemon');
const S = require('../src/state');
const { refresh } = require('../src/daemon');
const { titleState } = require('../src/title');
const { View, viewState } = require('../src/views');
const t = vscode._test;

const card = (id, extra = {}) => ({ id, title: `Card ${id}`, body: '', col: 'backlog', agent_state: 'none', activity: '', updated_at: new Date().toISOString(), ...extra });
const project = (id, extra = {}) => ({ id, name: id, path: `/repos/${id}`, github: null, shown_on: null, state: 'idle', cards: [], agents: [],
  counts: { needs: 0, agents_need: 0, prs_ready: 0, working: 0, review: 0 }, ...extra });

let daemon;
before(async () => {
  daemon = await fakeDaemon();
  t.settings['cockpit.home'] = daemon.home;
  t.setFolders(['/repos/studio']);
});
after(() => daemon.close());
beforeEach(() => { t.reset(); daemon.requests.length = 0; daemon.delay = () => 0; });

async function load(projects) {
  daemon.state = { projects, merge_order_all: [] };
  await refresh();
}

test('the tab title says what needs you', async () => {
  await load([project('studio', { counts: { needs: 1, agents_need: 1, prs_ready: 0, review: 0 } })]);
  assert.equal(titleState(), '🔴 Needs you · ');
  await load([project('studio', { counts: { needs: 3, agents_need: 1, prs_ready: 2, review: 2 } })]);
  assert.equal(titleState(), '🔴 3 need you · ');
  await load([project('studio', { counts: { needs: 2, agents_need: 0, prs_ready: 2, review: 2 } })]);
  assert.equal(titleState(), '🔴 2 PRs ready · ');
  await load([project('studio', { counts: { needs: 0, agents_need: 0, prs_ready: 0, review: 1 } })]);
  assert.equal(titleState(), '🟢 Review · ');
  await load([project('other')]);
  assert.equal(titleState(), '', 'a window whose folder is not in Cockpit shows nothing');
});

test('a slow state reply cannot overwrite a newer one', async () => {
  daemon.state = { projects: [project('studio', { name: 'old' })] };
  daemon.delay = () => 150;
  const slow = refresh();
  await new Promise((r) => setTimeout(r, 20));
  daemon.state = { projects: [project('studio', { name: 'new' })] };
  daemon.delay = () => 0;
  await refresh();
  await slow;
  assert.equal(S.snapshot[0].name, 'new');
  assert.equal(S.connected, true);
});

test('the board shows cards from projects shown on it, each tagged with its project', async () => {
  await load([
    project('studio', { github: 'acme/studio', cards: [card(1)], board_merge_order: [{ key: 'acme/portal#5' }] }),
    project('portal', { github: 'acme/portal', shown_on: 'studio', cards: [card(2)] }),
    project('docs', { cards: [card(3)] })
  ]);
  const st = viewState('board');
  assert.deepEqual(st.project.cards.map((c) => [c.id, c.project.id]), [[1, 'studio'], [2, 'portal']]);
  assert.deepEqual(st.blended.map((b) => b.id), ['portal']);
  assert.deepEqual(st.boardOrder, ['acme/portal#5']);
  const merge = viewState('merge');
  assert.deepEqual(merge.boardRepos, ['acme/studio', 'acme/portal']);
});

test('board messages: edit, move, delete and links', async () => {
  await load([
    project('studio', { github: 'acme/studio', cards: [card(1, { gh_issue: 7, gh_url: 'https://github.com/acme/studio/issues/7' })] }),
    project('portal', { shown_on: 'studio', cards: [card(2)] })
  ]);
  const view = new View({ extensionUri: vscode.Uri.file('/ext') }, 'board', 'board.js');

  await view.onMessage({ type: 'edit', id: 1, title: 'Renamed', body: 'More' });
  assert.deepEqual(daemon.requests.pop(), { method: 'PATCH', url: '/api/cards/1', body: { title: 'Renamed', body: 'More' } });

  await view.onMessage({ type: 'move', id: 1, col: 'review' });
  assert.deepEqual(daemon.requests.pop(), { method: 'PATCH', url: '/api/cards/1', body: { col: 'review' } });

  // Starting a card from another project happens in that project's window.
  await view.onMessage({ type: 'move', id: 2, col: 'in_progress' });
  assert.equal(daemon.requests.length, 0);
  assert.ok(t.log.some(([k, m]) => k === 'info' && /in portal/.test(m)));

  // Deleting asks first, and says the issue will be closed.
  t.answers.warning.push(undefined);
  await view.onMessage({ type: 'delete', id: 1 });
  assert.equal(daemon.requests.length, 0);
  assert.ok(t.log.some(([k, m]) => k === 'warning' && /closes GitHub issue #7/.test(m)));
  t.answers.warning.push('Delete');
  await view.onMessage({ type: 'delete', id: 1 });
  assert.deepEqual(daemon.requests.pop(), { method: 'DELETE', url: '/api/cards/1', body: null });

  // Only GitHub links open.
  await view.onMessage({ type: 'openIssue', id: 1 });
  assert.deepEqual(t.log.filter(([k]) => k === 'open').map(([, u]) => u), ['https://github.com/acme/studio/issues/7']);
  await view.onMessage({ type: 'openPr', url: 'https://evil.example/pull/1' });
  assert.equal(t.log.filter(([k]) => k === 'open').length, 1);

  // Only Cockpit's own commands run from a webview.
  await view.onMessage({ type: 'command', command: 'workbench.action.quit' });
  assert.ok(!t.log.some(([k, id]) => k === 'command' && id === 'workbench.action.quit'));
});

test('an API error carries the daemon\'s message', async () => {
  const { api } = require('../src/daemon');
  daemon.reply = () => ({ status: 400, body: { error: 'Unknown card 9' } });
  await assert.rejects(api('PATCH', '/api/cards/9', { title: 'x' }), /Unknown card 9/);
  daemon.reply = null;
});

test('activation registers every declared command, follows live updates, and reconnects', async () => {
  const pkg = require('../package.json');
  const declared = pkg.contributes.commands.map((c) => c.command);
  const ext = require('../extension.js');
  const context = { subscriptions: [], extensionUri: vscode.Uri.file('/ext'), workspaceState: { get: () => true, update() {} } };
  t.settings['cockpit.autoLayout'] = 'off';
  await load([project('studio', { name: 'before' })]);
  ext.activate(context);
  try {
    for (const id of declared) assert.ok(t.commands.has(id), `${id} is registered`);
    const until = async (cond, ms = 4000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error('timed out: ' + cond); await new Promise((r) => setTimeout(r, 20)); } };
    await until(() => daemon.streams.size === 1);
    // A change event makes the window reload state.
    daemon.state = { projects: [project('studio', { name: 'after' })] };
    daemon.change();
    await until(() => S.snapshot[0]?.name === 'after');
    // The daemon restarts: the window notices, reconnects and picks up what changed meanwhile.
    const port = daemon.port;
    await daemon.close();
    await until(() => !S.connected);
    const again = await fakeDaemon({ port });
    again.state = { projects: [project('studio', { name: 'restarted' })] };
    try {
      await until(() => again.streams.size === 1 && S.snapshot[0]?.name === 'restarted', 8000);
      assert.equal(S.connected, true);
    } finally {
      for (const d of context.subscriptions) d.dispose?.();
      await again.close();
    }
    daemon = await fakeDaemon({ port }); // for any later test
  } finally {
    for (const d of context.subscriptions) d.dispose?.();
  }
});
