// The daemon client: reads ~/.cockpit/config.json, calls the API, and follows its live-update stream.
const vscode = require('vscode');
const S = require('./state');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const maybeAutoLayout = (...a) => require('./layout').maybeAutoLayout(...a);
const render = (...a) => require('./views').render(...a);

function config() {
  const raw = vscode.workspace.getConfiguration('cockpit').get('home') || '~/.cockpit';
  const home = raw.replace(/^~(?=$|\/)/, os.homedir());
  try { return JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')); } catch { return null; }
}

async function api(method, p, body, timeoutMs = 4000) {
  const c = config();
  if (!c) throw new Error('Cockpit is not installed: run "node daemon/bin/cockpit.js install" from the Cockpit repo.');
  const res = await fetch(`http://${c.host || '127.0.0.1'}:${c.port || 4317}${p}`, {
    method, headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs)
  });
  const out = await res.json();
  if (!res.ok) throw new Error(out.error || res.statusText);
  return out;
}

// Changes can arrive faster than state loads, so only the latest request may update the S.views.
let refreshSeq = 0;
async function refresh() {
  const seq = ++refreshSeq;
  try {
    const st = await api('GET', '/api/state');
    if (seq !== refreshSeq) return;
    S.snapshot = st.projects;
    S.mergeOrderAll = st.merge_order_all || [];
    S.connected = true;
  } catch {
    if (seq !== refreshSeq) return;
    S.connected = false;
  }
  render();
  if (S.connected) maybeAutoLayout().catch(() => {});
}

// Live updates: the daemon sends a "change" event whenever anything changes, and a ping every 25 seconds.
// Any way the stream can die (end, close, error, or silence for 60 seconds, e.g. after sleep) leads to one reconnect.
function subscribe(context) {
  let req = null, stopped = false, timer = null, attempt = 0;
  const connect = () => {
    const c = config();
    if (!c) { timer = setTimeout(connect, 5000); return; }
    const id = ++attempt;
    let done = false;
    const fail = () => {
      if (done || id !== attempt) return;
      done = true;
      if (req) req.destroy();
      retry();
    };
    req = http.get({ host: c.host || '127.0.0.1', port: c.port || 4317, path: '/api/events', headers: { authorization: `Bearer ${c.token}` }, timeout: 5000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); fail(); return; }
      req.setTimeout(60000);
      refresh();
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (chunk.includes('event: change')) refresh(); });
      res.on('end', fail); res.on('close', fail); res.on('error', fail);
    });
    req.on('timeout', fail); req.on('error', fail); req.on('close', fail);
  };
  const retry = () => { if (stopped) return; S.connected = false; render(); clearTimeout(timer); timer = setTimeout(connect, 2000); };
  connect();
  context.subscriptions.push({ dispose: () => { stopped = true; clearTimeout(timer); if (req) req.destroy(); } });
}

module.exports = { config, api, refresh, subscribe };
