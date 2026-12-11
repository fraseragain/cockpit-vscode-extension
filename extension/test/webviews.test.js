// The webview scripts (board, side views, merge order), run against a stub DOM.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runWebview } = require('./fake-dom');

const days = (n) => new Date(Date.now() - n * 86400000).toISOString();
const card = (id, extra = {}) => ({ id, title: `Card ${id}`, body: '', col: 'backlog', agent_state: 'none', activity: '', updated_at: days(0), ...extra });
const boardState = (cards, extra = {}) => ({ connected: true, hasProject: true, titleHasState: true, project: { id: 'p', name: 'studio', github: 'acme/studio', github_sync: {}, cards }, ...extra });

test('board: says when the daemon is down, or the repo is not added', () => {
  const b = runWebview('board.js');
  assert.deepEqual(b.posted, [{ type: 'ready' }]);
  b.send({ connected: false });
  assert.match(b.html(), /daemon isn't running/);
  b.send({ connected: true, hasProject: false, folder: '/repos/x' });
  b.click('#add-repo');
  assert.deepEqual(b.posted.at(-1), { type: 'addRepo' });
});

test('board: Done shows a week, with a toggle for older cards', () => {
  const b = runWebview('board.js');
  b.send(boardState([card(1, { col: 'done', updated_at: days(1) }), card(2, { col: 'done', updated_at: days(9) }), card(3, { col: 'done', updated_at: days(30) })]));
  const shown = () => b.find('.card').map((c) => Number(c.dataset.id));
  assert.deepEqual(shown(), [1]);
  assert.match(b.html(), /1 of 3/);
  b.click('#old-done');
  assert.deepEqual(shown(), [1, 2, 3]);
  assert.match(b.html(), /Hide cards done over 7 days ago/);
});

test('board: editing a card posts the change; PR-only cards cannot be edited', () => {
  const b = runWebview('board.js');
  const cards = [card(1, { gh_issue: 9, body: 'old <b>' }), card(2, { col: 'review', gh_pr: 4, gh_pr_status: 'ready' })];
  b.send(boardState(cards));
  assert.deepEqual(b.find('[data-edit]').map((e) => e.dataset.edit), ['1']);
  b.click('[data-edit]');
  assert.equal(b.el('edit-title').value, 'Card 1');
  assert.match(b.html(), /old &lt;b&gt;<\/textarea>/);
  assert.match(b.html(), /also updates issue #9/);
  // A live update while editing does not throw the form away.
  b.send(boardState(cards));
  assert.ok(b.el('edit-title'));
  b.el('edit-title').value = '  New name  ';
  b.el('edit-body').value = 'New body';
  b.click('#edit-save');
  assert.deepEqual(b.posted.at(-1), { type: 'edit', id: 1, title: 'New name', body: 'New body' });
  assert.equal(b.el('edit-title'), null);
});

test('board: Review follows the merge order, with status chips and GitHub state', () => {
  const b = runWebview('board.js');
  b.send(boardState([
    card(1, { col: 'review', gh_pr: 10, gh_pr_status: 'ready' }),
    card(2, { col: 'review', gh_pr: 11, gh_pr_status: 'behind', gh_pr_behind: 3 }),
    card(3, { col: 'review' })
  ], { boardOrder: ['acme/studio#11', 'acme/studio#10'], project: { id: 'p', name: 'studio', github: 'acme/studio', github_sync: { pending: 2, push_error: 'offline' }, cards: [
    card(1, { col: 'review', gh_pr: 10, gh_pr_status: 'ready' }), card(2, { col: 'review', gh_pr: 11, gh_pr_status: 'behind', gh_pr_behind: 3 }), card(3, { col: 'review' })] } }));
  assert.deepEqual(b.find('.card').map((c) => Number(c.dataset.id)), [2, 1, 3]);
  assert.match(b.html(), /Needs branch update \(3 behind\)/);
  assert.match(b.html(), /2 changes not on GitHub yet/);
  b.click('[data-pr]');
  assert.deepEqual(b.posted.at(-1), { type: 'openIssue', pr: true, id: 2 });
});

test('agents view: one entry per agent, with its own report', () => {
  const s = runWebview('side.js', { kind: 'agents' });
  s.send({ connected: true, project: { name: 'studio', cards: [], agents: [
    { session_id: 'a', card_id: 4, title: 'Login bug', state: 'needs_input', status: { goal: 'Login works', doing: ['Writing a test'], blocked: 'Which provider?', next: ['Ship'] }, status_at: days(0), updated_at: days(0) },
    { session_id: 'b', card_id: null, title: 'What does foo do?', state: 'working', activity: 'Read: foo.js', status: null, updated_at: days(0) }
  ] }, projects: [{ id: 'p', name: 'studio', state: 'needs_input', updated_at: days(0), mine: true }] });
  const h = s.html();
  assert.match(h, /#4<\/span> Login bug/);
  assert.match(h, /Needs you:<\/strong> Which provider\?/);
  assert.match(h, /Chat:<\/span> What does foo do\?/);
  assert.match(h, /Read: foo\.js/);
  assert.match(h, /no report yet/);
  s.click('[data-switch]');
  assert.deepEqual(s.posted.at(-1), { type: 'switch', project: 'p' });
});

test('merge order: rows in order, next to merge marked, scope remembered', () => {
  const m = runWebview('merge.js');
  const pr = (n, extra) => ({ key: `acme/studio#${n}`, number: n, title: `PR ${n}`, url: `https://github.com/acme/studio/pull/${n}`, repo: 'acme/studio', author: 'x', status: 'ready', after: [], ...extra });
  m.send({ connected: true, repos: [{ github: 'acme/studio', mine: true, sync: { synced_at: days(0) } }, { github: 'acme/docs', sync: { synced_at: days(0) } }], boardRepos: ['acme/studio'],
    boardOrder: [pr(2, { status: 'approved' }), pr(3, { after: ['acme/studio#2'] })], allOrder: [pr(2, { status: 'approved' }), pr(3), { ...pr(9), key: 'acme/docs#9', repo: 'acme/docs' }] });
  assert.equal(m.find('tr').length, 3); // header + 2
  assert.match(m.html(), /Merge next/);
  assert.match(m.html(), /after #2/);
  m.find('[data-scope]').find((b) => b.dataset.scope === 'all').onclick();
  assert.equal(m.find('tr').length, 4);
  m.click('#sync');
  assert.deepEqual(m.posted.at(-1), { type: 'syncAll' });
});
