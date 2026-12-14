// Drives a project's board from GitHub issues, through the gh CLI (so it uses the user's own gh login).
//
// Mapping: an open issue is a card. Its column comes from labels: cockpit:in-progress or cockpit:review,
// otherwise Backlog. A closed issue is Done. Board moves (by the user or an agent) change labels and
// close or reopen the issue; new cards create issues; deleting a card closes its issue as not planned.
// GitHub wins: every pull sets each card's column from its issue.
//
// Open pull requests show in Review. A PR is linked to a card when it closes the card's issue or comes from the
// card's worktree branch (worktree-card-<id>); the card moves to Review the first time it is linked (and its issue
// gets the cockpit:review label). A PR with no card gets a card of its own in Review, which moves to Done when
// the PR is merged or closed. PR-only cards never create issues.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { BadRequest } from './store.js';

export const LABELS = { in_progress: 'cockpit:in-progress', review: 'cockpit:review' };
const MAX_ATTEMPTS = 10; // about 2½ hours of retries
const LABEL_INFO = {
  'cockpit:in-progress': { color: '1f6feb', description: 'Cockpit: an agent is working on this' },
  'cockpit:review': { color: '2da44e', description: 'Cockpit: ready for review' }
};

// The daemon runs as a login item with a short PATH, so look for gh where Homebrew and installers put it.
function findGh() {
  const candidates = [process.env.COCKPIT_GH, '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'].filter(Boolean);
  return candidates.find((c) => fs.existsSync(c)) || 'gh';
}

export function ghRunner(bin = findGh()) {
  return (args, { cwd } = {}) => new Promise((resolve, reject) => {
    execFile(bin, args, { cwd, maxBuffer: 32 * 1024 * 1024, timeout: 60000, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } },
      (err, out, errOut) => (err ? reject(Object.assign(new Error(String(errOut || err.message).trim()), { status: 502 })) : resolve(String(out))));
  });
}

export function colFromIssue(issue) {
  if (String(issue.state).toUpperCase() === 'CLOSED') return 'done';
  const names = (issue.labels || []).map((l) => l.name);
  if (names.includes(LABELS.review)) return 'review';
  if (names.includes(LABELS.in_progress)) return 'in_progress';
  return 'backlog';
}

// One status per PR, most blocking first. 'ready' means it is waiting for a reviewer: checks pass, no conflicts,
// branch up to date. 'behind' means its branch is missing commits from the base branch (pr.behindBy > 0).
const FAILED = ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'];
export function prStatus(pr) {
  if (pr.isDraft) return 'draft';
  if (pr.mergeable === 'CONFLICTING') return 'conflicts';
  const checks = pr.statusCheckRollup || [];
  if (checks.some((c) => FAILED.includes(c.conclusion) || FAILED.includes(c.state))) return 'checks_failing';
  if (pr.mergeStateStatus === 'BEHIND' || pr.behindBy > 0) return 'behind';
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return 'changes_requested';
  if (checks.some((c) => (c.status && c.status !== 'COMPLETED') || c.state === 'PENDING' || c.state === 'EXPECTED')) return 'checks_running';
  if (pr.reviewDecision === 'APPROVED') return 'approved';
  return 'ready';
}

// Merge order: newest first (by the PR's last commit), with each PR's dependencies pulled in just before it,
// deepest first. So the top of the list is what to merge first to land the latest work, and a chain of dependent
// PRs stays together. Status does not affect the order; it is shown beside each PR. A dependency cycle is broken
// where it is found.
const when = (p) => String(p.last_commit_at || p.updated_at || p.created_at || '');
const newer = (a, b) => when(b).localeCompare(when(a)) || (b.number || 0) - (a.number || 0) || String(a.key || '').localeCompare(String(b.key || ''));
function latestWithDependencies(nodes, id, parentsOf) {
  const byId = new Map(nodes.map((n) => [id(n), n]));
  const placed = new Set(), visiting = new Set(), out = [];
  const visit = (n) => {
    const k = id(n);
    if (placed.has(k) || visiting.has(k)) return;
    visiting.add(k);
    for (const dep of parentsOf(n).map((d) => byId.get(d)).filter(Boolean).sort(newer)) visit(dep);
    visiting.delete(k);
    placed.add(k);
    out.push(n);
  };
  for (const n of [...nodes].sort(newer)) visit(n);
  return out;
}

