import * as vscode from 'vscode';
import * as path from 'path';
import { execFile } from 'child_process';
import * as hook from './hookManager';

/** globalState key: the last scope the user accepted. Lives in the editor's
 *  own state store, which the agent's file tools don't edit, so it is the
 *  trusted copy that config.json is rebuilt from. */
const APPLIED_KEY = 'appliedScope';

let ctx: vscode.ExtensionContext;
let statusBar: vscode.StatusBarItem;
let editWatcher: vscode.FileSystemWatcher | undefined;
let acceptTimer: NodeJS.Timeout | undefined;
let confirming = false;

function settings() {
  return vscode.workspace.getConfiguration('agyAutoApprove');
}

/** The settings, normalized to exactly what the hook will act on. */
function wantedFromSettings(): hook.AcceptedState {
  const cfg = settings();
  return hook.normalizeScope({
    mode: cfg.get<unknown>('scope'),
    allowTools: cfg.get<unknown>('allowTools'),
    denyTools: cfg.get<unknown>('denyTools'),
    autoAcceptEdits: cfg.get<unknown>('autoAcceptEdits'),
  });
}

/** The last state the user accepted (the trusted copy), if any. */
function acceptedState(): hook.AcceptedState | undefined {
  const raw = ctx.globalState.get<Partial<hook.AcceptedState>>(APPLIED_KEY);
  return raw ? hook.normalizeScope(raw) : undefined;
}

function writeScope(s: hook.AcceptedState): void {
  hook.writeConfig({ mode: s.mode, allowTools: s.allowTools, denyTools: s.denyTools });
}

/**
 * Apply the settings to the hook's config.json. If they would approve MORE
 * than the last state the user accepted (including turning on
 * autoAcceptEdits), ask first (modal); on Cancel the previous state stays in
 * force. A first run has nothing to compare against.
 */
async function applySettings(): Promise<void> {
  const wanted = wantedFromSettings();
  const accepted = acceptedState();
  let next = wanted;

  const wider = accepted ? hook.describeWidening(accepted, wanted) : [];
  if (accepted && wider.length) {
    if (confirming) {
      return;
    }
    confirming = true;
    try {
      const choice = await vscode.window.showWarningMessage(
        'Antigravity Auto-Approve: the settings now approve MORE than before.',
        {
          modal: true,
          detail:
            wider.map((w) => `• ${w}`).join('\n') +
            '\n\nIf you did not make this change yourself (for example, the agent edited your settings), choose Cancel and the previous scope stays in force.',
        },
        'Apply'
      );
      if (choice !== 'Apply') {
        next = accepted;
      }
    } finally {
      confirming = false;
    }
  }

  writeScope(next);
  await ctx.globalState.update(APPLIED_KEY, next);
}

/** Rewrite config.json from the last accepted state, undoing any direct edits. */
function healConfig(): void {
  const accepted = acceptedState();
  if (accepted) {
    writeScope(accepted);
  }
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
  // Follows the ACCEPTED state, not the raw setting, so turning it on needs confirmation.
  const wanted = hook.isEnabled() && acceptedState()?.autoAcceptEdits === true;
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

async function setEnabled(on: boolean): Promise<void> {
  try {
    if (on) {
      // The hook fails closed without config.json, so make sure it is in place first.
      if (acceptedState()) {
        healConfig();
      } else {
        await applySettings();
      }
    }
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

function reportError(err: any): void {
  vscode.window.showErrorMessage(`Antigravity Auto-Approve: ${err?.message ?? err}`);
}

export function activate(context: vscode.ExtensionContext): void {
  ctx = context;
  const bundledHook = path.join(context.extensionPath, 'resources', 'auto-approve.js');

  // 1. Hook script on disk.
  try {
    hook.ensureHookScript(bundledHook);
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

  // 4. Scope config: apply the settings (asking first if they got wider while we were away).
  applySettings().catch(reportError);

  // 5. Commands.
  context.subscriptions.push(
    vscode.commands.registerCommand('agyAutoApprove.toggle', () => setEnabled(!hook.isEnabled())),
    vscode.commands.registerCommand('agyAutoApprove.enable', () => setEnabled(true)),
    vscode.commands.registerCommand('agyAutoApprove.disable', () => setEnabled(false)),
    vscode.commands.registerCommand('agyAutoApprove.installHook', () => {
      try {
        hook.ensureHookScript(bundledHook);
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

  // 6. React to settings changes; on focus, repair config.json and sync the status bar.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('agyAutoApprove')) {
        applySettings()
          .catch(reportError)
          .finally(() => {
            updateEditWatcher();
            refreshStatusBar();
          });
      }
    }),
    vscode.window.onDidChangeWindowState((s) => {
      if (s.focused) {
        try {
          healConfig();
        } catch (err: any) {
          reportError(err);
        }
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
