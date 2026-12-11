# Cockpit

Cockpit shows everything you need to run Claude Code agents across several repos in one window: a board per project, what each agent is doing, architecture diagrams and design screens, beside the Claude Code panel.

Each project is its own VS Code window, and macOS native tabs merge those windows into one, so the tab bar is the projects bar. Each card on the board runs as a Claude Code session in its own worktree under `.claude/worktrees/card-<id>`.

## Parts

- `daemon/`: a small local service (Node, built-in SQLite, no dependencies). Holds the board, status and sessions; receives Claude Code hook events; serves an MCP server that agents use to report status and move cards.
- `extension/`: the VS Code extension. Board in the top panel, Architecture / Screens and Agents views in the side bar, project switching, worktree cleanup.

## Requirements

- macOS, VS Code 1.110 or later, the Claude Code extension.
- Node.js 22.13 or later (`node --version`).
- The `claude` command on your PATH, so the MCP server can be registered.

## Install

```
cd ~/dev/cockpit
node daemon/bin/cockpit.js install
```

This:

1. adds Cockpit's hooks to `~/.claude/settings.json` (a backup is kept as `settings.json.before-cockpit`),
2. registers the `cockpit` MCP server for Claude Code (user scope),
3. adds a short Cockpit section to `~/.claude/CLAUDE.md` telling agents how to report,
4. links the extension into `~/.vscode/extensions`,
5. adds a login item so the daemon starts at login, and starts it now.

Then, in VS Code:

1. Reload each window (**Developer: Reload Window**).
2. Run **Cockpit: Set up layout** once. It turns on native tabs, makes macOS open VS Code windows as tabs, moves the panel to the top with the board in it, and adds the current repo. Quit and reopen VS Code afterwards.
3. Drag the **Architecture / Screens** and **Agents** views from the Cockpit activity bar icon into the secondary side bar on the right, once.
4. Open each other repo you want in Cockpit (File > Open Folder) and run **Cockpit: Add this repo**, or click **Add this repo** on its board.

## Using it

- **New card**: on the board. Drag it to **In progress** to start: Claude opens with "Work in a worktree named card-<id>, then: …" filled in. Read it and press Send.
- **Editing a card**: **Edit** on the card changes its title and description (cards that are only a PR take their title from the PR).
- **Done** shows the last 7 days; **Show N older** at the bottom of the column brings back the rest.
- **Switching projects**: click a tab, or ⌃⌥1 to ⌃⌥9. ⌃⌥N jumps to the next project that needs you.
- **Agents**: each agent (card or plain chat) has its own entry in the **Agents** view: its prompt, latest tool use and last report. Agents report through the `cockpit` MCP tools when they finish a piece of work. The Stop hook asks for a report only after a turn that used tools, and only if that agent has not reported for 15 minutes.
- **Closed windows**: a session whose Claude process has gone (window closed, VS Code quit) stops needing you within 30 seconds, even if Claude Code never said the session ended.
- **Cleanup**: **Cockpit: Clean up finished worktrees** removes worktrees and branches of Done cards and of cards that no longer exist.

### Tab titles

With native tabs, each project's tab title is its window title. Cockpit adds a `${cockpitState}` title variable that reads `🔴 Needs you · ` (or `🔴 2 need you · `) while an agent in that project is waiting for you, `🟢 Review · ` when a card is waiting for review, and nothing otherwise.

