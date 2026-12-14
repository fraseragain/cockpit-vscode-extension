import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { GitHubSync, colFromIssue, prStatus, mergeOrder, LABELS, dependsOn, combinedMergeOrder, withBoardMergeOrders } from '../src/github.js';

// A pretend GitHub repo behind a fake gh CLI. Records every call.
function fakeGh() {
  const issues = new Map();
  const prs = new Map();
  const behindBy = new Map(); // head sha -> commits behind the base branch
  const commitDates = new Map(); // head sha -> committer date
  let next = 1;
  const calls = [];
  const repo = { hasIssues: true }; // a fork often has Issues switched off
  const flag = (args, name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const gh = async (args) => {
    calls.push(args);
    const [a, b] = args;
    if (a === 'repo' && b === 'view') return 'acme/widgets\n';
    if (a === 'label') return '';
    if (a === 'api') {
      const route = args[1];
      if (/^repos\/[\w.-]+\/[\w.-]+$/.test(route)) return `${repo.hasIssues}\n`;
      if (/\/branches\//.test(route)) return 'tipsha\n';
      const c = /\/commits\/(.+)$/.exec(route);
      if (c) { if (!commitDates.has(c[1])) throw new Error('no such commit'); return commitDates.get(c[1]) + '\n'; }
      const m = /\/compare\/tipsha\.\.\.(.+)$/.exec(route);
      if (m) return String(behindBy.get(m[1]) ?? 0) + '\n';
      throw new Error(`unexpected gh api ${route}`);
    }
    if (a === 'pr' && b === 'list') return JSON.stringify([...prs.values()].filter((p) => p.state === 'OPEN' && !repo.listMisses?.has(p.number)));
    if (a === 'pr' && b === 'view') {
      const pr = prs.get(Number(args[2]));
      if (!pr || repo.viewFails) throw new Error('could not read the PR');
      return JSON.stringify({ state: pr.state });
    }
    if (a !== 'issue') throw new Error(`unexpected gh ${args.join(' ')}`);
    if (!repo.hasIssues) throw new Error('the repository has disabled issues');
    if (b === 'list') return JSON.stringify([...issues.values()].filter((i) => i.state === 'OPEN'));
    if (b === 'create') {
      const n = next++;
      const label = flag(args, '--label');
      issues.set(n, { number: n, title: flag(args, '--title'), body: flag(args, '--body'), state: 'OPEN', labels: label ? [{ name: label }] : [], url: `https://github.com/acme/widgets/issues/${n}` });
      return `https://github.com/acme/widgets/issues/${n}\n`;
    }
    const issue = issues.get(Number(args[2]));
    if (!issue) throw new Error('no such issue');
    if (b === 'view') return JSON.stringify(issue);
    if (b === 'close') issue.state = 'CLOSED';
    if (b === 'reopen') issue.state = 'OPEN';
    if (b === 'edit') {
      const add = flag(args, '--add-label'), rm = flag(args, '--remove-label');
      if (add && !issue.labels.some((l) => l.name === add)) issue.labels.push({ name: add });
      if (rm) issue.labels = issue.labels.filter((l) => !rm.split(',').includes(l.name));
      if (flag(args, '--title') !== undefined) issue.title = flag(args, '--title');
      if (flag(args, '--body') !== undefined) issue.body = flag(args, '--body');
    }
    return '';
  };
  const add = (title, labels = [], state = 'OPEN') => {
    const n = next++;
    issues.set(n, { number: n, title, body: '', state, labels: labels.map((name) => ({ name })), url: `https://github.com/acme/widgets/issues/${n}` });
    return n;
  };
  const addPr = (title, { branch = 'feature', closes = [], draft = false, fork = false } = {}) => {
    const n = next++;
    prs.set(n, { number: n, title, body: '', state: 'OPEN', url: `https://github.com/acme/widgets/pull/${n}`, headRefName: branch, headRefOid: `head${n}`, baseRefName: 'main', isCrossRepository: fork, isDraft: draft, closingIssuesReferences: closes.map((number) => ({ number })) });
    return n;
  };
  return { gh, issues, prs, calls, add, addPr, behindBy, commitDates, repo };
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-gh-'));
  const store = new Store(path.join(dir, 'db.sqlite'));
  const project = store.addProject({ path: path.join(dir, 'repo') });
  const fake = fakeGh();
  const sync = new GitHubSync(store, { gh: fake.gh });
  const settle = () => sync.queues.get(project.id);
  return { store, project, fake, sync, settle };
}

test('columns come from labels and issue state', () => {
  assert.equal(colFromIssue({ state: 'OPEN', labels: [] }), 'backlog');
  assert.equal(colFromIssue({ state: 'OPEN', labels: [{ name: LABELS.in_progress }] }), 'in_progress');
  assert.equal(colFromIssue({ state: 'OPEN', labels: [{ name: LABELS.in_progress }, { name: LABELS.review }] }), 'review');
  assert.equal(colFromIssue({ state: 'CLOSED', labels: [{ name: LABELS.review }] }), 'done');
});

test('connecting imports open issues and pushes local cards', async () => {
  const { store, project, fake, sync } = setup();
  fake.add('Login page');
  fake.add('Pricing', [LABELS.review]);
  fake.add('Old thing', [], 'CLOSED');
  const local = store.addCard({ project_id: project.id, title: 'Local idea', body: 'details' });
  const finished = store.addCard({ project_id: project.id, title: 'Already done', col: 'done' });

  const p = await sync.connect(project.id);
  assert.equal(p.github, 'acme/widgets');
  assert.ok(fake.calls.some((c) => c[0] === 'label' && c[2] === LABELS.in_progress));
  const cards = store.listCards(project.id);
  assert.deepEqual(cards.map((c) => [c.title, c.col]).sort(), [['Already done', 'done'], ['Local idea', 'backlog'], ['Login page', 'backlog'], ['Pricing', 'review']]);
  assert.equal(store.getCard(local.id).gh_issue, 4);
  assert.equal(fake.issues.get(4).body, 'details');
  assert.equal(store.getCard(finished.id).gh_issue, null, 'done cards stay local');
  assert.equal(sync.status(project.id).error, null);
  assert.ok(sync.status(project.id).synced_at);
});

test('a repo with Issues switched off still syncs its PRs, and its cards stay local', async () => {
  const { store, project, fake, sync, settle } = setup();
  fake.repo.hasIssues = false;
  const local = store.addCard({ project_id: project.id, title: 'Merge then tag' });
  fake.addPr('Backport');

  const p = await sync.connect(project.id);
  assert.equal(p.github, 'acme/widgets');
  assert.equal(sync.status(project.id).error, null);
  assert.deepEqual(sync.status(project.id).merge_order.map((x) => x.title), ['Backport']);
  assert.ok(!fake.calls.some((c) => c[0] === 'issue'), 'no issue calls at all');
  assert.equal(store.getCard(local.id).gh_issue, null);

  // New cards and moves stay local too, and nothing is left waiting to be sent.
  const added = store.addCard({ project_id: project.id, title: 'Notify validators' });
  store.moveCard(added.id, 'review');
  await settle();
  assert.equal(store.getCard(added.id).gh_issue, null);
  assert.equal(sync.status(project.id).push_error, null);
  assert.equal(store.outboxList(project.id).length, 0);
  assert.equal(fake.calls.filter((c) => c[0] === 'api' && c[1] === 'repos/acme/widgets').length, 1, 'asked once');
});

test('board moves update labels and issue state', async () => {
  const { store, project, fake, sync, settle } = setup();
  const n = fake.add('Approvals');
  await sync.connect(project.id);
  const card = store.cardForIssue(project.id, n);

  store.moveCard(card.id, 'in_progress');
  assert.equal(store.getCard(card.id).agent_state, 'starting');
  await settle();
  assert.deepEqual(fake.issues.get(n).labels.map((l) => l.name), [LABELS.in_progress]);

  store.moveCard(card.id, 'review');
  await settle();
  assert.deepEqual(fake.issues.get(n).labels.map((l) => l.name), [LABELS.review]);

  store.moveCard(card.id, 'done');
  await settle();
  assert.equal(fake.issues.get(n).state, 'CLOSED');
  assert.deepEqual(fake.issues.get(n).labels, []);

  store.moveCard(card.id, 'backlog');
  await settle();
  assert.equal(fake.issues.get(n).state, 'OPEN');

  // A new card (from the board or an agent's add_card) becomes an issue.
  const added = store.addCard({ project_id: project.id, title: 'Follow-up' });
  await settle();
  assert.ok(store.getCard(added.id).gh_issue);

  // Deleting a card closes its issue as not planned.
  store.deleteCard(added.id);
  await settle();
  const closeCall = fake.calls.at(-1);
  assert.deepEqual(closeCall.slice(0, 2), ['issue', 'close']);
  assert.ok(closeCall.includes('not planned'));
});

test('changes on GitHub reach the board on the next pull', async () => {
  const { store, project, fake, sync } = setup();
  const n = fake.add('Search');
  await sync.connect(project.id);
  const card = store.cardForIssue(project.id, n);
  const pushes = fake.calls.length;

  fake.issues.get(n).labels = [{ name: LABELS.in_progress }];
  fake.issues.get(n).title = 'Search v2';
  await sync.syncNow(project.id);
  assert.equal(store.getCard(card.id).col, 'in_progress');
  assert.equal(store.getCard(card.id).agent_state, 'starting', 'labelled on GitHub: ready to start');
  assert.equal(store.getCard(card.id).title, 'Search v2');
  assert.ok(!fake.calls.slice(pushes).some((c) => c[1] === 'edit'), 'pulled changes are not pushed back');

  fake.issues.get(n).state = 'CLOSED';
  await sync.syncNow(project.id);
  assert.equal(store.getCard(card.id).col, 'done');

  const m = fake.add('Brand new');
  await sync.syncNow(project.id);
  assert.equal(store.cardForIssue(project.id, m).col, 'backlog');
});

test('a failed push is kept, retried, and not undone by pulls', async () => {
  const { store, project, fake, sync, settle } = setup();
  const n = fake.add('Flaky');
  await sync.connect(project.id);
  const card = store.cardForIssue(project.id, n);
  // GitHub is unreachable for edits: the move cannot be pushed.
  const realGh = fake.gh;
  sync.gh = async (args) => { if (args[0] === 'issue' && args[1] === 'edit') throw new Error('network down'); return realGh(args); };
  store.moveCard(card.id, 'review');
  await settle();
  assert.match(sync.status(project.id).push_error, /network down/);
  assert.equal(sync.status(project.id).pending, 1);
  // Pulls still see the old labels, but leave the card where the user put it.
  await sync.syncNow(project.id);
  assert.equal(sync.status(project.id).error, null);
  assert.equal(store.getCard(card.id).col, 'review');
  // The retry waits for its time...
  await sync.flush(project.id);
  assert.equal(sync.status(project.id).pending, 1);
  // ...and once GitHub is back (or the user presses Sync), the change goes through.
  sync.gh = realGh;
  await sync.syncNow(project.id);
  await settle();
  assert.equal(sync.status(project.id).pending, 0);
  assert.equal(sync.status(project.id).push_error, null);
  assert.deepEqual(fake.issues.get(n).labels.map((l) => l.name), [LABELS.review]);
  assert.equal(store.getCard(card.id).col, 'review');
});

test('pending pushes survive a daemon restart', async () => {
  const { store, project, fake, sync, settle } = setup();
  const n = fake.add('Survivor');
  await sync.connect(project.id);
  const card = store.cardForIssue(project.id, n);
  sync.gh = async () => { throw new Error('offline'); };
  store.moveCard(card.id, 'in_progress');
  await settle();
  sync.stop();
  // A new sync over the same store (as after a restart) sends it.
  const again = new GitHubSync(store, { gh: fake.gh });
  await again.flush(project.id, { force: true });
  assert.deepEqual(fake.issues.get(n).labels.map((l) => l.name), [LABELS.in_progress]);
  assert.equal(again.status(project.id).pending, 0);
});

test('a change that keeps failing is given up after its last try', async () => {
  const { store, project, fake, sync, settle } = setup();
  const n = fake.add('Doomed');
  await sync.connect(project.id);
  const card = store.cardForIssue(project.id, n);
  sync.gh = async () => { throw new Error('gone'); };
  store.moveCard(card.id, 'review');
  await settle();
  for (let i = 0; i < 12; i++) await sync.flush(project.id, { force: true });
  assert.equal(sync.status(project.id).pending, 0);
  assert.match(sync.status(project.id).push_error, /Gave up/);
});

test('projects without GitHub are left alone', async () => {
  const { store, project, fake } = setup();
  store.addCard({ project_id: project.id, title: 'Plain' });
  store.moveCard(store.listCards(project.id)[0].id, 'review');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fake.calls.length, 0);
});

test('open pull requests show in Review', async () => {
  const { store, project, fake, sync, settle } = setup();
  const linkedIssue = fake.add('Checkout');
  const branchIssue = fake.add('Invoices');
  await sync.connect(project.id);
  const byIssue = store.cardForIssue(project.id, linkedIssue);
  const byBranch = store.cardForIssue(project.id, branchIssue);
  store.moveCard(byBranch.id, 'in_progress');
  await settle();

  // A PR that closes an issue, one from a card's worktree branch, and one with no card.
  const pr1 = fake.addPr('Checkout flow', { closes: [linkedIssue] });
  const pr2 = fake.addPr('Invoices', { branch: `worktree-card-${byBranch.id}` });
  const pr3 = fake.addPr('Bump deps', { draft: true });
  await sync.syncNow(project.id);
  await settle();

  for (const [card, pr] of [[byIssue, pr1], [byBranch, pr2]]) {
    const c = store.getCard(card.id);
    assert.equal(c.col, 'review');
    assert.equal(c.gh_pr, pr);
    assert.deepEqual(fake.issues.get(c.gh_issue).labels.map((l) => l.name), [LABELS.review], 'issue labelled for review');
  }
  const solo = store.cardForPr(project.id, pr3);
  assert.equal(solo.col, 'review');
  assert.equal(solo.gh_issue, null, 'a PR-only card does not create an issue');
  assert.equal(solo.gh_pr_draft, 1);
  assert.equal(solo.gh_pr_status, 'draft');
  assert.equal(store.getCard(byIssue.id).gh_pr_status, 'ready');
  assert.equal(store.getCard(solo.id).gh_pr_url, `https://github.com/acme/widgets/pull/${pr3}`);

  // Moving a linked card back is respected: the PR only moves it the first time.
  store.moveCard(byIssue.id, 'in_progress');
  await settle();
  await sync.syncNow(project.id);
  assert.equal(store.getCard(byIssue.id).col, 'in_progress');

  // Moving a PR-only card changes nothing on GitHub; merging its PR makes it Done.
  const before = fake.calls.length;
  store.moveCard(solo.id, 'in_progress');
  await settle();
  assert.ok(!fake.calls.slice(before).some((c) => c[0] === 'issue'), 'no issue calls for PR-only cards');
  fake.prs.get(pr3).state = 'MERGED';
  await sync.syncNow(project.id);
  assert.equal(store.getCard(solo.id).col, 'done');
  assert.equal(store.listCards(project.id).filter((c) => c.gh_pr === pr3).length, 1, 'no duplicate card');
});

test('PR status says whether it is ready for review', () => {
  const ok = { conclusion: 'SUCCESS', status: 'COMPLETED' };
  assert.equal(prStatus({ isDraft: true }), 'draft');
  assert.equal(prStatus({ mergeable: 'CONFLICTING', statusCheckRollup: [ok] }), 'conflicts');
  assert.equal(prStatus({ statusCheckRollup: [ok, { conclusion: 'FAILURE', status: 'COMPLETED' }] }), 'checks_failing');
  assert.equal(prStatus({ statusCheckRollup: [{ state: 'ERROR' }] }), 'checks_failing');
  assert.equal(prStatus({ reviewDecision: 'CHANGES_REQUESTED', statusCheckRollup: [ok] }), 'changes_requested');
  assert.equal(prStatus({ statusCheckRollup: [ok, { conclusion: '', status: 'IN_PROGRESS' }] }), 'checks_running');
  assert.equal(prStatus({ reviewDecision: 'APPROVED', statusCheckRollup: [ok] }), 'approved');
  assert.equal(prStatus({ reviewDecision: 'REVIEW_REQUIRED', mergeable: 'MERGEABLE', statusCheckRollup: [ok] }), 'ready');
  assert.equal(prStatus({ reviewDecision: '', statusCheckRollup: [] }), 'ready');
});

test('merge order: newest first, each PR right after the PR it is stacked on', () => {
  const pr = (number, status, o = {}) => ({ number, status, head: `b${number}`, base: 'main', updated_at: `2026-01-${String(number).padStart(2, '0')}`, ...o });
  const order = mergeOrder([
    pr(1, 'approved'),
    pr(2, 'checks_failing', { base: 'b5' }), // stacked on #5
    pr(3, 'ready'),
    pr(4, 'draft'),
    pr(5, 'ready', { updated_at: '2025-06-01' }), // old, but #2 needs it
    pr(6, 'conflicts'),
    pr(7, 'ready', { base: 'b8' }),          // #7 and #8 stacked on each other: broken where found
    pr(8, 'ready', { base: 'b7' }),
  ]);
  // Newest is #8 (its cycle partner #7 first), then #6, #3, then #5 pulled in just before #2, then #1.
  assert.deepEqual(order.map((p) => p.number), [7, 8, 6, 3, 5, 2, 1]);
  assert.equal(order.find((p) => p.number === 2).after, 5);
  assert.equal(order.find((p) => p.number === 6).after, null);
  assert.ok(!order.some((p) => p.number === 4), 'drafts left out');
});

test('a PR from a fork named main is not the base of every PR into main', async () => {
  const { project, fake, sync } = setup();
  await sync.connect(project.id);
  fake.addPr('Outside contribution', { branch: 'main', fork: true });
  fake.addPr('Our fix', { branch: 'fix' });
  await sync.syncNow(project.id);
  const order = sync.status(project.id).merge_order;
  assert.deepEqual(order.map((p) => [p.title, p.after]).sort(), [['Our fix', null], ['Outside contribution', null]]);
});

test('a pull records the merge order', async () => {
  const { project, fake, sync } = setup();
  await sync.connect(project.id);
  fake.addPr('Second', { branch: 'top' });
  fake.prs.get(fake.addPr('Base', { branch: 'base' })).headRefName = 'base';
  fake.prs.get(1).baseRefName = 'base';
  fake.addPr('Draft', { draft: true });
  await sync.syncNow(project.id);
  const info = sync.status(project.id);
  assert.deepEqual(info.merge_order.map((p) => p.title), ['Base', 'Second']);
  assert.equal(info.merge_order[1].after, 2);
  assert.equal(info.drafts, 1);
});

test('a PR ready for review needs the user', async () => {
  const { store, project, fake, sync, settle } = setup();
  await sync.connect(project.id);
  const n = fake.addPr('Feature');
  const pr = fake.prs.get(n);
  pr.statusCheckRollup = [{ status: 'IN_PROGRESS', conclusion: '' }];
  await sync.syncNow(project.id);
  const snap = () => store.snapshot().find((p) => p.id === project.id);
  assert.equal(snap().counts.needs, 0, 'checks still running');

  pr.statusCheckRollup = [{ status: 'COMPLETED', conclusion: 'SUCCESS' }];
  await sync.syncNow(project.id);
  assert.equal(snap().counts.prs_ready, 1);
  assert.equal(snap().counts.needs, 1);
  assert.equal(snap().state, 'needs_input');

  pr.reviewDecision = 'APPROVED';
  await sync.syncNow(project.id);
  assert.equal(snap().counts.needs, 0, 'approved: no longer waiting for a review');

  pr.reviewDecision = 'REVIEW_REQUIRED';
  await sync.syncNow(project.id);
  assert.equal(snap().counts.needs, 1);
  store.moveCard(store.cardForPr(project.id, n).id, 'backlog');
  await settle();
  assert.equal(snap().counts.needs, 0, 'dragged out of Review: ignored');
});

test('dependsOn reads PR references from dependency lines only', () => {
  const body = 'Needs acme/studio#101 (`POST /v1/widgets`).\nDocs links: acme/docs#301.\nShow the widget after sign-up (#300).\nBlocked by #12 and Acme/Studio#5';
  assert.deepEqual(dependsOn(body, 'acme/portal').sort(), ['acme/studio#5', 'acme/studio#101', 'acme/portal#12', 'acme/portal#300'].sort());
  assert.deepEqual(dependsOn('Depends on acme/studio#101 and acme/portal#201.', 'acme/docs'), ['acme/studio#101', 'acme/portal#201']);
  assert.deepEqual(dependsOn('', 'a/b'), []);
  assert.deepEqual(dependsOn('See acme/studio#101 for context.', 'a/b'), []);
  // Only the sentence with the dependency word, and only after it (a typical cross-repo description).
  assert.deepEqual(dependsOn('Needs acme/studio#101 (`POST /v1/widgets`). Docs links: acme/docs#301.', 'acme/portal'), ['acme/studio#101']);
  assert.deepEqual(dependsOn('Unlike acme/x#1, this needs acme/x#2.', 'acme/y'), ['acme/x#2']);
});

test('combinedMergeOrder: newest work first, with what it depends on in other repos just before it', () => {
  const pr = (number, status, updated_at, depends_on = [], after = null) => ({ number, status, updated_at, depends_on, after });
  const order = combinedMergeOrder([
    { repo: 'acme/studio', order: [pr(101, 'ready', '2026-12-01T00:00:00Z'), pr(102, 'checks_failing', '2026-12-05T00:00:00Z')] },
    { repo: 'acme/portal', order: [pr(201, 'approved', '2026-12-09T00:00:00Z', ['acme/studio#101']), pr(202, 'approved', '2026-03-23T00:00:00Z')] },
    // Docs is the newest and depends on both; it also names an issue (#300) and a closed PR, which are ignored.
    { repo: 'acme/docs', order: [pr(301, 'ready', '2026-12-10T00:00:00Z', ['acme/studio#101', 'acme/portal#201', 'acme/studio#300'])] }
  ]);
  const keys = order.map((p) => p.key);
  // The newest PR's chain first (studio#101 before portal#201 before docs#301), then #102, then the old #202.
  assert.deepEqual(keys, ['acme/studio#101', 'acme/portal#201', 'acme/docs#301', 'acme/studio#102', 'acme/portal#202']);
  assert.deepEqual(order.find((p) => p.key === 'acme/docs#301').after.sort(), ['acme/portal#201', 'acme/studio#101']);
  assert.equal(order.find((p) => p.key === 'acme/portal#201').repo, 'acme/portal');
});

test('combinedMergeOrder keeps stacked PRs after their base and survives a cycle', () => {
  const order = combinedMergeOrder([{ repo: 'a/b', order: [
    { number: 2, status: 'approved', updated_at: '4', depends_on: [], after: 1 },
    { number: 1, status: 'ready', updated_at: '1', depends_on: [], after: null },
    { number: 3, status: 'ready', updated_at: '2', depends_on: ['a/b#4'], after: null },
    { number: 4, status: 'ready', updated_at: '3', depends_on: ['a/b#3'], after: null }
  ] }]);
  // #2 is newest but stacked on #1; then #4, whose cycle partner #3 comes first.
  assert.deepEqual(order.map((p) => p.number), [1, 2, 3, 4]);
});

test('withBoardMergeOrders gives a host board one order over its shown repos', () => {
  const proj = (id, github, shown_on, nums) => ({ id, github, shown_on, github_sync: { merge_order: nums.map((n) => ({ number: n, status: 'ready', created_at: String(n), depends_on: [] })) } });
  const { projects, merge_order_all } = withBoardMergeOrders([proj('studio', 'acme/studio', null, [250]), proj('portal', 'acme/portal', 'studio', [201]), proj('edge', 'x/edge', null, [31])]);
  const by = Object.fromEntries(projects.map((p) => [p.id, p]));
  assert.deepEqual(by.studio.board_merge_order.map((p) => p.key), ['acme/studio#250', 'acme/portal#201'], 'newest first');
  assert.equal(by.portal.board_merge_order, null);
  assert.deepEqual(by.edge.board_merge_order.map((p) => p.key), ['x/edge#31']);
  assert.equal(merge_order_all.length, 3);
});

test('PRs behind their base branch need a branch update, not a review', async () => {
  assert.equal(prStatus({ behindBy: 3, statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }] }), 'behind');
  assert.equal(prStatus({ mergeStateStatus: 'BEHIND' }), 'behind');
  assert.equal(prStatus({ behindBy: 3, statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }), 'checks_failing', 'failing checks first');
  assert.equal(prStatus({ behindBy: 0 }), 'ready');

  const { store, project, fake, sync } = setup();
  await sync.connect(project.id);
  const up = fake.addPr('Up to date');
  const old = fake.addPr('Behind');
  fake.behindBy.set(`head${old}`, 4);
  await sync.syncNow(project.id);
  assert.equal(store.cardForPr(project.id, up).gh_pr_status, 'ready');
  const card = store.cardForPr(project.id, old);
  assert.equal(card.gh_pr_status, 'behind');
  assert.equal(card.gh_pr_behind, 4);
  const snap = store.snapshot().find((p) => p.id === project.id);
  assert.equal(snap.counts.prs_ready, 1, 'a PR needing a branch update is not ready for review');
  assert.deepEqual(sync.status(project.id).merge_order.map((p) => p.status).sort(), ['behind', 'ready'], 'both listed; status does not set the order');

  // Cached: a second pull with nothing new makes no compare calls.
  const before = fake.calls.filter((c) => c[0] === 'api' && /compare/.test(c[1])).length;
  await sync.syncNow(project.id);
  assert.equal(fake.calls.filter((c) => c[0] === 'api' && /compare/.test(c[1])).length, before);

  // After "Update branch" the head moves and the PR is up to date again.
  fake.prs.get(old).headRefOid = 'updated';
  await sync.syncNow(project.id);
  assert.equal(store.cardForPr(project.id, old).gh_pr_status, 'ready');
});

