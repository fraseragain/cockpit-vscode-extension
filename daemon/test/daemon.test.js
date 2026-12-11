import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, cardIdFromPath, isDonePrompt } from '../src/store.js';
import { handleMcp } from '../src/mcp.js';
import { createServer } from '../src/server.js';

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-'));
  return { store: new Store(path.join(dir, 'db.sqlite')), dir };
}

test('worktree paths map to card ids', () => {
  assert.equal(cardIdFromPath('/Users/f/dev/repo/.claude/worktrees/card-14'), 14);
  assert.equal(cardIdFromPath('/Users/f/dev/repo/.claude/worktrees/card-14/src'), 14);
  assert.equal(cardIdFromPath('/Users/f/dev/repo'), null);
  assert.equal(cardIdFromPath('/Users/f/dev/repo/.claude/worktrees/trial-x'), null);
});

test('card lifecycle through hooks', () => {
  const { store, dir } = tmpStore();
  const repo = path.join(dir, 'repo');
  const p = store.addProject({ path: repo });
  const c = store.addCard({ project_id: p.id, title: 'Approval flow' });
  store.moveCard(c.id, 'in_progress');
  assert.equal(store.getCard(c.id).agent_state, 'starting');
  assert.equal(store.getCard(c.id).worktree, `card-${c.id}`);

  // Session starts at the repo root: not linked yet.
  store.handleHook({ hook_event_name: 'SessionStart', session_id: 's1', cwd: repo });
  store.handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: repo });
  assert.equal(store.getCard(c.id).session_id, null);

  // Claude moves into the worktree: now linked and working.
  const wt = path.join(repo, '.claude', 'worktrees', `card-${c.id}`);
  store.handleHook({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: wt, tool_name: 'Edit', tool_input: { file_path: 'src/a.ts' } });
  let card = store.getCard(c.id);
  assert.equal(card.session_id, 's1');
  assert.equal(card.agent_state, 'working');
  assert.match(card.activity, /Edit: src\/a.ts/);

  // Permission prompt marks it as needing the user.
  store.handleHook({ hook_event_name: 'Notification', session_id: 's1', cwd: wt, message: 'Claude needs permission to use Bash' });
  assert.equal(store.getCard(c.id).agent_state, 'needs_input');
  assert.equal(store.snapshot()[0].state, 'needs_input');

  // Stop without a status update asks for one, once.
  const first = store.handleHook({ hook_event_name: 'Stop', session_id: 's1', cwd: wt });
  assert.equal(first.decision, 'block');
  const second = store.handleHook({ hook_event_name: 'Stop', session_id: 's1', cwd: wt, stop_hook_active: true });
  assert.deepEqual(second, {});
  assert.equal(store.getCard(c.id).agent_state, 'needs_input', 'a finished turn waits for the user');

  // A turn with a status update stops cleanly.
  store.handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: wt });
  store.handleHook({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: wt, tool_name: 'mcp__cockpit__update_status', tool_input: { card_id: c.id, goal: 'Ship approvals', doing: ['UI'] } });
  assert.deepEqual(store.handleHook({ hook_event_name: 'Stop', session_id: 's1', cwd: wt }), {});
});

test('spare sessions with no prompt are never asked for status', () => {
  const { store, dir } = tmpStore();
  const repo = path.join(dir, 'repo');
  store.addProject({ path: repo });
  store.handleHook({ hook_event_name: 'SessionStart', session_id: 'spare', cwd: repo });
  assert.deepEqual(store.handleHook({ hook_event_name: 'Stop', session_id: 'spare', cwd: repo }), {});
  assert.equal(store.snapshot()[0].counts.needs, 0, 'a spare session never needs you');
});

