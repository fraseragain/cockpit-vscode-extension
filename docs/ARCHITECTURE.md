# Architecture

```mermaid
flowchart LR
  subgraph VSCode["VS Code window (one per project)"]
    Ext["Cockpit extension<br/>board, side views, tab title"]
    Claude["Claude Code session<br/>(card worktree)"]
  end
  subgraph Daemon["cockpitd (localhost)"]
    API["HTTP API + SSE"]
    MCP["MCP server"]
    Hooks["/hooks"]
    Store[("SQLite store")]
    Sync["GitHubSync"]
  end
  GH["GitHub issues<br/>(gh CLI)"]

  Ext -- "REST / SSE" --> API
  Claude -- "hook events" --> Hooks
  Claude -- "update_status, move_card, ..." --> MCP
  API --> Store
  MCP --> Store
  Hooks --> Store
  Store -- "card events" --> Sync
  Sync -- "labels, open/close, create" --> GH
  GH -- "poll every minute" --> Sync
  Sync --> Store
  Ext -- "setContext cockpit.titleState" --> Title["window.title ${cockpitState}"]
```

GitHub pushes go through a durable outbox; sessions are swept when their Claude process dies.

```mermaid
flowchart LR
  Card["card added / moved / edited / deleted"] --> Outbox[("gh_outbox table")]
  Outbox -- "flush (each sync, or Sync now)" --> Push{"gh succeeds?"}
  Push -- yes --> Gone["row removed"]
  Push -- "no: retry 1, 2, 4 … 30 min" --> Outbox
  Push -- "10th failure" --> Gave["dropped, reported on the board"]
  Pull["pull every minute"] -. "skips cards with rows in the outbox" .-> Outbox
  Hook["hook (with CLAUDE_PID)"] --> Sessions[("sessions: state, own status, pid")]
  Sweep["sweep every 30 s: is pid alive?"] --> Sessions
```

```mermaid
flowchart TB
  ext["extension.js (activation)"] --> views["src/views.js<br/>webviews, status bar"]
  ext --> daemon["src/daemon.js<br/>API client, live stream"]
  ext --> projects["src/projects.js<br/>cards, sessions, repos, worktrees"]
  ext --> layout["src/layout.js"]
  ext --> github["src/github.js<br/>GitHub commands"]
  ext --> title["src/title.js<br/>tab title"]
  views & daemon & projects & layout & github & title --> state["src/state.js<br/>shared snapshot"]
  views -- postMessage --> media["media/*.js webviews<br/>(board, side, merge)"]
```

```mermaid
stateDiagram-v2
  [*] --> Backlog: open issue
  Backlog --> InProgress: label cockpit:in-progress
  InProgress --> Review: label cockpit:review
  Review --> Done: issue closed
  Done --> Backlog: issue reopened
```