// One repo's merge order. Drafts are left out. A PR whose base branch is another open PR's branch (a stacked PR)
// comes after that PR; `after` is that PR's number. A PR from a fork is never a base: its branch lives in the fork,
// so one opened from a fork's main must not look like the PR that everything into main is stacked on.
export function mergeOrder(prs) {
  const open = prs.filter((p) => p.status !== 'draft' && p.status !== 'closed');
  const byHead = new Map(open.filter((p) => !p.fork).map((p) => [p.head, p]));
  const parent = new Map();
  for (const p of open) { const par = byHead.get(p.base); if (par && par.number !== p.number) parent.set(p.number, par.number); }
  return latestWithDependencies(open, (p) => p.number, (p) => (parent.has(p.number) ? [parent.get(p.number)] : []))
    .map((p) => ({ ...p, after: parent.get(p.number) ?? null }));
}

// PRs this PR says it needs first, from its description: "Needs acme/api#97", "Depends on owner/repo#12 and #40",
// "Blocked by #7", "After #3". Same-repo "#N" is read as this repo. Only references after one of those words, in the
// same sentence, count ("Needs a#1. Docs: b#2." depends on a#1 only). Later only open PRs are kept, so an issue named
// that way ("after the form (#300)") is ignored.
const DEPENDS = /\b(depends on|depend on|needs|requires|blocked by|after|builds on|stacked on)\b/gi;
export function dependsOn(body, repo) {
  const out = new Set();
  // Sentences end at a full stop followed by a space or the end, or at a line break; "owner/repo#N." still parses.
  for (const sentence of String(body || '').split(/\n|\.(?=\s|$)/)) {
    const hit = [...sentence.matchAll(DEPENDS)][0];
    if (!hit) continue;
    for (const m of sentence.slice(hit.index).matchAll(/(?:\b([\w.-]+\/[\w.-]+))?#(\d+)\b/g)) out.add(`${(m[1] || repo).toLowerCase()}#${m[2]}`);
  }
  return [...out];
}

// One merge order across several repos (the repos on one board). Each entry is a PR from some repo's merge_order,
// carrying repo and depends_on. A PR comes after its stacked base and after every open PR it depends on, in any of
// these repos; otherwise newest first, as in mergeOrder. `after` lists the keys ("owner/repo#N") it waits for.
export function combinedMergeOrder(lists) {
  const key = (repo, n) => `${String(repo).toLowerCase()}#${n}`;
  const open = lists.flatMap(({ repo, order }) => (order || []).map((p) => ({ ...p, repo, key: key(repo, p.number) })));
  const byKey = new Map(open.map((p) => [p.key, p]));
  const parents = new Map(open.map((p) => {
    const deps = new Set((p.depends_on || []).filter((k) => byKey.has(k) && k !== p.key));
    if (p.after) deps.add(key(p.repo, p.after)); // stacked PR in the same repo
    return [p.key, [...deps].filter((k) => byKey.has(k))];
  }));
  return latestWithDependencies(open, (p) => p.key, (p) => parents.get(p.key)).map((p) => ({ ...p, after: parents.get(p.key) }));
}

// Adds board_merge_order to each project: one order over its own repo and the repos shown on its board.
// projects are snapshot entries with github and github_sync. Also returns the order across every repo.
export function withBoardMergeOrders(projects) {
  const list = (x) => ({ repo: x.github, order: (x.github_sync && x.github_sync.merge_order) || [] });
  const out = projects.map((p) => {
    if (p.shown_on) return { ...p, board_merge_order: null };
    const board = [p, ...projects.filter((x) => x.shown_on === p.id)].filter((x) => x.github);
    return { ...p, board_merge_order: board.length ? combinedMergeOrder(board.map(list)) : null };
  });
  return { projects: out, merge_order_all: combinedMergeOrder(projects.filter((x) => x.github).map(list)) };
}

export class GitHubSync {
  constructor(store, { gh = ghRunner(), interval = 60000 } = {}) {
    this.store = store;
    this.gh = gh;
    this.interval = interval;
    this.queues = new Map();   // project id -> tail of its promise chain (pushes and pulls run one at a time)
    this.info = new Map();     // project id -> { synced_at, error }
    this.labelled = new Set(); // repos whose labels exist
    this.issuesOn = new Map(); // repo -> whether it has Issues switched on (a repo can track PRs without them)
    this.commitDates = new Map(); // "<repo>:<sha>" -> committer date of that commit (never changes)
    this.behind = new Map();   // "<base sha>..<head sha>" -> commits the PR branch is behind its base
    store.onCardEvent((ev) => this.onCardEvent(ev));
  }

  start() {
    this.syncAll();
    this.timer = setInterval(() => this.syncAll(), this.interval);
    this.timer.unref?.();
  }
  stop() { clearInterval(this.timer); }

  status(projectId) { return this.info.get(projectId) || null; }

  // Runs fn after everything already queued for this project. Errors are recorded, not thrown, unless rethrow.
  // Pushes (track false) report their own errors, so they neither set nor clear the pull's.
  enqueue(projectId, fn, { rethrow = false, track = true } = {}) {
    const run = (this.queues.get(projectId) || Promise.resolve()).then(fn);
    const settled = track
      ? run.then(() => this.setInfo(projectId, { error: null }), (e) => this.setInfo(projectId, { error: String(e.message || e) }))
      : run.catch(() => {});
    this.queues.set(projectId, settled);
    return rethrow ? run : settled;
  }

  setInfo(projectId, fields) {
    const cur = this.info.get(projectId) || { synced_at: null, error: null, pending: 0, push_error: null };
    const next = { ...cur, ...fields };
    this.info.set(projectId, next);
    if (cur.error !== next.error || cur.synced_at !== next.synced_at || cur.pending !== next.pending || cur.push_error !== next.push_error) this.store.changed('projects');
  }

  // Each sync first sends any changes waiting for GitHub that are due, then pulls.
  syncAll() {
    for (const p of this.store.listProjects()) if (p.github) { this.flushSoon(p.id); this.enqueue(p.id, () => this.pull(p.id)); }
  }
  syncNow(projectId) {
    this.flushSoon(projectId, { force: true });
    return this.enqueue(projectId, () => this.pull(projectId), { rethrow: true });
  }

  async detectRepo(dir) {
    const out = await this.gh(['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { cwd: dir });
    const repo = out.trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new BadRequest(`Could not work out the GitHub repo for ${dir}`);
    return repo;
  }

  // Turns GitHub mode on: makes the labels, pulls open issues, and creates issues for local cards not on GitHub yet.
  connect(projectId, repo) {
    return this.enqueue(projectId, async () => {
      const p = this.store.getProject(projectId);
      if (!p) throw new BadRequest(`Unknown project ${projectId}`);
      const name = repo || await this.detectRepo(p.path);
      if (!/^[\w.-]+\/[\w.-]+$/.test(name)) throw new BadRequest(`"${name}" is not an owner/repo name`);
      await this.ensureLabels(name);
      this.store.setProjectGithub(projectId, name);
      for (const c of this.store.listCards(projectId)) if (!c.gh_issue && c.col !== 'done') await this.createIssue(c);
      await this.pull(projectId);
      return this.store.getProject(projectId);
    }, { rethrow: true });
  }

  disconnect(projectId) {
    return this.enqueue(projectId, async () => {
      this.store.setProjectGithub(projectId, null);
      this.store.outboxClear(projectId);
      this.info.delete(projectId);
      return this.store.getProject(projectId);
    }, { rethrow: true });
  }

  async ensureLabels(repo) {
    if (this.labelled.has(repo)) return;
    for (const [name, { color, description }] of Object.entries(LABEL_INFO)) {
      await this.gh(['label', 'create', name, '--repo', repo, '--color', color, '--description', description, '--force']);
    }
    this.labelled.add(repo);
  }

  // Whether the repo has Issues switched on. Forks often have them off; such a repo still syncs its PRs and merge
  // order, and its cards stay local. If GitHub cannot be asked, assume Issues are on, as before.
  async hasIssues(repo) {
    if (!this.issuesOn.has(repo)) {
      let on = true;
      try { on = (await this.gh(['api', `repos/${repo}`, '-q', '.has_issues'])).trim() !== 'false'; } catch { return true; }
      this.issuesOn.set(repo, on);
    }
    return this.issuesOn.get(repo);
  }

  async pull(projectId) {
    const p = this.store.getProject(projectId);
    if (!p?.github) return;
    const repo = p.github;
    if (await this.hasIssues(repo)) await this.pullIssues(projectId, repo);
    await this.pullPrs(projectId, repo);
    this.setInfo(projectId, { synced_at: new Date().toISOString() });
  }

  async pullIssues(projectId, repo) {
    const open = JSON.parse(await this.gh(['issue', 'list', '--repo', repo, '--state', 'open', '--limit', '500', '--json', 'number,title,body,state,labels,url']));
    const openNums = new Set(open.map((i) => i.number));
    for (const issue of open) this.applyIssue(projectId, issue);
    // Linked cards whose issue is no longer open were closed (or deleted or moved) on GitHub.
    for (const c of this.store.listCards(projectId)) {
      if (!c.gh_issue || openNums.has(c.gh_issue) || c.col === 'done' || this.store.outboxHas(c.id)) continue;
      let issue = null;
      try { issue = JSON.parse(await this.gh(['issue', 'view', String(c.gh_issue), '--repo', repo, '--json', 'number,title,body,state,labels,url'])); } catch {}
      if (issue) this.applyIssue(projectId, issue);
      else this.store.moveCard(c.id, 'done', { source: 'github' });
    }
  }

  async pullPrs(projectId, repo) {
    const prs = JSON.parse(await this.gh(['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '100', '--json', 'number,title,body,url,headRefName,headRefOid,baseRefName,isCrossRepository,createdAt,updatedAt,author,isDraft,closingIssuesReferences,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup']));
    await this.measureBehind(repo, prs);
    await this.lastCommitDates(repo, prs);
    const openPrs = new Set(prs.map((pr) => pr.number));
    const summary = prs.map((pr) => ({
      number: pr.number, title: String(pr.title || '').slice(0, 300), url: pr.url, head: pr.headRefName, base: pr.baseRefName, fork: !!pr.isCrossRepository,
      created_at: pr.createdAt, updated_at: pr.updatedAt || pr.createdAt, last_commit_at: pr.lastCommitAt || null, author: pr.author?.login || '', status: prStatus(pr), behind_by: pr.behindBy ?? null, depends_on: dependsOn(pr.body, repo)
    }));
    this.setInfo(projectId, { merge_order: mergeOrder(summary), drafts: summary.filter((p) => p.status === 'draft').length });
    for (const pr of prs) this.applyPr(projectId, pr);
    // PR-only cards whose PR was merged or closed are done. Linked cards follow their issue instead.
    for (const c of this.store.listCards(projectId)) {
      if (!c.gh_pr || openPrs.has(c.gh_pr) || c.gh_pr_status === 'closed') continue;
      // A PR missing from the list is not proof it closed (the list has missed open PRs): ask for it directly.
      if (await this.prIsOpen(repo, c.gh_pr)) continue;
      this.store.updateCard(c.id, { gh_pr_status: 'closed' });
      if (!c.gh_issue && c.col !== 'done') this.store.moveCard(c.id, 'done', { source: 'github' });
    }
  }

  // Whether one PR is still open. If the answer cannot be had, the PR is treated as open, so nothing is closed on a guess.
  async prIsOpen(repo, number) {
    try {
      return JSON.parse(await this.gh(['pr', 'view', String(number), '--repo', repo, '--json', 'state'])).state === 'OPEN';
    } catch {
      return true;
    }
  }

  // Sets pr.lastCommitAt: when the PR's head commit was committed. Drafts are skipped (they are not in the merge
  // order). One call per new head commit; if it fails, ordering falls back to the PR's last update.
  async lastCommitDates(repo, prs) {
    const keep = new Set();
    for (const pr of prs) {
      if (pr.isDraft || !pr.headRefOid) continue;
      const key = `${repo}:${pr.headRefOid}`;
      keep.add(key);
      if (!this.commitDates.has(key)) {
        try { this.commitDates.set(key, (await this.gh(['api', `repos/${repo}/commits/${pr.headRefOid}`, '-q', '.commit.committer.date'])).trim()); } catch { continue; }
      }
      pr.lastCommitAt = this.commitDates.get(key);
    }
    for (const k of this.commitDates.keys()) if (k.startsWith(`${repo}:`) && !keep.has(k)) this.commitDates.delete(k);
  }

  // Sets pr.behindBy: how many commits the PR branch is behind the current tip of its base branch.
  // Drafts and conflicting PRs are skipped. Results are cached until either side gets a new commit.
  async measureBehind(repo, prs) {
    const wanted = prs.filter((pr) => !pr.isDraft && pr.mergeable !== 'CONFLICTING' && pr.headRefOid && pr.baseRefName);
    const tips = new Map();
    for (const base of new Set(wanted.map((pr) => pr.baseRefName))) {
      try { tips.set(base, (await this.gh(['api', `repos/${repo}/branches/${encodeURIComponent(base)}`, '-q', '.commit.sha'])).trim()); } catch {}
    }
    const keep = new Set();
    for (const pr of wanted) {
      const tip = tips.get(pr.baseRefName);
      if (!tip) continue;
      const key = `${repo}:${tip}..${pr.headRefOid}`;
      keep.add(key);
      if (!this.behind.has(key)) {
        try { this.behind.set(key, Number((await this.gh(['api', `repos/${repo}/compare/${tip}...${pr.headRefOid}`, '-q', '.behind_by'])).trim())); } catch { continue; }
      }
      pr.behindBy = this.behind.get(key);
    }
    for (const k of this.behind.keys()) if (k.startsWith(`${repo}:`) && !keep.has(k)) this.behind.delete(k);
  }

  applyPr(projectId, pr) {
    const draft = pr.isDraft ? 1 : 0;
    const status = prStatus(pr);
    const behind = pr.behindBy ?? null;
    const fields = { gh_pr: pr.number, gh_pr_url: pr.url, gh_pr_draft: draft, gh_pr_status: status, gh_pr_behind: behind };
    const known = this.store.cardForPr(projectId, pr.number);
    if (known) {
      // The sync marked this card closed while its PR is open (a list that missed it): bring it back to Review.
      // A card the user moved keeps its column, because only the sync sets the status to closed.
      if (known.gh_pr_status === 'closed' && known.col === 'done' && !known.gh_issue) this.store.moveCard(known.id, 'review', { source: 'github' });
      if (known.gh_pr_url !== pr.url || known.gh_pr_draft !== draft || known.gh_pr_status !== status || known.gh_pr_behind !== behind) this.store.updateCard(known.id, fields);
      if (!known.gh_issue && known.title !== String(pr.title).slice(0, 300)) this.store.updateCard(known.id, { title: String(pr.title).slice(0, 300) }, { source: 'github' });
      return;
    }
    const branch = /^worktree-card-(\d+)$/.exec(pr.headRefName || '');
    let card = branch ? this.store.getCard(Number(branch[1])) : null;
    if (card && card.project_id !== projectId) card = null;
    if (!card) {
      for (const ref of pr.closingIssuesReferences || []) {
        card = this.store.cardForIssue(projectId, ref.number);
        if (card) break;
      }
    }
    if (card) {
      this.store.updateCard(card.id, fields);
      // Source 'pr' (not 'github') so the move is pushed: the issue gets the review label and later pulls agree.
      if (card.col === 'backlog' || card.col === 'in_progress') this.store.moveCard(card.id, 'review', { source: 'pr' });
      return;
    }
    this.store.addCard({ project_id: projectId, title: String(pr.title || '').slice(0, 300), body: String(pr.body || ''), col: 'review', ...fields }, { source: 'github' });
  }

  applyIssue(projectId, issue) {
    const col = colFromIssue(issue);
    const title = String(issue.title || '').slice(0, 300);
    const body = String(issue.body || '');
    const card = this.store.cardForIssue(projectId, issue.number);
    if (!card) {
      if (col !== 'done') this.store.addCard({ project_id: projectId, title, body, col, gh_issue: issue.number, gh_url: issue.url }, { source: 'github' });
      return;
    }
    // A board change not yet on GitHub wins over what GitHub says now.
    if (this.store.outboxHas(card.id)) return;
    const fields = {};
    if (card.title !== title) fields.title = title;
    if (card.body !== body) fields.body = body;
    if (card.gh_url !== issue.url) fields.gh_url = issue.url;
    if (Object.keys(fields).length) this.store.updateCard(card.id, fields, { source: 'github' });
    if (card.col !== col) this.store.moveCard(card.id, col, { source: 'github' });
  }

  async createIssue(card) {
    const p = this.store.getProject(card.project_id);
    if (!(await this.hasIssues(p.github))) return; // nowhere to put it: the card stays local
    const args = ['issue', 'create', '--repo', p.github, '--title', card.title, '--body', card.body || ''];
    if (LABELS[card.col]) args.push('--label', LABELS[card.col]);
    const out = await this.gh(args);
    const m = /\/issues\/(\d+)/.exec(out);
    if (!m) throw Object.assign(new Error(`gh did not return an issue URL: ${out.trim()}`), { status: 502 });
    if (card.col === 'done') await this.gh(['issue', 'close', m[1], '--repo', p.github]);
    this.store.updateCard(card.id, { gh_issue: Number(m[1]), gh_url: out.trim().split('\n').pop() });
  }

  async pushColumn(card, from) {
    const p = this.store.getProject(card.project_id);
    const n = String(card.gh_issue);
    if (from === 'done' && card.col !== 'done') await this.gh(['issue', 'reopen', n, '--repo', p.github]);
    const want = LABELS[card.col];
    if (want) await this.gh(['issue', 'edit', n, '--repo', p.github, '--add-label', want]);
    const drop = Object.values(LABELS).filter((l) => l !== want);
    await this.gh(['issue', 'edit', n, '--repo', p.github, '--remove-label', drop.join(',')]).catch(() => {});
    if (card.col === 'done' && from !== 'done') await this.gh(['issue', 'close', n, '--repo', p.github]);
  }

  // Board changes go to the outbox first, then out to GitHub in order. A failed push stays in the outbox and is
  // retried with a growing delay (1, 2, 4 … 30 minutes), so it is not lost and the next pull cannot undo it.
  onCardEvent({ type, card, from, source }) {
    if (source === 'github') return;
    const p = this.store.getProject(card.project_id);
    if (!p?.github) return;
    if (card.gh_pr && !card.gh_issue) return; // a PR-only card: nothing on GitHub to change
    if (type === 'added') this.store.outboxAdd(p.id, card.id, 'create');
    else if (type === 'moved') this.store.outboxAdd(p.id, card.id, 'column', { col: card.col, from });
    else if (type === 'edited' && card.gh_issue) this.store.outboxAdd(p.id, card.id, 'edit');
    else if (type === 'deleted' && card.gh_issue && card.col !== 'done') this.store.outboxAdd(p.id, card.id, 'close', { issue: card.gh_issue });
    else return;
    this.flushSoon(p.id);
  }

  flushSoon(projectId, { force = false } = {}) { return this.enqueue(projectId, () => this.flush(projectId, { force }), { track: false }); }

  // Sends what is due. A card's changes go in order: when one fails, its later ones wait for the next try.
  // force (Sync on the board) retries everything now. After MAX_ATTEMPTS a change is dropped and reported.
  async flush(projectId, { force = false } = {}) {
    const p = this.store.getProject(projectId);
    if (!p?.github) return;
    const waiting = new Set();
    let pushError = this.info.get(projectId)?.push_error || null;
    for (const row of this.store.outboxList(projectId)) {
      if (waiting.has(row.card_id)) continue;
      if (!force && row.next_at > new Date().toISOString()) { waiting.add(row.card_id); continue; }
      try {
        await this.send(p, row);
        this.store.outboxDone(row.id);
        pushError = null;
      } catch (e) {
        const msg = String(e.message || e);
        if (row.attempts + 1 >= MAX_ATTEMPTS) {
          this.store.outboxDone(row.id);
          pushError = `Gave up sending card ${row.card_id}'s ${row.kind} to GitHub: ${msg}`;
        } else {
          const delay = Math.min(30 * 60000, 60000 * 2 ** row.attempts);
          this.store.outboxRetry(row.id, msg, new Date(Date.now() + delay).toISOString());
          pushError = `Card ${row.card_id} is not on GitHub yet (will retry): ${msg}`;
          waiting.add(row.card_id);
        }
      }
    }
    this.setInfo(projectId, { pending: this.store.outboxList(projectId).length, push_error: pushError });
  }

  async send(p, { kind, card_id, payload }) {
    const c = this.store.getCard(card_id);
    if (kind === 'close') return this.gh(['issue', 'close', String(payload.issue), '--repo', p.github, '--reason', 'not planned']);
    if (!c) return;
    if (kind === 'create' || (kind === 'column' && !c.gh_issue)) return c.gh_issue ? null : this.createIssue(c);
    if (kind === 'column') return this.pushColumn({ ...c, col: payload.col }, payload.from);
    if (kind === 'edit' && c.gh_issue) return this.gh(['issue', 'edit', String(c.gh_issue), '--repo', p.github, '--title', c.title, '--body', c.body || '']);
  }
}