test('a plain chat in the repo waiting for the user counts as needing you', () => {
  const { store, dir } = tmpStore();
  const repo = path.join(dir, 'repo');
  store.addProject({ path: repo });
  store.handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 'chat', cwd: repo });
  assert.equal(store.snapshot()[0].counts.needs, 0);
  store.handleHook({ hook_event_name: 'Notification', session_id: 'chat', cwd: repo, message: 'Claude needs your permission to use Bash' });
  assert.equal(store.snapshot()[0].counts.needs, 1);
  assert.equal(store.snapshot()[0].state, 'needs_input');
  store.handleHook({ hook_event_name: 'PreToolUse', session_id: 'chat', cwd: repo, tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.equal(store.snapshot()[0].counts.needs, 0);
  // The turn ends: blocked once for a status update (still working), then stopped: waiting for the user.
  assert.equal(store.handleHook({ hook_event_name: 'Stop', session_id: 'chat', cwd: repo }).decision, 'block');
  assert.equal(store.snapshot()[0].counts.needs, 0);
  store.handleHook({ hook_event_name: 'Stop', session_id: 'chat', cwd: repo, stop_hook_active: true });
  assert.equal(store.snapshot()[0].counts.needs, 1);
  store.handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 'chat', cwd: repo });
  assert.equal(store.snapshot()[0].counts.needs, 0);
  store.handleHook({ hook_event_name: 'Notification', session_id: 'chat', cwd: repo, message: 'Claude is waiting for your input' });
  store.handleHook({ hook_event_name: 'SessionEnd', session_id: 'chat', cwd: repo });
  assert.equal(store.snapshot()[0].counts.needs, 0);
});

test('marking a chat done with /done clears Needs you until the user writes again', () => {
  const { store, dir } = tmpStore();
  const repo = path.join(dir, 'repo');
  store.addProject({ path: repo });
  const needs = () => store.snapshot()[0].counts.needs;
  store.handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 'c', cwd: repo, prompt: 'Fix the build' });
  store.handleHook({ hook_event_name: 'Stop', session_id: 'c', cwd: repo });
  store.handleHook({ hook_event_name: 'Stop', session_id: 'c', cwd: repo, stop_hook_active: true });
  assert.equal(needs(), 1);

  // /done: the command's expanded prompt carries the marker. No status request, and the turn ends idle.
  store.handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 'c', cwd: repo, prompt: '[cockpit:done] The user has marked this chat as done.' });
  assert.equal(needs(), 0);
  assert.deepEqual(store.handleHook({ hook_event_name: 'Stop', session_id: 'c', cwd: repo }), {});
  assert.equal(needs(), 0);
  // Claude Code's idle reminder does not bring it back; a permission prompt would.
  store.handleHook({ hook_event_name: 'Notification', session_id: 'c', cwd: repo, message: 'Claude is waiting for your input' });
  assert.equal(needs(), 0);

  // Writing again makes it a normal chat.
  store.handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 'c', cwd: repo, prompt: 'One more thing' });
  store.handleHook({ hook_event_name: 'Stop', session_id: 'c', cwd: repo, stop_hook_active: true });
  assert.equal(needs(), 1);
});

test('marking a chat done by asking Claude (mark_chat_done tool)', () => {
  const { store, dir } = tmpStore();
  const repo = path.join(dir, 'repo');
  const p = store.addProject({ path: repo });
  const c = store.addCard({ project_id: p.id, title: 'Card' });
  const wt = path.join(repo, '.claude', 'worktrees', `card-${c.id}`);
  store.handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 'k', cwd: wt, prompt: "Thanks, I'm done" });
  store.handleHook({ hook_event_name: 'PreToolUse', session_id: 'k', cwd: wt, tool_name: 'mcp__cockpit__mark_chat_done', tool_input: { card_id: c.id } });
  const res = handleMcp(store, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mark_chat_done', arguments: { card_id: c.id } } });
  assert.equal(res.result.isError, undefined);
  assert.deepEqual(store.handleHook({ hook_event_name: 'Stop', session_id: 'k', cwd: wt }), {}, 'no status request after marking done');
  assert.equal(store.getCard(c.id).agent_state, 'idle');
  assert.equal(store.getCard(c.id).col, 'backlog', 'does not move the card');
  assert.equal(store.snapshot()[0].counts.needs, 0);
  // Another session in the same repo is not affected.
  store.handleHook({ hook_event_name: 'Notification', session_id: 'other', cwd: repo, message: 'Claude needs your permission to use Bash' });
  assert.equal(store.snapshot()[0].counts.needs, 1);
});

