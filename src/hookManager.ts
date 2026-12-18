import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Manages the Antigravity side of the extension. No `vscode` import here, so it
 * can be unit-tested with plain Node.
 *
 *  - copies the bundled hook script to a stable location
 *  - registers/unregisters it as a named PreToolUse hook in the global
 *    ~/.gemini/config/hooks.json (read by Antigravity IDE, the Antigravity app
 *    and the agy CLI), leaving every other hook in that file untouched
 *  - flips the live "enabled" flag file the hook reads on every call
 *  - writes the scope config the hook reads
 */

/** Key of our entry in hooks.json. */
export const HOOK_NAME = 'antigravity-auto-approve';

export interface ScopeConfig {
  mode: 'all' | 'list';
  allowTools: string[];
  denyTools: string[];
}

/** All file locations. Resolved on every call so tests can swap the home dir. */
export function paths() {
  const home = process.env.AGY_AUTO_APPROVE_HOME || os.homedir();
  const baseDir = path.join(home, '.gemini', 'auto-approve');
  return {
    baseDir,
    flag: path.join(baseDir, 'enabled'),
    config: path.join(baseDir, 'config.json'),
    script: path.join(baseDir, 'auto-approve.js'),
    log: path.join(baseDir, 'hook.log'),
    hooksJson: path.join(home, '.gemini', 'config', 'hooks.json'),
  };
}

function ensureBaseDir(): void {
  fs.mkdirSync(paths().baseDir, { recursive: true });
}

/** The command Antigravity runs (via `cmd /c` on Windows, `sh -c` elsewhere). */
export function hookCommand(): string {
  return `node "${paths().script.split(path.sep).join('/')}"`;
}

/** Copy the bundled hook to the stable location (overwrite on each activation). */
export function ensureHookScript(bundledScript: string): void {
  ensureBaseDir();
  fs.copyFileSync(bundledScript, paths().script);
}

function readHooksJson(file: string): Record<string, any> {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '').trim();
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      return {};
    }
    throw err;
  }
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
    throw new Error('top level is not a JSON object');
  } catch (err: any) {
    // Never clobber a file we cannot understand.
    throw new Error(`Could not parse ${file}. Fix the JSON manually, then retry. (${err.message})`);
  }
}

/** Write via a temp file + rename so readers never see a half-written file. */
function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function writeHooksJson(file: string, data: Record<string, any>): void {
  writeJsonAtomic(file, data);
}

function ourEntry(): Record<string, any> {
  return {
    PreToolUse: [
      {
        matcher: '*',
        hooks: [{ type: 'command', command: hookCommand(), timeout: 10 }],
      },
    ],
  };
}

/** True only if our entry is present, enabled, and points at the current script. */
export function isHookInstalled(): boolean {
  try {
    const entry = readHooksJson(paths().hooksJson)[HOOK_NAME];
    return JSON.stringify(entry) === JSON.stringify(ourEntry());
  } catch {
    return false;
  }
}

/** Add (or repair) our entry. Other entries in hooks.json are left as they are. */
export function installHook(): void {
  const file = paths().hooksJson;
  const data = readHooksJson(file);
  data[HOOK_NAME] = ourEntry();
  writeHooksJson(file, data);
}

export function uninstallHook(): void {
  const file = paths().hooksJson;
  const data = readHooksJson(file);
  if (!(HOOK_NAME in data)) {
    return;
  }
  delete data[HOOK_NAME];
  writeHooksJson(file, data);
}

/** Live on/off — the hook checks this flag on every call, no restart needed. */
export function setEnabled(on: boolean): void {
  ensureBaseDir();
  const { flag } = paths();
  if (on) {
    fs.writeFileSync(flag, new Date().toISOString(), 'utf8');
  } else if (fs.existsSync(flag)) {
    fs.unlinkSync(flag);
  }
}

export function isEnabled(): boolean {
  return fs.existsSync(paths().flag);
}

/** Everything the user has to accept: the hook's scope plus edit auto-accept. */
export interface AcceptedState extends ScopeConfig {
  autoAcceptEdits: boolean;
}

/**
 * Coerce raw settings into exactly what the hook will act on: `mode` is "list"
 * only if it is literally "list" (anything else means "all"), tool lists are
 * arrays of strings (anything else is dropped, as the hook would drop it).
 * Comparing normalized values keeps describeWidening and the hook in agreement.
 */
export function normalizeScope(raw: {
  mode?: unknown;
  allowTools?: unknown;
  denyTools?: unknown;
  autoAcceptEdits?: unknown;
}): AcceptedState {
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  return {
    mode: raw.mode === 'list' ? 'list' : 'all',
    allowTools: strings(raw.allowTools),
    denyTools: strings(raw.denyTools),
    autoAcceptEdits: raw.autoAcceptEdits === true,
  };
}

/**
 * Every way `next` would auto-approve more than `prev` (empty = not wider).
 * Both sides are normalized first. The extension asks the user before applying
 * a wider scope, so a settings change nobody confirmed (e.g. made by the
 * agent) has no effect.
 */
export function describeWidening(
  prevRaw: Partial<AcceptedState>,
  nextRaw: Partial<AcceptedState>
): string[] {
  const prev = normalizeScope(prevRaw);
  const next = normalizeScope(nextRaw);
  const out: string[] = [];
  if (prev.mode === 'list' && next.mode === 'all') {
    out.push('scope changed from "list" to "all" (approve every tool)');
  }
  const nextDeny = new Set(next.denyTools);
  const unDenied = prev.denyTools.filter((t) => !nextDeny.has(t));
  if (unDenied.length) {
    out.push(`removed from denyTools: ${unDenied.join(', ')}`);
  }
  if (prev.mode === 'list' && next.mode === 'list') {
    const prevAllow = new Set(prev.allowTools);
    const added = next.allowTools.filter((t) => !prevAllow.has(t));
    if (added.length) {
      out.push(`added to allowTools: ${added.join(', ')}`);
    }
  }
  if (!prev.autoAcceptEdits && next.autoAcceptEdits) {
    out.push('autoAcceptEdits turned on (agent edits accepted automatically)');
  }
  return out;
}

/** Write the scope config the hook reads on every call (atomically: the hook
 *  fails closed on a corrupt file, so it must never see a partial write). */
export function writeConfig(config: ScopeConfig): void {
  writeJsonAtomic(paths().config, config);
}