When you have finished with a chat, type **`/done`** in it (or tell Claude you're done; it calls the `mark_chat_done` tool). That chat stops counting as needing you, and is not asked for a status update, until you write to it again. Permission prompts still show. It does not move cards. `/done` is a Claude Code command that `cockpit install` writes to `~/.claude/commands/done.md` (`node daemon/bin/cockpit.js install-done` adds just that).

**Cockpit: Set up layout** turns this on. If you set up Cockpit before this existed, run **Cockpit: Show "Needs you" in tab titles** (or click **Show state in tabs** on the board) once. It sets the user setting `window.title` to `${cockpitState}${rootName}${separator}${activeEditorShort}`, or puts `${cockpitState}` in front of your own `window.title` if you have one.

### GitHub issues as the board

Click **Use GitHub issues** on a board (or run **Cockpit: Drive this board from GitHub issues**) to make that repo's open issues the cards. It uses your `gh` login (`gh auth status`).

| GitHub | Board |
|---|---|
| open issue, no Cockpit label | Backlog |
| label `cockpit:in-progress` | In progress (ready to start: **Open session** sends the start prompt) |
| label `cockpit:review` | Review |
| closed | Done |

- The daemon checks GitHub every minute (`githubPollSeconds` in `~/.cockpit/config.json`); **Sync** checks now.
- Moving a card, by you or by an agent's `move_card`, changes the labels and closes or reopens the issue at once.
- Changes wait in an outbox until GitHub has them. A failed push is retried (after 1, 2, 4 … up to 30 minutes, about 2½ hours in all), and at once when you press **Sync**; it survives restarts, and pulls leave that card alone meanwhile. The board shows how many changes are waiting and why.
- Editing a card's title or description edits its issue. New cards, including an agent's `add_card`, become issues. Deleting a card closes its issue as not planned.
- When you connect, Cockpit creates the two labels and an issue for each card not on GitHub yet (Done cards stay local).
- The start prompt names the issue and asks the agent to put `Closes #<n>` in its pull request.
- Open pull requests show in **Review**. A PR that closes a card's issue, or comes from a card's worktree branch (`worktree-card-<id>`), moves that card to Review once (its issue gets `cockpit:review`); move it back and it stays put. Any other open PR gets its own card in Review, which goes to Done when the PR is merged or closed and never creates an issue. Cards with a PR show a chip for the repo, a status chip and a **Review PR #n on GitHub** button that opens it in the browser. The Review column follows the merge order (below): the PR to merge first is at the top, numbered, then drafts, then cards without a PR.

### Merge order

The **Merge order** tab beside **Board** is a table of open pull requests in the order to merge them, for this repo or all repos that follow GitHub. The PR with the most recent commit comes first, with the PRs it needs pulled in just before it: a stacked PR (whose base branch is another open PR's branch) after the PR it builds on, and a PR whose description says "Needs owner/repo#N" (or "Depends on", "Blocked by", "After") after that PR. So the top row is what to merge first to land the latest work, and dependent PRs stay together. Status does not change the order; it is shown in each row. Drafts are left out. When the top PR is approved it is marked **Merge next**.

A PR in Review that is **Ready for review** (checks finished and passed, no conflicts, waiting for a reviewer) counts as needing you: its project's tab reads `🔴 PR ready · ` (or `🔴 3 PRs ready · `, or joins the `need you` count when an agent is waiting too). It stops once the PR is approved, merged or closed, or when you drag its card out of Review. Each row links to the PR on GitHub.
- **Cockpit: Stop following GitHub issues** keeps the cards and stops reading or changing GitHub.

## Uninstall

```
node daemon/bin/cockpit.js uninstall
```

Removes the hooks, MCP server, CLAUDE.md section, extension link and login item. Your board stays in `~/.cockpit` until you delete that folder.

## Development

```
node --test daemon/test extension/test
```

`daemon/test/cli.test.js` runs the setup CLI and hook script as real processes in a throwaway HOME, with fake `claude` and `launchctl` on PATH, so tests never touch your real setup. `extension/test` drives the extension against a stand-in for the VS Code API (`fake-vscode.js`) and a pretend daemon (`fake-daemon.js`), and runs the webview scripts against a stub DOM (`fake-dom.js`). Mermaid is bundled in `extension/media/vendor/` (see its README to update it).

## Licence

MIT. See [LICENSE](LICENSE). The bundled Mermaid is MIT too: see `extension/media/vendor/mermaid-LICENSE`.
