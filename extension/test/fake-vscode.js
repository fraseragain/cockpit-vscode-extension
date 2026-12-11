// A small stand-in for the VS Code API, enough to load the extension and drive it in tests.
// Every call that has an effect is recorded in `log`; answers to dialogs come from `answers`.
const Module = require('module');
const path = require('path');

const log = [];
const answers = { info: [], warning: [], quickPick: [] };
const settings = {};
const commands = new Map();
const providers = new Map();
let folders = [];

class Uri {
  constructor(fsPath, scheme = 'file') { this.fsPath = fsPath; this.scheme = scheme; }
  static file(p) { return new Uri(p); }
  static parse(s) { return new Uri(s, s.split(':')[0]); }
  static joinPath(base, ...parts) { return new Uri(path.join(base.fsPath, ...parts)); }
  toString() { return this.scheme === 'file' ? `file://${this.fsPath}` : this.fsPath; }
}
const event = () => () => ({ dispose() {} });
const config = (section) => ({
  get: (k) => settings[`${section}.${k}`],
  inspect: (k) => ({ globalValue: settings[`${section}.${k}`] }),
  update: async (k, v) => { settings[`${section}.${k}`] = v; log.push(['config', `${section}.${k}`, v]); }
});

const vscode = {
  Uri,
  ConfigurationTarget: { Global: 1 },
  StatusBarAlignment: { Left: 1 },
  ProgressLocation: { Notification: 15 },
  ViewColumn: { Active: -1 },
  TabInputTerminal: class {},
  workspace: {
    get workspaceFolders() { return folders.map((f) => ({ uri: Uri.file(f) })); },
    getConfiguration: config,
    createFileSystemWatcher: () => ({ onDidChange() {}, onDidCreate() {}, onDidDelete() {}, dispose() {} }),
    onDidChangeConfiguration: event(),
    onDidChangeWorkspaceFolders: event()
  },
  window: {
    registerWebviewViewProvider: (id, p) => { providers.set(id, p); return { dispose() {} }; },
    createStatusBarItem: () => ({ text: '', tooltip: '', show() {}, hide() {}, dispose() {} }),
    showInformationMessage: async (...a) => { log.push(['info', a[0]]); return answers.info.shift(); },
    showWarningMessage: async (...a) => { log.push(['warning', a[0]]); return answers.warning.shift(); },
    showErrorMessage: async (...a) => { log.push(['error', a[0]]); },
    setStatusBarMessage: (m) => { log.push(['status', m]); return { dispose() {} }; },
    showQuickPick: async (items) => { log.push(['quickPick', items]); return answers.quickPick.shift(); },
    withProgress: async (o, fn) => fn(),
    createTerminal: () => ({ show() {} }),
    tabGroups: { all: [] }
  },
  commands: {
    registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; },
    executeCommand: async (id, ...a) => { log.push(['command', id, ...a]); return commands.has(id) ? commands.get(id)(...a) : undefined; }
  },
  env: { openExternal: async (uri) => { log.push(['open', uri.toString()]); return true; } }
};

// require('vscode') anywhere in the extension gets this object.
const realResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return request === 'vscode' ? __filename : realResolve.call(this, request, ...rest);
};
module.exports = Object.assign(vscode, {
  _test: {
    log, answers, settings, commands, providers,
    setFolders(f) { folders = f; },
    reset() { log.length = 0; answers.info.length = 0; answers.warning.length = 0; answers.quickPick.length = 0; }
  }
});
