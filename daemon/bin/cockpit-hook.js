#!/usr/bin/env node
// Claude Code hook: forwards the event to the Cockpit daemon. Never blocks Claude:
// if the daemon is down or slow, it exits quietly. Only a Stop reply from the daemon is printed back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = process.env.COCKPIT_HOME || path.join(os.homedir(), '.cockpit');
let config;
try { config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')); } catch { process.exit(0); }

// Adds the Claude Code process id, so the daemon can tell when a session has gone (window closed, Claude quit)
// even if no SessionEnd hook ran.
function withPid(text) {
  try {
    const payload = JSON.parse(text || '{}');
    const pid = Number(process.env.CLAUDE_PID);
    if (pid > 0) payload.claude_pid = pid;
    return JSON.stringify(payload);
  } catch { return text || '{}'; }
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', async () => {
  try {
    const res = await fetch(`http://${config.host || '127.0.0.1'}:${config.port || 4317}/hooks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` },
      body: withPid(input),
      signal: AbortSignal.timeout(1500)
    });
    const out = await res.json();
    if (out && out.decision) process.stdout.write(JSON.stringify(out));
  } catch {
    // Daemon not running: say nothing, change nothing.
  }
  process.exit(0);
});
