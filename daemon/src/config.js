// Config lives in ~/.cockpit (or $COCKPIT_HOME): config.json holds the port and the auth token, cockpit.db the state.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

function cockpitHome() {
  return process.env.COCKPIT_HOME || path.join(os.homedir(), '.cockpit');
}

export function loadConfig() {
  const home = cockpitHome();
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, 'config.json');
  let config = {};
  if (fs.existsSync(file)) config = JSON.parse(fs.readFileSync(file, 'utf8'));
  let changed = false;
  if (!config.token) { config.token = crypto.randomBytes(24).toString('hex'); changed = true; }
  if (!config.port) { config.port = 4317; changed = true; }
  if (!config.host) { config.host = '127.0.0.1'; changed = true; }
  if (changed) fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  return { ...config, home, dbPath: path.join(home, 'cockpit.db') };
}