test('done prompts', () => {
  assert.ok(isDonePrompt('/done'));
  assert.ok(isDonePrompt('  /done  '));
  assert.ok(isDonePrompt('<command-name>/done</command-name> [cockpit:done] ...'));
  assert.ok(!isDonePrompt('done'));
  assert.ok(!isDonePrompt('is the build done?'));
  assert.ok(!isDonePrompt('/doneness'));
});

test('HTTP API, auth and MCP tools', async () => {
  const { store, dir } = tmpStore();
  const server = createServer(store, { token: 't0ken' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (p, opts = {}) => fetch(base + p, { ...opts, headers: { authorization: 'Bearer t0ken', 'content-type': 'application/json', ...(opts.headers || {}) } });
  try {
    assert.equal((await fetch(base + '/api/state')).status, 401);
    const proj = await (await call('/api/projects', { method: 'POST', body: JSON.stringify({ path: path.join(dir, 'repo2') }) })).json();
    const card = await (await call('/api/cards', { method: 'POST', body: JSON.stringify({ project_id: proj.id, title: 'Pricing page' }) })).json();
    const moved = await (await call(`/api/cards/${card.id}`, { method: 'PATCH', body: JSON.stringify({ col: 'in_progress' }) })).json();
    assert.equal(moved.agent_state, 'starting');
    // The caller's mistakes are 400s; the daemon's own faults are 500s.
    assert.equal((await call(`/api/cards/99999`, { method: 'PATCH', body: JSON.stringify({ title: 'x' }) })).status, 400);
    assert.equal((await call('/api/cards', { method: 'POST', body: JSON.stringify({ project_id: proj.id }) })).status, 400);
    assert.equal((await call('/api/cards', { method: 'POST', body: '{not json' })).status, 400);
    const edited = await (await call(`/api/cards/${card.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Pricing page v2', body: 'More' }) })).json();
    assert.equal(edited.title, 'Pricing page v2');
    const realSnapshot = store.snapshot;
    store.snapshot = () => { throw new Error('boom'); };
    const errLog = console.error; console.error = () => {};
    try { assert.equal((await call('/api/state')).status, 500); } finally { store.snapshot = realSnapshot; console.error = errLog; }

    const init = await (await call('/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) })).json();
    assert.equal(init.result.serverInfo.name, 'cockpit');
    assert.equal((await call('/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).status, 202);
    const tools = await (await call('/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) })).json();
    assert.ok(tools.result.tools.some((t) => t.name === 'update_status'));
    const upd = await (await call('/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'update_status', arguments: { card_id: card.id, goal: 'New pricing', doing: ['Comparison table'], next: ['Screens'] } } }) })).json();
    assert.equal(upd.result.isError, undefined);
    const state = await (await call('/api/state')).json();
    assert.equal(state.projects[0].status.goal, 'New pricing');
    assert.equal(state.projects[0].cards[0].activity, 'Comparison table');
    const bad = await (await call('/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'move_card', arguments: { card_id: 999, column: 'review' } } }) })).json();
    assert.equal(bad.result.isError, true);
  } finally {
    server.close();
  }
});

test('a project can be shown on another project\'s board, one level only', () => {
  const { store, dir } = tmpStore();
  const host = store.addProject({ path: path.join(dir, 'studio') });
  const a = store.addProject({ path: path.join(dir, 'portal') });
  const b = store.addProject({ path: path.join(dir, 'docs') });
  store.setProjectShownOn(a.id, host.id);
  store.setProjectShownOn(b.id, host.id);
  const snap = Object.fromEntries(store.snapshot().map((p) => [p.id, p]));
  assert.equal(snap[a.id].shown_on, host.id);
  assert.equal(snap[b.id].shown_on, host.id);
  assert.equal(snap[host.id].shown_on, null);
  assert.throws(() => store.setProjectShownOn(host.id, host.id), /own board/);
  assert.throws(() => store.setProjectShownOn(host.id, a.id), /itself shown/);
  assert.throws(() => store.setProjectShownOn(host.id, 'nope'), /Unknown project/);
  const c = store.addProject({ path: path.join(dir, 'other') });
  assert.throws(() => store.setProjectShownOn(host.id, c.id), /Other projects are shown/);
  store.setProjectShownOn(a.id, null);
  assert.equal(store.getProject(a.id).shown_on, null);
  store.removeProject(host.id);
  assert.equal(store.getProject(b.id).shown_on, null);
});

test('sessions quiet for over a week are forgotten when a new one starts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-prune-'));
  const store = new Store(path.join(dir, 'db.sqlite'));
  const repo = path.join(dir, 'repo'); fs.mkdirSync(repo);
  store.addProject({ path: repo });
  store.handleHook({ hook_event_name: 'SessionStart', session_id: 'old', cwd: repo });
  store.handleHook({ hook_event_name: 'SessionStart', session_id: 'recent', cwd: repo });
  store.db.prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?').run(new Date(Date.now() - 8 * 86400000).toISOString(), 'old');
  store.handleHook({ hook_event_name: 'SessionStart', session_id: 'new', cwd: repo });
  const ids = store.db.prepare('SELECT session_id FROM sessions ORDER BY session_id').all().map((r) => r.session_id);
  assert.deepEqual(ids, ['new', 'recent']);
});

test('each agent keeps its own status, and one agent reporting does not excuse another', () => {
  const { store, dir } = tmpStore();
  const repo = path.join(dir, 'multi'); fs.mkdirSync(repo);
  const p = store.addProject({ path: repo });
  const hook = (sid, ev, extra = {}) => store.handleHook({ hook_event_name: ev, session_id: sid, cwd: repo, ...extra });
  hook('a', 'UserPromptSubmit', { prompt: 'Fix the login bug' });
  hook('b', 'UserPromptSubmit', { prompt: 'Write the pricing page' });
  // Agent a reports; the hook sees its update_status call.
  hook('a', 'PreToolUse', { tool_name: 'mcp__cockpit__update_status', tool_input: { goal: 'Login works', doing: ['Writing a test'], blocked: '' } });
  hook('b', 'PreToolUse', { tool_name: 'Edit', tool_input: { file_path: 'pricing.html' } });
  assert.deepEqual(hook('a', 'Stop'), {});
  assert.equal(hook('b', 'Stop').decision, 'block');
  const agents = store.snapshot().find((x) => x.id === p.id).agents;
  const a = agents.find((x) => x.session_id === 'a'), b = agents.find((x) => x.session_id === 'b');
  assert.equal(a.status.goal, 'Login works');
  assert.deepEqual(a.status.doing, ['Writing a test']);
  assert.equal(a.title, 'Fix the login bug');
  assert.equal(b.status, null);
  assert.equal(b.title, 'Write the pricing page');
});

test('a session whose Claude process has gone stops needing you', () => {
  const { store, dir } = tmpStore();
  const repo = path.join(dir, 'gone'); fs.mkdirSync(repo);
  const p = store.addProject({ path: repo });
  const c = store.addCard({ project_id: p.id, title: 'Closed window' });
  store.moveCard(c.id, 'in_progress');
  const wt = path.join(repo, '.claude', 'worktrees', `card-${c.id}`);
  store.handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 'chat', cwd: repo, prompt: 'hi', claude_pid: 111 });
  store.handleHook({ hook_event_name: 'Stop', session_id: 'chat', cwd: repo, stop_hook_active: true, claude_pid: 111 });
  store.handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 'card', cwd: wt, prompt: 'go', claude_pid: 222 });
  store.handleHook({ hook_event_name: 'Stop', session_id: 'card', cwd: wt, stop_hook_active: true, claude_pid: 222 });
  store.handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 'alive', cwd: repo, prompt: 'still here', claude_pid: 333 });
  store.handleHook({ hook_event_name: 'Stop', session_id: 'alive', cwd: repo, stop_hook_active: true, claude_pid: 333 });
  assert.equal(store.snapshot()[0].counts.needs, 3);
  // Processes 111 and 222 have gone; 333 is still running.
  assert.ok(store.sweepSessions((pid) => pid === 333));
  const snap = store.snapshot()[0];
  assert.equal(snap.counts.needs, 1);
  assert.equal(store.getCard(c.id).agent_state, 'idle');
  assert.equal(store.getCard(c.id).activity, 'Session closed');
  assert.ok(!store.sweepSessions((pid) => pid === 333), 'nothing more to sweep');
});

test('status is asked for only after a turn that did work, and not again within 15 minutes', () => {
  const { store, dir } = tmpStore();
  const repo = path.join(dir, 'quiet'); fs.mkdirSync(repo);
  store.addProject({ path: repo });
  const hook = (ev, extra = {}) => store.handleHook({ hook_event_name: ev, session_id: 'q', cwd: repo, ...extra });
  // A quick answer with no tools: no report needed.
  hook('UserPromptSubmit', { prompt: 'What does this function do?' });
  assert.deepEqual(hook('Stop'), {});
  // A turn that used tools, with no report yet: asked once.
  hook('UserPromptSubmit', { prompt: 'Fix it' });
  hook('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: 'a.js' } });
  assert.equal(hook('Stop').decision, 'block');
  hook('PreToolUse', { tool_name: 'mcp__cockpit__update_status', tool_input: { goal: 'Fix it' } });
  assert.deepEqual(hook('Stop', { stop_hook_active: true }), {});
  // The next working turn, soon after: not asked again.
  hook('UserPromptSubmit', { prompt: 'And the test' });
  hook('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: 'a.test.js' } });
  assert.deepEqual(hook('Stop'), {});
  assert.equal(store.snapshot()[0].agents[0].activity, 'Edit: a.test.js');
  // 16 minutes later: asked again.
  store.db.prepare('UPDATE sessions SET status_at = ? WHERE session_id = ?').run(new Date(Date.now() - 16 * 60000).toISOString(), 'q');
  hook('UserPromptSubmit', { prompt: 'Now the docs' });
  hook('PreToolUse', { tool_name: 'Write', tool_input: { file_path: 'README.md' } });
  assert.equal(hook('Stop').decision, 'block');
});

test('a question or plan waiting mid-turn needs you at once, and clears when work resumes', () => {
  const { store, dir } = tmpStore();
  const repo = path.join(dir, 'ask'); fs.mkdirSync(repo);
  store.addProject({ path: repo });
  const hook = (ev, extra = {}) => store.handleHook({ hook_event_name: ev, session_id: 'k', cwd: repo, ...extra });
  const needs = () => store.snapshot()[0].counts.needs;
  hook('UserPromptSubmit', { prompt: 'Set up auth' });
  hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: 'a.js' } });
  assert.equal(needs(), 0);
  hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which provider?\nPick one.' }] } });
  assert.equal(needs(), 1);
  assert.equal(store.snapshot()[0].agents[0].activity, 'Which provider?');
  // The user answers; Claude carries on.
  hook('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: 'auth.js' } });
  assert.equal(needs(), 0);
  hook('PreToolUse', { tool_name: 'ExitPlanMode', tool_input: { plan: '...' } });
  assert.equal(needs(), 1);
  assert.equal(store.snapshot()[0].agents[0].activity, 'Waiting for you to approve the plan');
});
