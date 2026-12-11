#!/usr/bin/env node
// Starts the Cockpit daemon. Usage: cockpitd [--print-config]
import fs from 'node:fs';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { createServer } from '../src/server.js';
import { GitHubSync, ghRunner } from '../src/github.js';

const config = loadConfig();
if (process.argv.includes('--print-config')) {
  console.log(JSON.stringify({ url: `http://${config.host}:${config.port}`, token: config.token, home: config.home }));
  process.exit(0);
}
// Board and issue text is private: files the daemon makes (the database and its journal) are readable by you only.
process.umask(0o077);
for (const f of [config.dbPath, `${config.dbPath}-wal`, `${config.dbPath}-shm`, `${config.home}/daemon.log`]) {
  try { fs.chmodSync(f, 0o600); } catch {}
}
process.on('unhandledRejection', (e) => console.error(`${new Date().toISOString()} unhandled: ${e?.stack || e}`));
const store = new Store(config.dbPath);
const github = new GitHubSync(store, { gh: ghRunner(config.gh), interval: (config.githubPollSeconds || 60) * 1000 });
const server = createServer(store, { ...config, github });
// A process is alive if signal 0 reaches it (EPERM: alive, but not ours).
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sweep = setInterval(() => store.sweepSessions(isAlive), 30000);
sweep.unref();
server.listen(config.port, config.host, () => {
  console.log(`Cockpit daemon on http://${config.host}:${config.port} (state in ${config.home})`);
  github.start();
});
const stop = () => {
  github.stop();
  clearInterval(sweep);
  server.close(() => process.exit(0));
  server.closeClients();
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
