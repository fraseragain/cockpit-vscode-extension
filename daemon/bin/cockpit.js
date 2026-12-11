#!/usr/bin/env node
// Cockpit setup CLI.
//   cockpit install            hooks, MCP server, agent instructions, and a login item that keeps the daemon running
//   cockpit uninstall          removes all of the above (your other settings are left alone)
//   cockpit add-repo <path>    registers a repo and prepares it for card worktrees
//   cockpit status             is the daemon up, and what does it know
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(here, 'cockpit-hook.js');
const DAEMON = path.join(here, 'cockpitd.js');
const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const SETTINGS = path.join(CLAUDE_DIR, 'settings.json');
const CLAUDE_MD = path.join(CLAUDE_DIR, 'CLAUDE.md');
const EXT_SRC = path.join(here, '..', '..', 'extension');
const EXT_LINK = path.join(os.homedir(), '.vscode', 'extensions', 'fraseragain.cockpit-0.1.0');
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', 'io.cockpit.daemon.plist');
const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Notification', 'Stop', 'SessionEnd'];
const DONE_COMMAND = path.join(CLAUDE_DIR, 'commands', 'done.md');
const DONE_COMMAND_TEXT = `---
description: Mark this chat as done in Cockpit (clears "Needs you" on its tab)
---
[cockpit:done] The user has marked this chat as done in Cockpit. Do not call any tools. Reply with just: Marked done.
`;
const MARK_START = '<!-- cockpit:start -->';
const MARK_END = '<!-- cockpit:end -->';

const AGENT_INSTRUCTIONS = `${MARK_START}
## Cockpit

This machine runs Cockpit, which shows the user what every agent is doing. The \`cockpit\` MCP server is how you report.

- If your working folder is \`.claude/worktrees/card-<id>\`, you are working on Cockpit card <id>. Use that number as \`card_id\`. If you were asked to work in a worktree named \`card-<id>\`, create and enter it before doing anything else.
- When you finish a piece of work (and at least every 15 minutes while working), call \`update_status\` with your goal, what is done, what you are doing, anything you need from the user (\`blocked\`), and what is next. Keep each item to one line. Quick answers that change nothing need no report.
- When you are blocked on a decision only the user can make, call \`request_input\` with the question, then stop.
- When your work is ready for review, call \`move_card\` with column \`review\`.
- Keep \`docs/ARCHITECTURE.md\` current, as Mermaid diagrams, when you change how the system fits together.
${MARK_END}`;

const config = loadConfig();
const url = `http://${config.host}:${config.port}`;
const quoteNode = (file) => `"${process.execPath}" "${file}"`;

function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function have(cmd) { try { execFileSync('/usr/bin/env', ['which', cmd], { stdio: 'ignore' }); return true; } catch { return false; } }

async function api(p, opts = {}) {
  const res = await fetch(url + p, { ...opts, headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json();
}

function installHooks() {
  fs.mkdirSync(CLAUDE_DIR, { recursive: true });
  const settings = readJson(SETTINGS, {});
  const backup = SETTINGS + '.before-cockpit';
  if (fs.existsSync(SETTINGS) && !fs.existsSync(backup)) fs.copyFileSync(SETTINGS, backup);
  settings.hooks = settings.hooks || {};
  const command = quoteNode(HOOK);
  for (const ev of HOOK_EVENTS) {
    const groups = (settings.hooks[ev] = settings.hooks[ev] || []);
    // Drop any earlier Cockpit hook (it may point at an old install path), then add the current one.
    settings.hooks[ev] = groups
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !String(h.command).includes('cockpit-hook.js')) }))
      .filter((g) => g.hooks.length);
    settings.hooks[ev].push({ hooks: [{ type: 'command', command, timeout: 5 }] });
  }
  fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2));
  console.log(`Hooks added to ${SETTINGS} (backup at ${backup})`);
}

function removeHooks() {
  const settings = readJson(SETTINGS, null);
  if (!settings?.hooks) return;
  for (const ev of Object.keys(settings.hooks)) {
    settings.hooks[ev] = settings.hooks[ev]
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !String(h.command).includes('cockpit-hook.js')) }))
      .filter((g) => g.hooks.length);
    if (!settings.hooks[ev].length) delete settings.hooks[ev];
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2));
  console.log('Hooks removed');
}

function installInstructions() {
  const text = fs.existsSync(CLAUDE_MD) ? fs.readFileSync(CLAUDE_MD, 'utf8') : '';
  const stripped = text.replace(new RegExp(`\\n?${MARK_START}[\\s\\S]*?${MARK_END}\\n?`), '\n').trimEnd();
  fs.writeFileSync(CLAUDE_MD, (stripped ? stripped + '\n\n' : '') + AGENT_INSTRUCTIONS + '\n');
  console.log(`Agent instructions written to ${CLAUDE_MD}`);
}

function removeInstructions() {
  if (!fs.existsSync(CLAUDE_MD)) return;
  const text = fs.readFileSync(CLAUDE_MD, 'utf8');
  fs.writeFileSync(CLAUDE_MD, text.replace(new RegExp(`\\n?${MARK_START}[\\s\\S]*?${MARK_END}\\n?`), '\n').trimEnd() + '\n');
  console.log('Agent instructions removed');
}