test('merge order follows the last commit, not the last update', async () => {
  const { project, fake, sync } = setup();
  await sync.connect(project.id);
  const a = fake.addPr('Commented on today, last commit long ago');
  const b = fake.addPr('Pushed to yesterday');
  fake.prs.get(a).updatedAt = '2026-12-10T12:00:00Z';
  fake.prs.get(b).updatedAt = '2026-12-09T09:00:00Z';
  fake.commitDates.set(`head${a}`, '2026-10-01T00:00:00Z');
  fake.commitDates.set(`head${b}`, '2026-12-09T09:00:00Z');
  await sync.syncNow(project.id);
  const order = sync.status(project.id).merge_order;
  assert.deepEqual(order.map((p) => p.number), [b, a]);
  assert.equal(order[0].last_commit_at, '2026-12-09T09:00:00Z');

  // Commit dates are looked up once per commit.
  const lookups = () => fake.calls.filter((c) => c[0] === 'api' && /\/commits\//.test(c[1])).length;
  const before = lookups();
  await sync.syncNow(project.id);
  assert.equal(lookups(), before);

  // A failed lookup falls back to the last update.
  const c = fake.addPr('Unknown commit');
  fake.prs.get(c).updatedAt = '2026-12-11T00:00:00Z';
  await sync.syncNow(project.id);
  assert.equal(sync.status(project.id).merge_order[0].number, c);
});

test('editing a card on the board updates its issue, and a pull cannot undo the edit', async () => {
  const { store, project, fake, sync, settle } = setup();
  const n = fake.add('Old title');
  await sync.connect(project.id, 'acme/widgets');
  const card = store.cardForIssue(project.id, n);
  // The push is queued behind this pull, which still sees the old title.
  sync.syncAll();
  store.updateCard(card.id, { title: 'New title', body: 'Details' });
  await sync.syncNow(project.id).catch(() => {});
  await settle();
  assert.equal(fake.issues.get(n).title, 'New title');
  assert.equal(fake.issues.get(n).body, 'Details');
  assert.equal(store.getCard(card.id).title, 'New title');
  // GitHub edits still come back the other way, without being pushed again.
  const before = fake.calls.length;
  fake.issues.get(n).title = 'Renamed on GitHub';
  await sync.syncNow(project.id);
  assert.equal(store.getCard(card.id).title, 'Renamed on GitHub');
  assert.ok(!fake.calls.slice(before).some((a) => a[1] === 'edit' && a.includes('--title')));
});

test('gh failures are reported as 502, bad input as 400', async () => {
  const { project, sync } = setup();
  await assert.rejects(sync.connect(project.id, 'not a repo'), (e) => e.status === 400);
  sync.gh = async () => { throw Object.assign(new Error('gh: not logged in'), { status: 502 }); };
  await assert.rejects(sync.connect(project.id, 'acme/widgets'), (e) => e.status === 502);
});

test('an open PR that a list misses is not closed, and a card closed that way comes back', async () => {
  const { store, project, fake, sync } = setup();
  await sync.connect(project.id);
  const pr = fake.addPr('Bump deps');
  await sync.syncNow(project.id);
  const card = store.cardForPr(project.id, pr);
  assert.equal(card.col, 'review');

  // The list leaves out an open PR: the card stays, because the PR itself says it is open.
  fake.repo.listMisses = new Set([pr]);
  await sync.syncNow(project.id);
  assert.equal(store.getCard(card.id).col, 'review');
  assert.notEqual(store.getCard(card.id).gh_pr_status, 'closed');

  // If GitHub cannot be asked, nothing is closed on a guess.
  fake.repo.viewFails = true;
  await sync.syncNow(project.id);
  assert.equal(store.getCard(card.id).col, 'review');
  fake.repo.listMisses = new Set();
  fake.repo.viewFails = false;

  // A card an earlier sync closed while its PR was open goes back to Review.
  store.updateCard(card.id, { gh_pr_status: 'closed' });
  store.moveCard(card.id, 'done', { source: 'github' });
  await sync.syncNow(project.id);
  assert.equal(store.getCard(card.id).col, 'review');
  assert.equal(store.getCard(card.id).gh_pr_status, 'ready');

  // Merged for real: done, once.
  fake.prs.get(pr).state = 'MERGED';
  await sync.syncNow(project.id);
  assert.equal(store.getCard(card.id).col, 'done');
  assert.equal(store.getCard(card.id).gh_pr_status, 'closed');
});
