// The setup CLI (bin/cockpit.js) and the hook script (bin/cockpit-hook.js), run as real processes.
// Every run gets a throwaway HOME and COCKPIT_HOME, and a PATH whose `claude` and `launchctl` are fakes that only
// log their arguments, so nothing here can touch the real ~/.claude, VS Code or launchd.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.js';
import { createServer } from '../src/server.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin');
const REPO = path.resolve(BIN, '..', '..');

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-home-'));
  const fake = path.join(home, 'fakebin');
  fs.mkdirSync(fake);
  const calls = path.join(home, 'calls.log');
  for (const name of ['claude', 'launchctl']) {
    fs.writeFileSync(path.join(fake, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\n`, { mode: 0o755 });
  }
  const env = { HOME: home, COCKPIT_HOME: path.join(home, '.cockpit'), PATH: `${fake}:/usr/bin:/bin` };
  const run = (args, extra = {}) => new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(BIN, 'cockpit.js'), ...args], { env: { ...env, ...extra } });
    let out = '', err = '';
    p.stdout.on('data', (c) => (out += c)); p.stderr.on('data', (c) => (err += c));
    p.on('close', (code) => resolve({ code, out, err }));
  });
  const file = (rel) => path.join(home, rel);
  const read = (rel) => fs.readFileSync(file(rel), 'utf8');
  const json = (rel) => JSON.parse(read(rel));
  const logged = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []);
  return { home, env, run, file, read, json, logged };
}

const cockpitHooks = (settings) => Object.entries(settings.hooks || {}).flatMap(([ev, groups]) =>
  groups.flatMap((g) => g.hooks.filter((h) => h.command.includes('cockpit-hook.js')).map((h) => [ev, h.command])));

test('install sets up hooks, MCP, instructions, /done, the extension link and the login item', async () => {
  const s = sandbox();
  const { code, err } = await s.run(['install']);
  assert.equal(code, 0, err);
  const hooks = cockpitHooks(s.json('.claude/settings.json'));
  assert.deepEqual(hooks.map(([ev]) => ev).sort(), ['Notification', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  assert.ok(hooks.every(([, cmd]) => cmd.includes(path.join(BIN, 'cockpit-hook.js'))));
  assert.match(s.read('.claude/CLAUDE.md'), /<!-- cockpit:start -->[\s\S]*update_status[\s\S]*<!-- cockpit:end -->/);
  assert.match(s.read('.claude/commands/done.md'), /\[cockpit:done\]/);
  assert.equal(fs.readlinkSync(s.file('.vscode/extensions/fraseragain.cockpit-0.1.0')), path.join(REPO, 'extension'));
  const plist = s.read('Library/LaunchAgents/io.cockpit.daemon.plist');
  assert.match(plist, new RegExp(path.join(BIN, 'cockpitd.js').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const token = s.json('.cockpit/config.json').token;
  const calls = s.logged();
  assert.ok(calls.some((c) => c.startsWith('claude mcp add') && c.includes('/mcp') && c.includes(`Bearer ${token}`)));
  assert.ok(calls.some((c) => c.startsWith('launchctl load')));
});

test('install keeps your own settings, hooks, CLAUDE.md and /done, and is safe to run twice', async () => {
  const s = sandbox();
  fs.mkdirSync(s.file('.claude/commands'), { recursive: true });
  const mine = { model: 'opus', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-guard.sh' }] }],
    Stop: [{ hooks: [{ type: 'command', command: 'node /old/place/cockpit-hook.js' }] }] } };
  fs.writeFileSync(s.file('.claude/settings.json'), JSON.stringify(mine));
  fs.writeFileSync(s.file('.claude/CLAUDE.md'), '# My rules\n\nBe brief.\n');
  fs.writeFileSync(s.file('.claude/commands/done.md'), 'My own done command\n');

  await s.run(['install']);
  await s.run(['install']);
  const settings = s.json('.claude/settings.json');
  assert.equal(settings.model, 'opus');
  assert.deepEqual(settings.hooks.PreToolUse[0], mine.hooks.PreToolUse[0], 'your hook is untouched and first');
  const hooks = cockpitHooks(settings);
  assert.equal(hooks.length, 6, 'one Cockpit hook per event, old install path replaced');
  assert.ok(!hooks.some(([, cmd]) => cmd.includes('/old/place')));
  assert.deepEqual(JSON.parse(s.read('.claude/settings.json.before-cockpit')), mine, 'backup is the original, not the first install');
  const md = s.read('.claude/CLAUDE.md');
  assert.ok(md.startsWith('# My rules\n\nBe brief.\n'));
  assert.equal(md.match(/<!-- cockpit:start -->/g).length, 1);
  assert.equal(s.read('.claude/commands/done.md'), 'My own done command\n', 'a /done that is not Cockpit\'s is left alone');
});

test('uninstall removes only what Cockpit added', async () => {
  const s = sandbox();
  fs.mkdirSync(s.file('.claude'), { recursive: true });
  fs.writeFileSync(s.file('.claude/settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'my-guard.sh' }] }] } }));
  fs.writeFileSync(s.file('.claude/CLAUDE.md'), '# My rules\n');
  await s.run(['install']);
  const { code, err } = await s.run(['uninstall']);
  assert.equal(code, 0, err);
  assert.deepEqual(s.json('.claude/settings.json'), { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'my-guard.sh' }] }] } });
  assert.equal(s.read('.claude/CLAUDE.md'), '# My rules\n');
  assert.ok(!fs.existsSync(s.file('.claude/commands/done.md')));
  assert.ok(!fs.existsSync(s.file('.vscode/extensions/fraseragain.cockpit-0.1.0')));
  assert.ok(!fs.existsSync(s.file('Library/LaunchAgents/io.cockpit.daemon.plist')));
  assert.ok(s.logged().some((c) => c.startsWith('claude mcp remove cockpit')));
  assert.ok(s.logged().some((c) => c.startsWith('launchctl unload')));
  assert.ok(fs.existsSync(s.file('.cockpit/config.json')), 'your board data stays');
});

test('add-repo prepares the repo and registers it; status lists projects', async () => {
  const s = sandbox();
  fs.mkdirSync(s.env.COCKPIT_HOME, { recursive: true });
  const store = new Store(path.join(s.home, 'db.sqlite'));
  const server = createServer(store, { token: 'tok' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fs.writeFileSync(path.join(s.env.COCKPIT_HOME, 'config.json'), JSON.stringify({ token: 'tok', host: '127.0.0.1', port: server.address().port }));
  try {
    const repo = path.join(s.home, 'shop');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules');
    fs.writeFileSync(path.join(repo, '.env'), 'X=1');
    fs.writeFileSync(path.join(repo, '.env.example'), 'X=');
    const added = await s.run(['add-repo', repo]);
    assert.equal(added.code, 0, added.err);
    assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), 'node_modules\n.claude/worktrees/\n');
    assert.match(fs.readFileSync(path.join(repo, '.worktreeinclude'), 'utf8'), /^\.env$/m);
    assert.doesNotMatch(fs.readFileSync(path.join(repo, '.worktreeinclude'), 'utf8'), /example/);
    assert.equal(store.listProjects()[0].path, repo);
    await s.run(['add-repo', repo]);
    assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), 'node_modules\n.claude/worktrees/\n', 'not added twice');
    assert.equal(store.listProjects().length, 1);
    const status = await s.run(['status']);
    assert.match(status.out, /1 project\(s\):\n {2}shop/);
    const notGit = await s.run(['add-repo', s.home]);
    assert.equal(notGit.code, 1);
    assert.match(notGit.err, /not a git repository/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ---- hook script
async function runHook({ payload, env = {}, reply = {}, delay = 0, down = false }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-hook-'));
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      got.push({ url: req.url, auth: req.headers.authorization, body });
      setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply)); }, delay);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  if (down) await new Promise((r) => { server.closeAllConnections(); server.close(r); });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ token: 'tok', host: '127.0.0.1', port }));
  const started = Date.now();
  const result = await new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(BIN, 'cockpit-hook.js')], { env: { PATH: process.env.PATH, COCKPIT_HOME: home, ...env } });
    let out = '';
    p.stdout.on('data', (c) => (out += c));
    p.on('close', (code) => resolve({ code, out }));
    p.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
  if (!down) { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  return { ...result, got, ms: Date.now() - started };
}

test('hook: forwards the event with the token and the Claude process id', async () => {
  const r = await runHook({ payload: { hook_event_name: 'PreToolUse', session_id: 's' }, env: { CLAUDE_PID: '4242' } });
  assert.equal(r.code, 0);
  assert.equal(r.got[0].url, '/hooks');
  assert.equal(r.got[0].auth, 'Bearer tok');
  assert.deepEqual(JSON.parse(r.got[0].body), { hook_event_name: 'PreToolUse', session_id: 's', claude_pid: 4242 });
  assert.equal(r.out, '', 'nothing printed when the daemon has nothing to say');
});

test('hook: prints the daemon\'s decision, and only that', async () => {
  const reply = { decision: 'block', reason: 'Report first' };
  const r = await runHook({ payload: { hook_event_name: 'Stop', session_id: 's' }, reply });
  assert.deepEqual(JSON.parse(r.out), reply);
});

test('hook: never blocks Claude when the daemon is down, slow, or the input is odd', async () => {
  const down = await runHook({ payload: { hook_event_name: 'Stop' }, down: true });
  assert.equal(down.code, 0);
  assert.equal(down.out, '');
  const slow = await runHook({ payload: { hook_event_name: 'Stop' }, reply: { decision: 'block', reason: 'late' }, delay: 3000 });
  assert.equal(slow.code, 0);
  assert.equal(slow.out, '', 'a late answer is ignored');
  assert.ok(slow.ms < 2800, `gave up after ${slow.ms} ms`);
  const odd = await runHook({ payload: 'not json', env: { CLAUDE_PID: '7' } });
  assert.equal(odd.code, 0);
  assert.equal(odd.got[0].body, 'not json', 'passed on as it came');
  const noConfig = spawn(process.execPath, [path.join(BIN, 'cockpit-hook.js')], { env: { PATH: process.env.PATH, COCKPIT_HOME: '/nonexistent/cockpit' } });
  noConfig.stdin.end('{}');
  assert.equal(await new Promise((r) => noConfig.on('close', r)), 0);
});
