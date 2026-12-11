// A pretend Cockpit daemon: serves /api/state from `state`, a live-update stream, and records other requests.
// Writes a config.json for it into a temp folder, which the extension finds through the cockpit.home setting.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

async function fakeDaemon({ port = 0 } = {}) {
  const d = { state: { projects: [], merge_order_all: [] }, requests: [], streams: new Set(), delay: () => 0, reply: null };
  d.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      if (req.headers.authorization !== 'Bearer test-token') { res.writeHead(401); return res.end('{}'); }
      if (req.url === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: hello\ndata: 1\n\n');
        d.streams.add(res);
        res.on('close', () => d.streams.delete(res));
        return;
      }
      if (req.url === '/api/state') {
        const snapshot = JSON.stringify(d.state);
        const wait = d.delay();
        if (wait) await new Promise((r) => setTimeout(r, wait));
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(snapshot);
      }
      d.requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      const out = d.reply ? d.reply(req) : { ok: true };
      res.writeHead(out.status || 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body || out));
    });
  });
  await new Promise((r) => d.server.listen(port, '127.0.0.1', r));
  d.port = d.server.address().port;
  d.home = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-ext-'));
  fs.writeFileSync(path.join(d.home, 'config.json'), JSON.stringify({ token: 'test-token', host: '127.0.0.1', port: d.port }));
  d.change = () => { for (const s of d.streams) s.write('event: change\ndata: 1\n\n'); };
  d.close = () => new Promise((r) => { for (const s of d.streams) s.destroy(); d.server.closeAllConnections?.(); d.server.close(r); });
  return d;
}

module.exports = { fakeDaemon };
