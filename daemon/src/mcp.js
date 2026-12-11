// A minimal MCP server over Streamable HTTP (JSON responses only), so agents can report status and move cards.
// Agents identify their card by the number in their worktree name: .claude/worktrees/card-<id>.

const PROTOCOL = '2025-06-18';

const list = { type: 'array', items: { type: 'string' } };
const TOOLS = [
  {
    name: 'get_card',
    description: 'Get the Cockpit card you are working on. Your card_id is the number in your worktree folder name (.claude/worktrees/card-<id>).',
    inputSchema: { type: 'object', properties: { card_id: { type: 'number' } }, required: ['card_id'] }
  },
  {
    name: 'update_status',
    description: 'Record where your work stands, at the end of every turn. Pass card_id if you are working on a card, otherwise project_path (the repo folder). Lists replace the previous values.',
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'number' }, project_path: { type: 'string' },
        goal: { type: 'string' }, done: list, doing: list, blocked: { type: 'string', description: 'What you need from the user, or empty' }, next: list
      }
    }
  },
  {
    name: 'set_activity',
    description: 'Set the one-line "what I am doing now" shown on your card.',
    inputSchema: { type: 'object', properties: { card_id: { type: 'number' }, text: { type: 'string' } }, required: ['card_id', 'text'] }
  },
  {
    name: 'move_card',
    description: 'Move your card to another column. Move it to review when your work is ready for the user to review.',
    inputSchema: { type: 'object', properties: { card_id: { type: 'number' }, column: { type: 'string', enum: ['backlog', 'in_progress', 'review', 'done'] } }, required: ['card_id', 'column'] }
  },
  {
    name: 'add_card',
    description: 'Add a follow-up card to the backlog of the same project as your card.',
    inputSchema: { type: 'object', properties: { card_id: { type: 'number' }, title: { type: 'string' }, body: { type: 'string' } }, required: ['card_id', 'title'] }
  },
  {
    name: 'mark_chat_done',
    description: 'Mark this chat as done in Cockpit, so it stops showing "Needs you" for it until the user writes again. Call it when the user says they are done or finished with this chat (or with you for now), then reply in one short line and stop. It does not move cards; use move_card for that.',
    inputSchema: { type: 'object', properties: { card_id: { type: 'number', description: 'Your card, if you are working on one' } } }
  },
  {
    name: 'request_input',
    description: 'Tell the user you are blocked and need a decision or information from them.',
    inputSchema: { type: 'object', properties: { card_id: { type: 'number' }, question: { type: 'string' } }, required: ['card_id', 'question'] }
  }
];

function requireCard(store, id) {
  const card = store.getCard(Number(id));
  if (!card) throw new Error(`No card ${id}. Check the number in your worktree folder name.`);
  return card;
}

function callTool(store, name, args = {}) {
  switch (name) {
    case 'get_card': {
      const c = requireCard(store, args.card_id);
      return { id: c.id, project: c.project_id, title: c.title, body: c.body, column: c.col, worktree: c.worktree };
    }
    case 'update_status': {
      let projectId;
      if (args.card_id !== undefined) {
        const c = requireCard(store, args.card_id);
        projectId = c.project_id;
        if (args.doing?.length) store.updateCard(c.id, { activity: args.doing[0] });
        if (args.blocked) store.updateCard(c.id, { agent_state: 'needs_input', activity: args.blocked });
      } else {
        const p = store.projectForPath(args.project_path);
        if (!p) throw new Error('Pass card_id, or project_path set to a repo Cockpit knows.');
        projectId = p.id;
      }
      const { goal, done, doing, blocked, next } = args;
      store.updateStatus(projectId, { goal, done, doing, blocked: blocked ?? '', next }, args.card_id ? `card ${args.card_id}` : 'agent');
      return 'Status recorded.';
    }
    case 'set_activity':
      store.updateCard(requireCard(store, args.card_id).id, { activity: String(args.text).slice(0, 200) });
      return 'Activity set.';
    case 'move_card':
      store.moveCard(requireCard(store, args.card_id).id, args.column);
      return `Card moved to ${args.column}.`;
    case 'add_card': {
      const c = requireCard(store, args.card_id);
      const n = store.addCard({ project_id: c.project_id, title: args.title, body: args.body || '' });
      return `Added card ${n.id}.`;
    }
    case 'mark_chat_done':
      // The PreToolUse hook for this call marks the exact session; this only updates the card.
      if (args.card_id !== undefined) store.updateCard(requireCard(store, args.card_id).id, { agent_state: 'idle', activity: 'Marked done by you' });
      return 'Marked done. Cockpit will not show "Needs you" for this chat until the user writes again. Reply in one short line and stop.';
    case 'request_input': {
      const c = requireCard(store, args.card_id);
      store.updateCard(c.id, { agent_state: 'needs_input', activity: String(args.question).slice(0, 200) });
      store.updateStatus(c.project_id, { blocked: args.question }, `card ${c.id}`);
      return 'The user has been told. Wait for their reply.';
    }
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}

// Handles one JSON-RPC message. Returns the response object, or null for notifications.
export function handleMcp(store, msg) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (id === undefined || id === null) return null; // notification, e.g. notifications/initialized
  switch (method) {
    case 'initialize':
      return reply({ protocolVersion: params?.protocolVersion || PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'cockpit', version: '0.1.0' } });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call':
      try {
        const out = callTool(store, params?.name, params?.arguments);
        return reply({ content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out) }] });
      } catch (e) {
        return reply({ content: [{ type: 'text', text: String(e.message || e) }], isError: true });
      }
    default:
      return fail(-32601, `Method not found: ${method}`);
  }
}
