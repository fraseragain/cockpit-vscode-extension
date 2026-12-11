// Runs a webview script (media/*.js) against a tiny stand-in for the DOM. Elements are parsed from the HTML the
// script writes, so tests can find them by id, class or data attribute, click them and read what was posted.
const fs = require('fs');
const path = require('path');

function parse(html) {
  const els = [];
  for (const m of html.matchAll(/<([a-z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
    const attrs = {};
    for (const a of m[2].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = a[2].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const dataset = {};
    for (const [k, v] of Object.entries(attrs)) if (k.startsWith('data-')) dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v;
    const classes = (attrs.class || '').split(/\s+/).filter(Boolean);
    els.push({ tag: m[1], id: attrs.id, attrs, dataset, value: attrs.value ?? '', classList: { contains: (c) => classes.includes(c), add() {}, remove() {} }, classes, focus() {} });
  }
  return els;
}

function matches(el, sel) {
  return sel.split(':not(').every((part, i) => {
    const s = part.replace(/\)$/, '');
    const hit = s.startsWith('#') ? el.id === s.slice(1)
      : s.startsWith('.') ? el.classes.includes(s.slice(1))
      : s.startsWith('[') ? Object.prototype.hasOwnProperty.call(el.attrs, s.slice(1, -1)) : el.tag === s;
    return i === 0 ? hit : !hit;
  });
}

function runWebview(file, { kind } = {}) {
  let html = '', els = [], listener, saved = null;
  const posted = [];
  const app = {
    get innerHTML() { return html; },
    set innerHTML(v) { html = v; els = parse(v); },
    querySelectorAll: (sel) => els.filter((e) => matches(e, sel))
  };
  const document = { body: { dataset: { kind }, classList: { contains: () => false } }, getElementById: (id) => (id === 'app' ? app : els.find((e) => e.id === id) || null) };
  const window = { addEventListener: (type, fn) => { if (type === 'message') listener = fn; } };
  const api = { postMessage: (m) => posted.push(m), getState: () => saved, setState: (s) => { saved = s; } };
  const src = fs.readFileSync(path.join(__dirname, '..', 'media', file), 'utf8');
  new Function('acquireVsCodeApi', 'document', 'window', src)(() => api, document, window);
  return {
    posted, app,
    html: () => html,
    send: (state) => listener({ data: { type: 'state', state } }),
    find: (sel) => app.querySelectorAll(sel),
    el: (id) => document.getElementById(id),
    click: (sel) => { const e = typeof sel === 'string' ? app.querySelectorAll(sel)[0] : sel; if (!e) throw new Error(`nothing matches ${sel}`); e.onclick(); }
  };
}

module.exports = { runWebview };