// /done: a Claude Code command that marks the chat as done. The daemon recognises its marker in the prompt.
function installDoneCommand() {
  if (fs.existsSync(DONE_COMMAND) && !fs.readFileSync(DONE_COMMAND, 'utf8').includes('[cockpit:done]')) {
    console.log(`${DONE_COMMAND} exists and is not Cockpit's: left alone, so /done is not available. Ask Claude "mark this chat done" instead.`);
    return;
  }
  fs.mkdirSync(path.dirname(DONE_COMMAND), { recursive: true });
  fs.writeFileSync(DONE_COMMAND, DONE_COMMAND_TEXT);
  console.log(`/done command written to ${DONE_COMMAND}`);
}

function removeDoneCommand() {
  if (fs.existsSync(DONE_COMMAND) && fs.readFileSync(DONE_COMMAND, 'utf8').includes('[cockpit:done]')) { fs.unlinkSync(DONE_COMMAND); console.log('/done command removed'); }
}

function installMcp() {
  const args = ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'cockpit', `${url}/mcp`, '--header', `Authorization: Bearer ${config.token}`];
  if (!have('claude')) {
    console.log('The claude command was not found. Register the MCP server yourself with:');
    console.log(`  claude ${args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`);
    return;
  }
  try { execFileSync('claude', ['mcp', 'remove', 'cockpit', '--scope', 'user'], { stdio: 'ignore' }); } catch {}
  execFileSync('claude', args, { stdio: 'inherit' });
}

function removeMcp() {
  if (have('claude')) { try { execFileSync('claude', ['mcp', 'remove', 'cockpit', '--scope', 'user'], { stdio: 'inherit' }); } catch {} }
}

function installLaunchAgent() {
  if (process.platform !== 'darwin') { console.log(`Start the daemon yourself: node "${DAEMON}"`); return; }
  const logs = path.join(config.home, 'daemon.log');
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>io.cockpit.daemon</string>
  <key>ProgramArguments</key><array><string>${process.execPath}</string><string>${DAEMON}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${logs}</string>
  <key>StandardErrorPath</key><string>${logs}</string>
</dict></plist>
`;
  fs.mkdirSync(path.dirname(PLIST), { recursive: true });
  try { execFileSync('launchctl', ['unload', PLIST], { stdio: 'ignore' }); } catch {}
  fs.writeFileSync(PLIST, plist);
  execFileSync('launchctl', ['load', PLIST]);
  console.log(`Daemon starts at login and is running now (log: ${logs})`);
}

function removeLaunchAgent() {
  if (!fs.existsSync(PLIST)) return;
  try { execFileSync('launchctl', ['unload', PLIST], { stdio: 'ignore' }); } catch {}
  fs.unlinkSync(PLIST);
  console.log('Daemon login item removed');
}

function installExtension() {
  fs.mkdirSync(path.dirname(EXT_LINK), { recursive: true });
  try { fs.unlinkSync(EXT_LINK); } catch {}
  fs.symlinkSync(path.resolve(EXT_SRC), EXT_LINK);
  console.log(`VS Code extension linked at ${EXT_LINK} (reload VS Code windows to load it)`);
}

function removeExtension() {
  try { if (fs.lstatSync(EXT_LINK).isSymbolicLink()) { fs.unlinkSync(EXT_LINK); console.log('VS Code extension unlinked'); } } catch {}
}

// Prepares a repo for card worktrees and registers it with the daemon.
function prepareRepo(repo) {
  const root = path.resolve(repo);
  if (!fs.existsSync(path.join(root, '.git'))) throw new Error(`${root} is not a git repository`);
  const gi = path.join(root, '.gitignore');
  const gitignore = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  if (!/^\.claude\/worktrees\/?$/m.test(gitignore)) fs.appendFileSync(gi, (gitignore && !gitignore.endsWith('\n') ? '\n' : '') + '.claude/worktrees/\n');
  const wi = path.join(root, '.worktreeinclude');
  if (!fs.existsSync(wi)) {
    const envs = fs.readdirSync(root).filter((f) => /^\.env(\..+)?$/.test(f) && !/\.example$|\.sample$/.test(f));
    fs.writeFileSync(wi, ['# Gitignored files Claude Code copies into each new worktree', ...(envs.length ? envs : ['.env', '.env.local'])].join('\n') + '\n');
  }
  return root;
}

const [cmd, arg] = process.argv.slice(2);
try {
  if (cmd === 'install') {
    installHooks(); installMcp(); installInstructions(); installDoneCommand(); installExtension(); installLaunchAgent();
    console.log('\nCockpit is installed. Next: reload VS Code (Developer: Reload Window), then run "Cockpit: Set up layout" from the Command Palette.');
  } else if (cmd === 'uninstall') {
    removeHooks(); removeMcp(); removeInstructions(); removeDoneCommand(); removeExtension(); removeLaunchAgent();
    console.log(`\nCockpit is uninstalled. Your board and history are still in ${config.home}; delete that folder to remove them.`);
  } else if (cmd === 'add-repo') {
    if (!arg) throw new Error('Usage: cockpit add-repo <path>');
    const root = prepareRepo(arg);
    const p = await api('/api/projects', { method: 'POST', body: JSON.stringify({ path: root }) });
    console.log(`Added ${p.name} (${root}). .claude/worktrees/ is gitignored and .worktreeinclude is in place.`);
  } else if (cmd === 'install-done') {
    installDoneCommand();
  } else if (cmd === 'status') {
    const { projects } = await api('/api/state');
    console.log(`Daemon up at ${url}. ${projects.length} project(s):`);
    for (const p of projects) console.log(`  ${p.name}  ${p.state}  ${p.cards.length} cards  ${p.path}`);
  } else {
    console.log('Usage: cockpit install | uninstall | add-repo <path> | status');
  }
} catch (e) {
  console.error(String(e.message || e));
  process.exit(1);
}
