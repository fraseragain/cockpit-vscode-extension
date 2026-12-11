// SQLite-backed state. Everything the views show comes from here.
// Card changes made here (by the board or by agents) are announced through onCardEvent, so GitHub sync can push them.
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

const COLUMNS = ['backlog', 'in_progress', 'review', 'done'];
// Agent states shown on cards and in summaries.
const AGENT_STATES = ['none', 'starting', 'working', 'needs_input', 'idle', 'review', 'done'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', col TEXT NOT NULL DEFAULT 'backlog',
  position REAL NOT NULL DEFAULT 0, worktree TEXT, branch TEXT, session_id TEXT,
  agent_state TEXT NOT NULL DEFAULT 'none', activity TEXT NOT NULL DEFAULT '',
  gh_issue INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS status (
  project_id TEXT PRIMARY KEY REFERENCES projects(id), goal TEXT NOT NULL DEFAULT '',
  done TEXT NOT NULL DEFAULT '[]', doing TEXT NOT NULL DEFAULT '[]', blocked TEXT NOT NULL DEFAULT '',
  next TEXT NOT NULL DEFAULT '[]', updated_at TEXT, updated_by TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY, project_id TEXT, card_id INTEGER, cwd TEXT, state TEXT NOT NULL DEFAULT 'idle',
  prompted INTEGER NOT NULL DEFAULT 0, reported_this_turn INTEGER NOT NULL DEFAULT 0,
  last_event TEXT, updated_at TEXT NOT NULL
);
`;

// A problem with the request (unknown id, bad value), as opposed to a fault in the daemon. The API answers 400.
export class BadRequest extends Error {
  constructor(message) { super(message); this.status = 400; }
}

// Changes on the board waiting to reach GitHub, oldest first. Kept in the database so a failed push is retried,
// even after a restart, and so pulls leave those cards alone until GitHub has the change.
const OUTBOX = `
CREATE TABLE IF NOT EXISTS gh_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, card_id INTEGER NOT NULL, kind TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}', attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, last_error TEXT, created_at TEXT NOT NULL
);`;

const now = () => new Date().toISOString();
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
const WORKTREE_RE = /[\\/]\.claude[\\/]worktrees[\\/]card-(\d+)(?:[\\/]|$)/;

// The user marks a chat as done with /done (its prompt carries this marker) or by asking Claude, which calls the
// cockpit mark_chat_done tool. Either way the chat stops counting as needing them until they write to it again.
const DONE_MARKER = '[cockpit:done]';
const DONE_TOOL = /(^|__)cockpit__mark_chat_done$/;
// The hook sees each agent's update_status call, with its session, so status is kept per agent (not per project).
const STATUS_TOOL = /(^|__)cockpit__update_status$/;
// The Stop hook asks for a report only after a turn that used tools, and only if this agent has not reported for
// this long. Between reports, the side view shows the agent's prompt and latest tool use, which the hooks supply.
const REPORT_EVERY_MS = 15 * 60 * 1000;
// Tools that stop mid-turn to wait for the user: a question, a plan to approve, or Cockpit's request_input.
// The session needs the user from the moment the tool is called, not when the turn ends.
const ASK_TOOL = /^(AskUserQuestion|ExitPlanMode)$|(^|__)cockpit__request_input$/;
function askText(p) {
  const i = p.tool_input || {};
  if (p.tool_name === 'ExitPlanMode') return 'Waiting for you to approve the plan';
  const q = (Array.isArray(i.questions) && i.questions[0] && i.questions[0].question) || i.question || 'Asked you a question';
  return String(q).split('\n')[0].slice(0, 200);
}
const list = (v) => (Array.isArray(v) ? v.map(String) : v ? [String(v)] : []);
export function isDonePrompt(prompt) {
  const p = String(prompt || '').trim();
  return /^\/done\b/.test(p) || p.includes(DONE_MARKER);
}

function worktreeName(cardId) { return `card-${cardId}`; }
export function cardIdFromPath(p) { const m = WORKTREE_RE.exec(p || ''); return m ? Number(m[1]) : null; }

export class Store {
  constructor(dbPath) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.db.exec(OUTBOX);
    this.migrate();
    this.listeners = new Set();
    this.cardListeners = new Set();
  }

  migrate() {
    const has = (table, col) => this.db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
    if (!has('projects', 'github')) this.db.exec('ALTER TABLE projects ADD COLUMN github TEXT');
    if (!has('projects', 'shown_on')) this.db.exec('ALTER TABLE projects ADD COLUMN shown_on TEXT');
    if (!has('cards', 'gh_url')) this.db.exec('ALTER TABLE cards ADD COLUMN gh_url TEXT');
    if (!has('sessions', 'dismissed')) this.db.exec('ALTER TABLE sessions ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0');
    if (!has('cards', 'gh_pr')) this.db.exec('ALTER TABLE cards ADD COLUMN gh_pr INTEGER');
    if (!has('cards', 'gh_pr_url')) this.db.exec('ALTER TABLE cards ADD COLUMN gh_pr_url TEXT');
    if (!has('cards', 'gh_pr_status')) this.db.exec('ALTER TABLE cards ADD COLUMN gh_pr_status TEXT');
    if (!has('cards', 'gh_pr_behind')) this.db.exec('ALTER TABLE cards ADD COLUMN gh_pr_behind INTEGER');
    if (!has('sessions', 'tools_this_turn')) this.db.exec('ALTER TABLE sessions ADD COLUMN tools_this_turn INTEGER NOT NULL DEFAULT 0');
    if (!has('sessions', 'activity')) this.db.exec("ALTER TABLE sessions ADD COLUMN activity TEXT NOT NULL DEFAULT ''");
    if (!has('sessions', 'pid')) this.db.exec('ALTER TABLE sessions ADD COLUMN pid INTEGER');
    if (!has('sessions', 'status')) this.db.exec('ALTER TABLE sessions ADD COLUMN status TEXT');
    if (!has('sessions', 'status_at')) this.db.exec('ALTER TABLE sessions ADD COLUMN status_at TEXT');
    if (!has('sessions', 'prompt')) this.db.exec("ALTER TABLE sessions ADD COLUMN prompt TEXT NOT NULL DEFAULT ''");
    if (!has('cards', 'gh_pr_draft')) this.db.exec('ALTER TABLE cards ADD COLUMN gh_pr_draft INTEGER NOT NULL DEFAULT 0');
    // The old hook event log was never read. Dropping it frees its space once.
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'").get()) {
      this.db.exec('DROP TABLE events');
      this.db.exec('VACUUM');
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS cards_gh_issue ON cards(project_id, gh_issue) WHERE gh_issue IS NOT NULL');
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  changed(what) { for (const fn of this.listeners) fn(what); }
  // Card events: { type: 'added' | 'moved' | 'edited' | 'deleted', card, from?, source }. source is 'github' when GitHub sync made the change.
  onCardEvent(fn) { this.cardListeners.add(fn); return () => this.cardListeners.delete(fn); }
  cardEvent(ev) { for (const fn of this.cardListeners) { try { fn(ev); } catch {} } }

  // ---- projects
  addProject({ path: p, name }) {
    const clean = path.resolve(p);
    const existing = this.db.prepare('SELECT * FROM projects WHERE path = ?').get(clean);
    if (existing) return existing;
    let id = slug(name || path.basename(clean));
    for (let n = 2; this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id); n++) id = `${slug(name || path.basename(clean))}-${n}`;
    this.db.prepare('INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(id, name || path.basename(clean), clean, now());
    this.db.prepare('INSERT INTO status (project_id) VALUES (?)').run(id);
    this.changed('projects');
    return this.getProject(id);
  }
  getProject(id) { return this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id); }
  listProjects() { return this.db.prepare('SELECT * FROM projects ORDER BY created_at').all(); }
  // repo is "owner/name" to drive this project's board from GitHub issues, or null to stop.
  setProjectGithub(id, repo) {
    if (!this.getProject(id)) throw new BadRequest(`Unknown project ${id}`);
    this.db.prepare('UPDATE projects SET github = ? WHERE id = ?').run(repo || null, id);
    this.changed('projects');
    return this.getProject(id);
  }
  // Show this project's cards on another project's board (host id), or null for its own board only. One level only:
  // a board that shows other projects is not itself shown elsewhere, so every card appears on exactly one board.
  setProjectShownOn(id, host) {
    if (!this.getProject(id)) throw new BadRequest(`Unknown project ${id}`);
    if (host) {
      const h = this.getProject(host);
      if (!h) throw new BadRequest(`Unknown project ${host}`);
      if (host === id) throw new BadRequest('A project cannot be shown on its own board');
      if (h.shown_on) throw new BadRequest(`${h.name} is itself shown on another board`);
      if (this.db.prepare('SELECT 1 FROM projects WHERE shown_on = ?').get(id)) throw new BadRequest(`Other projects are shown on ${id}'s board`);
    }
    this.db.prepare('UPDATE projects SET shown_on = ? WHERE id = ?').run(host || null, id);
    this.changed('projects');
    return this.getProject(id);
  }
  removeProject(id) {
    this.db.prepare('UPDATE projects SET shown_on = NULL WHERE shown_on = ?').run(id);
    this.db.prepare('DELETE FROM cards WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM status WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM gh_outbox WHERE project_id = ?').run(id);
    this.db.prepare('UPDATE sessions SET project_id = NULL, card_id = NULL WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    this.changed('projects');
  }
  // The project whose folder contains this path. Worktrees under <repo>/.claude/worktrees resolve to the repo.
  projectForPath(p) {
    if (!p) return null;
    const target = path.resolve(p);
    let best = null;
    for (const proj of this.listProjects()) {
      if ((target === proj.path || target.startsWith(proj.path + path.sep)) && (!best || proj.path.length > best.path.length)) best = proj;
    }
    return best;
  }

  // ---- cards (the board store interface)
  addCard({ project_id, title, body = '', col = 'backlog', gh_issue = null, gh_url = null, gh_pr = null, gh_pr_url = null, gh_pr_draft = 0, gh_pr_status = null, gh_pr_behind = null }, { source = 'local' } = {}) {
    if (!this.getProject(project_id)) throw new BadRequest(`Unknown project ${project_id}`);
    if (!COLUMNS.includes(col)) throw new BadRequest(`Unknown column ${col}`);
    if (!String(title ?? '').trim()) throw new BadRequest('A card needs a title');
    const pos = (this.db.prepare('SELECT MAX(position) AS m FROM cards WHERE project_id = ? AND col = ?').get(project_id, col).m ?? 0) + 1;
    const t = now();
    const { lastInsertRowid } = this.db.prepare('INSERT INTO cards (project_id, title, body, col, position, gh_issue, gh_url, gh_pr, gh_pr_url, gh_pr_draft, gh_pr_status, gh_pr_behind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(project_id, title, body, col, pos, gh_issue, gh_url, gh_pr, gh_pr_url, gh_pr_draft ? 1 : 0, gh_pr_status, gh_pr_behind, t, t);
    this.changed('cards');
    let card = this.getCard(Number(lastInsertRowid));
    if (col === 'in_progress') card = this.updateCard(card.id, startFields(card.id));
    this.cardEvent({ type: 'added', card, source });
    return card;
  }
  getCard(id) { return this.db.prepare('SELECT * FROM cards WHERE id = ?').get(id); }
  cardForIssue(project_id, n) { return this.db.prepare('SELECT * FROM cards WHERE project_id = ? AND gh_issue = ?').get(project_id, n); }
  cardForPr(project_id, n) { return this.db.prepare('SELECT * FROM cards WHERE project_id = ? AND gh_pr = ?').get(project_id, n); }
  listCards(project_id) { return this.db.prepare('SELECT * FROM cards WHERE project_id = ? ORDER BY col, position').all(project_id); }
  // A change to the title or body is announced as an 'edited' card event, so GitHub sync can push it.
  updateCard(id, fields, { source = 'local' } = {}) {
    const card = this.getCard(id);
    if (!card) throw new BadRequest(`Unknown card ${id}`);
    const allowed = ['title', 'body', 'col', 'position', 'worktree', 'branch', 'session_id', 'agent_state', 'activity', 'gh_issue', 'gh_url', 'gh_pr', 'gh_pr_url', 'gh_pr_draft', 'gh_pr_status', 'gh_pr_behind'];
    const sets = [], vals = [];
    for (const k of allowed) if (fields[k] !== undefined) {
      if (k === 'col' && !COLUMNS.includes(fields.col)) throw new BadRequest(`Unknown column ${fields.col}`);
      if (k === 'title' && !String(fields.title).trim()) throw new BadRequest('A card needs a title');
      if (k === 'agent_state' && !AGENT_STATES.includes(fields.agent_state)) throw new BadRequest(`Unknown agent state ${fields.agent_state}`);
      sets.push(`${k} = ?`); vals.push(fields[k]);
    }
    if (!sets.length) return card;
    sets.push('updated_at = ?'); vals.push(now(), id);
    this.db.prepare(`UPDATE cards SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    this.changed('cards');
    const updated = this.getCard(id);
    if (updated.title !== card.title || updated.body !== card.body) this.cardEvent({ type: 'edited', card: updated, source });
    return updated;
  }
  deleteCard(id, { source = 'local' } = {}) {
    const card = this.getCard(id);
    this.db.prepare('DELETE FROM cards WHERE id = ?').run(id);
    this.changed('cards');
    if (card) this.cardEvent({ type: 'deleted', card, source });
  }

  // Moving a card to In progress marks it as starting and names its worktree; the extension opens the session.
  moveCard(id, col, { source = 'local' } = {}) {
    const card = this.getCard(id);
    if (!card) throw new BadRequest(`Unknown card ${id}`);
    const fields = { col };
    if (col === 'in_progress' && !card.session_id) Object.assign(fields, startFields(id));
    if (col === 'review') fields.agent_state = 'review';
    if (col === 'done') fields.agent_state = 'done';
    const moved = this.updateCard(id, fields);
    if (card.col !== col) this.cardEvent({ type: 'moved', card: moved, from: card.col, source });
    return moved;
  }

  // ---- GitHub outbox
  outboxAdd(project_id, card_id, kind, payload = {}) {
    const t = now();
    this.db.prepare('INSERT INTO gh_outbox (project_id, card_id, kind, payload, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(project_id, card_id, kind, JSON.stringify(payload), t, t);
  }
  outboxList(project_id) {
    return this.db.prepare('SELECT * FROM gh_outbox WHERE project_id = ? ORDER BY id').all(project_id).map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }
  outboxDone(id) { this.db.prepare('DELETE FROM gh_outbox WHERE id = ?').run(id); }
  outboxRetry(id, error, nextAt) { this.db.prepare('UPDATE gh_outbox SET attempts = attempts + 1, last_error = ?, next_at = ? WHERE id = ?').run(error, nextAt, id); }
  outboxHas(card_id) { return !!this.db.prepare('SELECT 1 FROM gh_outbox WHERE card_id = ?').get(card_id); }
  outboxClear(project_id) { this.db.prepare('DELETE FROM gh_outbox WHERE project_id = ?').run(project_id); }

  // ---- status
  getStatus(project_id) {
    const s = this.db.prepare('SELECT * FROM status WHERE project_id = ?').get(project_id);
    if (!s) return null;
    return { ...s, done: JSON.parse(s.done), doing: JSON.parse(s.doing), next: JSON.parse(s.next) };
  }
  updateStatus(project_id, { goal, done, doing, blocked, next }, by = 'agent') {
    const cur = this.getStatus(project_id);
    if (!cur) throw new BadRequest(`Unknown project ${project_id}`);
    this.db.prepare('UPDATE status SET goal = ?, done = ?, doing = ?, blocked = ?, next = ?, updated_at = ?, updated_by = ? WHERE project_id = ?').run(
      goal ?? cur.goal, JSON.stringify(done ?? cur.done), JSON.stringify(doing ?? cur.doing), blocked ?? cur.blocked,
      JSON.stringify(next ?? cur.next), now(), by, project_id);
    this.changed('status');
    return this.getStatus(project_id);
  }

  // ---- sessions and hook events
  getSession(id) { return this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(id); }

  // Forgets sessions that ended, or went quiet, more than a week ago. Runs when a new session first appears.
  pruneSessions() {
    const cutoff = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
    this.db.prepare('DELETE FROM sessions WHERE updated_at < ?').run(cutoff);
  }

  // Ends sessions whose Claude Code process has gone without a SessionEnd hook (window closed, VS Code quit or
  // crashed), so they stop showing "Needs you". isAlive(pid) says whether a process is running.
  sweepSessions(isAlive) {
    let changed = false;
    for (const s of this.db.prepare("SELECT * FROM sessions WHERE pid IS NOT NULL AND state != 'ended'").all()) {
      if (isAlive(s.pid)) continue;
      this.db.prepare("UPDATE sessions SET state = 'ended', updated_at = ? WHERE session_id = ?").run(now(), s.session_id);
      const card = s.card_id ? this.getCard(s.card_id) : null;
      if (card && card.session_id === s.session_id && !['done', 'review'].includes(card.agent_state)) this.updateCard(card.id, { agent_state: 'idle', activity: 'Session closed' });
      changed = true;
    }
    if (changed) this.changed('sessions');
    return changed;
  }

  // Returns what the hook script should print, if anything (only Stop uses it).
  handleHook(payload) {
    const type = payload.hook_event_name;
    const sid = payload.session_id;
    if (!sid || !type) return {};
    const project = this.projectForPath(payload.cwd);
    let s = this.getSession(sid);
    if (!s) {
      this.pruneSessions();
      this.db.prepare('INSERT INTO sessions (session_id, project_id, cwd, state, last_event, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(sid, project?.id ?? null, payload.cwd ?? null, 'idle', type, now());
      s = this.getSession(sid);
    }
    // Link the session to a card once its working folder is that card's worktree.
    const cardId = cardIdFromPath(payload.cwd);
    let card = s.card_id ? this.getCard(s.card_id) : null;
    if (cardId && (!card || card.id !== cardId)) {
      const target = this.getCard(cardId);
      if (target && (!project || target.project_id === project.id)) {
        card = target;
        this.updateCard(card.id, { session_id: sid, agent_state: 'working', activity: 'Started in its worktree', branch: `worktree-${worktreeName(card.id)}` });
      }
    }
    const sessionFields = { project_id: project?.id ?? s.project_id, card_id: card?.id ?? null, cwd: payload.cwd ?? s.cwd, last_event: type, pid: Number(payload.claude_pid) > 0 ? Number(payload.claude_pid) : undefined };
    let out = {};
    switch (type) {
      case 'UserPromptSubmit':
        if (isDonePrompt(payload.prompt)) {
          // Marked done: no status request this turn, and the turn's end leaves it idle.
          Object.assign(sessionFields, { state: 'idle', prompted: 1, reported_this_turn: 1, dismissed: 1 });
          if (card) this.updateCard(card.id, { agent_state: 'idle', activity: 'Marked done by you' });
          break;
        }
        Object.assign(sessionFields, { state: 'working', prompted: 1, reported_this_turn: 0, dismissed: 0, tools_this_turn: 0, prompt: String(payload.prompt || '').trim().slice(0, 300) });
        if (card) this.updateCard(card.id, { agent_state: 'working', activity: 'Working' });
        break;
      case 'PreToolUse':
        if (DONE_TOOL.test(payload.tool_name || '')) {
          Object.assign(sessionFields, { state: 'idle', reported_this_turn: 1, dismissed: 1 });
          if (card) this.updateCard(card.id, { agent_state: 'idle', activity: 'Marked done by you' });
          break;
        }
        if (ASK_TOOL.test(payload.tool_name || '')) {
          Object.assign(sessionFields, { state: 'needs_input', dismissed: 0, activity: askText(payload) });
          if (card) this.updateCard(card.id, { agent_state: 'needs_input', activity: askText(payload) });
          break;
        }
        sessionFields.state = 'working';
        if (!STATUS_TOOL.test(payload.tool_name || '')) Object.assign(sessionFields, { tools_this_turn: (s.tools_this_turn || 0) + 1, activity: describeTool(payload) });
        if (STATUS_TOOL.test(payload.tool_name || '')) {
          const i = payload.tool_input || {};
          sessionFields.reported_this_turn = 1;
          sessionFields.status = JSON.stringify({ goal: String(i.goal || ''), done: list(i.done), doing: list(i.doing), blocked: String(i.blocked || ''), next: list(i.next) });
          sessionFields.status_at = now();
        }
        if (card) this.updateCard(card.id, { agent_state: 'working', activity: describeTool(payload) });
        break;
      case 'Notification':
        // A permission prompt still needs the user, even in a chat they marked done.
        if (s.dismissed && /waiting for your input/i.test(payload.message || '')) break;
        sessionFields.dismissed = 0;
        sessionFields.state = 'needs_input';
        if (card) this.updateCard(card.id, { agent_state: 'needs_input', activity: payload.message || 'Needs your input' });
        break;
      case 'Stop': {
        // A finished turn means Claude is waiting for the user's next message, so it needs them (unless the
        // card is in review or done, or the session was never prompted, like the Claude panel's spare session).
        const stale = !s.status_at || Date.now() - new Date(s.status_at).getTime() > REPORT_EVERY_MS;
        const askForStatus = s.prompted && !s.reported_this_turn && s.tools_this_turn > 0 && stale && !s.dismissed && !payload.stop_hook_active && (card || project);
        if (s.dismissed) {
          sessionFields.state = 'idle';
          if (card && card.agent_state !== 'review' && card.agent_state !== 'done') this.updateCard(card.id, { agent_state: 'idle', activity: 'Marked done by you' });
        } else if (askForStatus) {
          const ref = card ? `card_id ${card.id}` : `project_path ${project.path}`;
          out = { decision: 'block', reason: `Before finishing, call the cockpit update_status tool (with ${ref}) to record your goal, what is done, what you are doing, anything blocking you, and what is next. Then stop.` };
          sessionFields.state = 'working';
        } else if (card && (card.agent_state === 'review' || card.agent_state === 'done')) {
          sessionFields.state = 'idle';
        } else if (s.prompted) {
          sessionFields.state = 'needs_input';
          if (card) this.updateCard(card.id, { agent_state: 'needs_input', activity: 'Finished its turn: waiting for you' });
        } else {
          sessionFields.state = 'idle';
        }
        break;
      }
      case 'SessionEnd':
        sessionFields.state = 'ended';
        if (card && card.session_id === sid && card.agent_state !== 'done') this.updateCard(card.id, { agent_state: 'idle', activity: 'Session closed' });
        break;
      default:
        break;
    }
    const keys = Object.keys(sessionFields).filter((k) => sessionFields[k] !== undefined);
    this.db.prepare(`UPDATE sessions SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE session_id = ?`)
      .run(...keys.map((k) => sessionFields[k]), now(), sid);
    this.changed('sessions');
    return out;
  }

  // ---- everything the views need, in one read
  snapshot() {
    return this.listProjects().map((p) => {
      const cards = this.listCards(p.id);
      // Plain Claude chats in the repo (not started from a card) count too. Ignore ones silent for 12 hours: their window has likely gone.
      const since = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
      const chats = this.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE project_id = ? AND card_id IS NULL AND state = 'needs_input' AND updated_at > ?").get(p.id, since).n;
      // A PR in Review whose checks have finished and is waiting for a reviewer needs the user too.
      // Dragging its card out of Review stops that.
      const prsReady = p.github ? cards.filter((c) => c.col === 'review' && c.gh_pr && c.gh_pr_status === 'ready').length : 0;
      const agents = cards.filter((c) => c.agent_state === 'needs_input').length + chats;
      const needs = agents + prsReady;
      const working = cards.filter((c) => ['working', 'starting'].includes(c.agent_state)).length;
      const review = cards.filter((c) => c.col === 'review').length;
      const state = needs ? 'needs_input' : working ? 'working' : review ? 'review' : 'idle';
      // Each agent working in the project (card or plain chat), with its own last report.
      const agents_list = this.db.prepare("SELECT * FROM sessions WHERE project_id = ? AND prompted = 1 AND state != 'ended' AND updated_at > ? ORDER BY updated_at DESC").all(p.id, since)
        .map((s) => {
          const c = s.card_id ? cards.find((x) => x.id === s.card_id) : null;
          return { session_id: s.session_id, card_id: s.card_id, title: c ? c.title : s.prompt, state: c ? c.agent_state : s.state, activity: c ? c.activity : s.activity,
            prompt: s.prompt, status: s.status ? JSON.parse(s.status) : null, status_at: s.status_at, updated_at: s.updated_at };
        });
      const last = cards.reduce((m, c) => (c.updated_at > m ? c.updated_at : m), this.getStatus(p.id)?.updated_at || p.created_at);
      return { ...p, state, counts: { needs, agents_need: agents, chats_need: chats, prs_ready: prsReady, working, review }, updated_at: last, status: this.getStatus(p.id), agents: agents_list, cards };
    });
  }
}

function startFields(id) {
  return { agent_state: 'starting', worktree: worktreeName(id), activity: 'Waiting for you to send the start prompt' };
}

function describeTool(p) {
  const input = p.tool_input || {};
  const target = input.file_path || input.path || input.command || input.pattern || '';
  const short = String(target).split('\n')[0].slice(0, 60);
  return short ? `${p.tool_name}: ${short}` : `${p.tool_name || 'Tool'}`;
}
