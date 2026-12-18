import * as vscode from 'vscode';
import * as path from 'path';
import { execFile } from 'child_process';
import * as hook from './hookManager';

let statusBar: vscode.StatusBarItem;
let editWatcher: vscode.FileSystemWatcher | undefined;
let acceptTimer: NodeJS.Timeout | undefined;

function settings() {
  return vscode.workspace.getConfiguration('agyAutoApprove');
}

/** Mirror the extension settings into the config file the hook reads. */
function syncConfig(): void {
  const cfg = settings();
  hook.writeConfig({
    mode: cfg.get<string>('scope', 'all') === 'list' ? 'list' : 'all',
    allowTools: cfg.get<string[]>('allowTools', []),
    denyTools: cfg.get<string[]>('denyTools', []),
  });
}

function refreshStatusBar(): void {
  const on = hook.isEnabled();
  statusBar.text = on ? '$(check) Auto-Approve: ON' : '$(circle-slash) Auto-Approve: OFF';
  statusBar.tooltip = on
    ? 'Antigravity agent tool calls are being auto-approved. Click to turn OFF.'
    : 'Antigravity permission prompts show normally. Click to turn ON.';
  statusBar.backgroundColor = on
    ? new vscode.ThemeColor('statusBarItem.warningBackground')
    : undefined;
  statusBar.show();
}

/**
 * Optional: auto-accept the agent's pending edit review. Antigravity applies
 * agent edits to disk and keeps a review (inline diff) open; its own
 * "Accept Changes in All Files" command clears it. Shortly after files change
 * on disk we run that command.
 */
function updateEditWatcher(): void {
  const wanted = hook.isEnabled() && settings().get<boolean>('autoAcceptEdits', false);
  if (wanted && !editWatcher) {
    editWatcher = vscode.workspace.createFileSystemWatcher('**/*', false, false, true);
    const schedule = () => {
      if (acceptTimer) {
        clearTimeout(acceptTimer);
      }
      acceptTimer = setTimeout(() => {
        acceptTimer = undefined;
        // Ignore failures: the command only exists inside Antigravity IDE.
        vscode.commands.executeCommand('antigravity.acceptAllChanges').then(undefined, () => undefined);
      }, 2000);
    };
    editWatcher.onDidChange(schedule);
    editWatcher.onDidCreate(schedule);
  } else if (!wanted && editWatcher) {
    editWatcher.dispose();
    editWatcher = undefined;
    if (acceptTimer) {
      clearTimeout(acceptTimer);
      acceptTimer = undefined;
    }
  }
}

function setEnabled(on: boolean): void {
  try {
    syncConfig();
    hook.setEnabled(on);
  } catch (err: any) {
    vscode.window.showErrorMessage(`Antigravity Auto-Approve: ${err?.message ?? err}`);
  }
  updateEditWatcher();
  refreshStatusBar();
}

/** The hook runs as `node ...`, so warn once if Node.js is not on PATH. */
function checkNodeOnPath(): void {
  execFile('node', ['--version'], { windowsHide: true, timeout: 10000 }, (err) => {
    if (err) {
      vscode.window.showWarningMessage(
        'Antigravity Auto-Approve: Node.js was not found on PATH. The hook runs with `node`, so install Node.js (https://nodejs.org) and restart Antigravity IDE.'
      );
    }
  });
}

export function activate(context: vscode.ExtensionContext): void {
  // 1. Hook script + scope config on disk.
  try {
    hook.ensureHookScript(path.join(context.extensionPath, 'resources', 'auto-approve.js'));
    syncConfig();
  } catch (err: any) {
    vscode.window.showErrorMessage(`Antigravity Auto-Approve setup failed: ${err?.message ?? err}`);
  }

  // 2. Register the hook in ~/.gemini/config/hooks.json (once, or to repair it).
  try {
    if (!hook.isHookInstalled()) {
      hook.installHook();
      vscode.window.showInformationMessage(
        'Antigravity Auto-Approve registered its hook in ~/.gemini/config/hooks.json. Start a new agent conversation (or reload the window) so Antigravity picks it up.',
        'Got it'
      );
    }
  } catch (err: any) {
    vscode.window.showWarningMessage(`Could not register the hook automatically: ${err?.message ?? err}`);
  }
  checkNodeOnPath();

  // 3. Status bar toggle.
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'agyAutoApprove.toggle';
  context.subscriptions.push(statusBar);
  refreshStatusBar();
  updateEditWatcher();

  // 4. Commands.
  context.subscriptions.push(
    vscode.commands.registerCommand('agyAutoApprove.toggle', () => setEnabled(!hook.isEnabled())),
    vscode.commands.registerCommand('agyAutoApprove.enable', () => setEnabled(true)),
    vscode.commands.registerCommand('agyAutoApprove.disable', () => setEnabled(false)),
    vscode.commands.registerCommand('agyAutoApprove.installHook', () => {
      try {
        hook.ensureHookScript(path.join(context.extensionPath, 'resources', 'auto-approve.js'));
        hook.installHook();
        vscode.window.showInformationMessage(
          'Hook installed/repaired. Start a new agent conversation (or reload the window) to pick it up.'
        );
      } catch (err: any) {
        vscode.window.showErrorMessage(`${err?.message ?? err}`);
      }
    }),
    vscode.commands.registerCommand('agyAutoApprove.uninstallHook', () => {
      try {
        hook.uninstallHook();
        hook.setEnabled(false);
        updateEditWatcher();
        refreshStatusBar();
        vscode.window.showInformationMessage('Hook removed from ~/.gemini/config/hooks.json.');
      } catch (err: any) {
        vscode.window.showErrorMessage(`${err?.message ?? err}`);
      }
    }),
    vscode.commands.registerCommand('agyAutoApprove.openLog', async () => {
      try {
        const doc = await vscode.workspace.openTextDocument(hook.paths().log);
        await vscode.window.showTextDocument(doc);
      } catch {
        vscode.window.showInformationMessage('No hook log yet — it appears after the first agent tool call while ON.');
      }
    })
  );

  // 5. Keep the hook's config in sync, and the status bar in sync with other windows.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('agyAutoApprove')) {
        syncConfig();
        updateEditWatcher();
        refreshStatusBar();
      }
    }),
    vscode.window.onDidChangeWindowState((s) => {
      if (s.focused) {
        updateEditWatcher();
        refreshStatusBar();
      }
    })
  );
}

export function deactivate(): void {
  editWatcher?.dispose();
  if (acceptTimer) {
    clearTimeout(acceptTimer);
  }
  // The ON/OFF flag is left as-is so the state survives reloads.
}
