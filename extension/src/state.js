// Shared state of this window's extension: the daemon's latest snapshot and the views showing it.
const vscode = require('vscode');
const path = require('path');

const S = {
  snapshot: [],
  mergeOrderAll: [], // one merge order across every repo Cockpit follows
  connected: false,
  views: [],
  statusItem: null,
  contextTab: 'architecture',
  extContext: null
};

function folders() { return (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath); }
function myProject() {
  const fs_ = folders();
  return S.snapshot.find((p) => fs_.some((f) => f === p.path || f.startsWith(p.path + path.sep))) || null;
}

/** The projects whose cards this window's board shows: its own, then any shown on it (e.g. a portal and a docs repo shown on the API's board). */
function boardProjects(mine) {
  return mine ? [mine, ...S.snapshot.filter((x) => x.shown_on === mine.id)] : [];
}


Object.assign(S, { folders, myProject, boardProjects });
module.exports = S;
