// HTTP API for the extension and hooks, the MCP endpoint, and server-sent events for live updates.
import http from 'node:http';
import crypto from 'node:crypto';
import { handleMcp } from './mcp.js';
import { withBoardMergeOrders } from './github.js';
import { BadRequest } from './store.js';

const MAX_BODY = 2 * 1024 * 1024;

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new BadRequest('Body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new BadRequest('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function authorised(req, token) {
  const h = req.headers.authorization || '';
  const given = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
  const want = Buffer.from(token);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

export function createServer(store, { token, github = null }) {
  const clients = new Set();
  let pending = null;
  store.onChange(() => {
    // Coalesce bursts of changes (a hook can touch several rows) into one push.
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      const data = `event: change\ndata: ${Date.now()}\n\n`;
      for (const res of clients) res.write(data);
    }, 100);
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/health') return send(res, 200, { ok: true, name: 'cockpit' });
      if (!authorised(req, token)) return send(res, 401, { error: 'Missing or wrong token' });

      if (url.pathname === '/mcp') {
        if (req.method === 'GET') { res.writeHead(405); return res.end(); }
        if (req.method === 'DELETE') { res.writeHead(200); return res.end(); }
        const body = await readJson(req);
        const msgs = Array.isArray(body) ? body : [body];
        const out = msgs.map((m) => handleMcp(store, m)).filter(Boolean);
        if (!out.length) { res.writeHead(202); return res.end(); }
        return send(res, 200, Array.isArray(body) ? out : out[0]);
      }

      if (url.pathname === '/hooks' && req.method === 'POST') return send(res, 200, store.handleHook(await readJson(req)));

      if (url.pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        res.write('event: hello\ndata: 1\n\n');
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 25000);
        // The response closes when the client goes (the request's own close event can fire as soon as its body is read).
        res.on('close', () => { clearInterval(ping); clients.delete(res); });
        return;
      }

      if (url.pathname === '/api/state' && req.method === 'GET') {
        return send(res, 200, withBoardMergeOrders(store.snapshot().map((p) => ({ ...p, github_sync: github?.status(p.id) || null }))));
      }

      if (url.pathname === '/api/projects' && req.method === 'POST') {
        const b = await readJson(req);
        if (!b.path) return send(res, 400, { error: 'path is required' });
        return send(res, 200, store.addProject(b));
      }
      let m;
      if ((m = /^\/api\/projects\/([^/]+)$/.exec(url.pathname)) && req.method === 'PATCH') {
        const b = await readJson(req);
        if (!('shown_on' in b)) return send(res, 400, { error: 'shown_on is required (a project id, or null)' });
        return send(res, 200, store.setProjectShownOn(m[1], b.shown_on));
      }
      if ((m = /^\/api\/projects\/([^/]+)\/github(\/sync)?$/.exec(url.pathname))) {
        if (!github) return send(res, 400, { error: 'GitHub sync is not running in this daemon' });
        if (m[2] && req.method === 'POST') { await github.syncNow(m[1]); return send(res, 200, store.getProject(m[1])); }
        if (!m[2] && req.method === 'POST') return send(res, 200, await github.connect(m[1], (await readJson(req)).repo));
        if (!m[2] && req.method === 'DELETE') return send(res, 200, await github.disconnect(m[1]));
      }

      if (url.pathname === '/api/cards' && req.method === 'POST') return send(res, 200, store.addCard(await readJson(req)));
      if ((m = /^\/api\/cards\/(\d+)$/.exec(url.pathname))) {
        const id = Number(m[1]);
        if (req.method === 'PATCH') {
          const b = await readJson(req);
          const { col, ...rest } = b;
          if (col) store.moveCard(id, col);
          return send(res, 200, Object.keys(rest).length ? store.updateCard(id, rest) : store.getCard(id));
        }
        if (req.method === 'DELETE') { store.deleteCard(id); return send(res, 200, { ok: true }); }
      }
      return send(res, 404, { error: 'Not found' });
    } catch (e) {
      // Bad requests are the caller's to fix; anything else is a fault here, so it goes in daemon.log too.
      const status = e.status || 500;
      if (status >= 500) console.error(`${new Date().toISOString()} ${req.method} ${url.pathname}: ${e.stack || e}`);
      if (!res.headersSent) return send(res, status, { error: String(e.message || e) });
    }
  });
  // Ends live-update streams so server.close() can finish and clients reconnect at once.
  server.closeClients = () => { for (const res of clients) res.end(); clients.clear(); server.closeIdleConnections?.(); };
  return server;
}
