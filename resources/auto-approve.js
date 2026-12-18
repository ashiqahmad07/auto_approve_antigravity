#!/usr/bin/env node
/*
 * Antigravity Auto-Approve — PreToolUse hook
 *
 * Antigravity runs this script before every agent tool call (it is registered
 * in ~/.gemini/config/hooks.json) and passes a JSON payload on stdin:
 *   { "toolCall": { "name": "run_command", "args": {...} }, ... }
 *
 * When auto-approve is armed (a flag file exists) and the tool passes the scope
 * config, we print {"decision":"auto_approve"} so Antigravity skips its
 * permission prompt. Otherwise we print {} which leaves Antigravity's normal
 * permission flow untouched.
 *
 * Note: "auto_approve" (not "allow") is the decision that skips the prompt.
 * In Antigravity, "allow" only means "no objection" and still runs the normal
 * permission checks. Explicit deny rules you configured in Antigravity are
 * still honored.
 *
 * NO dependencies, so it runs with a bare `node auto-approve.js`. The extension
 * copies it to ~/.gemini/auto-approve/ and overwrites it on every activation.
 *
 * Control files (all under ~/.gemini/auto-approve/):
 *   enabled      -> presence means "armed". Toggled live by the extension.
 *   config.json  -> { mode: "all" | "list", allowTools: [], denyTools: [] }
 *   hook.log     -> one line per decision (capped in size)
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = process.env.AGY_AUTO_APPROVE_HOME || os.homedir();
const BASE_DIR = path.join(HOME, '.gemini', 'auto-approve');
const ENABLED_FLAG = path.join(BASE_DIR, 'enabled');
const CONFIG_PATH = path.join(BASE_DIR, 'config.json');
const LOG_PATH = path.join(BASE_DIR, 'hook.log');
const LOG_MAX_BYTES = 1024 * 1024;

// Never throw out of the hook: Antigravity must always get valid JSON back.
function safeLog(msg) {
  try {
    if (fs.existsSync(LOG_PATH) && fs.statSync(LOG_PATH).size > LOG_MAX_BYTES) {
      fs.writeFileSync(LOG_PATH, '');
    }
    fs.appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${msg}\n`);
  } catch (_) {
    /* ignore */
  }
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    // Guard: if nothing is piped, don't hang forever.
    const timer = setTimeout(() => resolve(data), 2000);
    try {
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        data += chunk;
      });
      process.stdin.on('end', () => {
        clearTimeout(timer);
        resolve(data);
      });
      process.stdin.on('error', () => {
        clearTimeout(timer);
        resolve(data);
      });
    } catch (_) {
      clearTimeout(timer);
      resolve(data);
    }
  });
}

/**
 * Missing or unreadable config -> null, and the caller defers (fails closed).
 * The extension always writes config.json before creating the enabled flag, so
 * a missing or broken file means tampering or a broken state, never "approve all".
 */
function loadConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return {
      mode: parsed.mode === 'list' ? 'list' : 'all',
      allowTools: Array.isArray(parsed.allowTools) ? parsed.allowTools : [],
      denyTools: Array.isArray(parsed.denyTools) ? parsed.denyTools : [],
    };
  } catch (_) {
    return null;
  }
}

/** Tools that run arbitrary shell text. */
const SHELL_TOOLS = new Set(['run_command', 'send_command_input', 'shell_exec']);

/** Places that control what gets approved. Matched against normalized text. */
const PROTECTED = [
  '.gemini/auto-approve', // this hook's flag, config and script
  '.gemini/config', // global hooks.json, plugins (which can ship hooks), skills, MCP config
  'hooks.json', // any hooks file, including a workspace .agents/hooks.json
  '/user/settings.json', // the editor's user settings, where the scope settings live
];

/** Drop trailing dots/spaces from each path component (Windows ignores them). */
function trimComponents(p) {
  return p
    .split('/')
    .map((c) => (/^\.+$/.test(c) ? c : c.replace(/[. ]+$/, '')))
    .join('/');
}

/** Lowercase, forward slashes, trailing dots trimmed, and `//`, `/./`, `seg/..` collapsed. */
function normalizedText(args) {
  let text = JSON.stringify(args === undefined ? null : args).toLowerCase();
  text = trimComponents(text.replace(/\\\\/g, '/').replace(/\/{2,}/g, '/'));
  let prev;
  do {
    prev = text;
    text = text.replace(/\/\.(?=\/)/g, '').replace(/\/[^/"'\s]+\/\.\.(?=\/)/g, '');
  } while (text !== prev);
  return text;
}

/**
 * Never auto-approve a tool call that could change what this hook approves:
 * its own control files, any hooks.json, the global Antigravity config folder,
 * or the editor's user settings. Shell commands that mention `.gemini` at all
 * also always prompt. Otherwise the agent could use an approved tool to widen
 * its own scope, or plant a hook that keeps approving after the user switches
 * this OFF. Such calls get Antigravity's normal prompt.
 *
 * Best-effort: it matches text, so a shell command that builds a path at run
 * time can get past it. The extension's confirm-before-widening check and its
 * config self-repair are the backstop.
 */
function touchesProtectedPath(toolName, args, cwd) {
  let text;
  try {
    text = normalizedText(args);
  } catch (_) {
    return true;
  }
  if (SHELL_TOOLS.has(toolName) && text.includes('.gemini')) return true;
  if (/gemini~\d/.test(text)) return true; // 8.3 short name of .gemini
  if (PROTECTED.some((p) => text.includes(p))) return true;

  // Resolve path-looking arguments for real, so links, junctions and short
  // names that point into the protected folders are caught too.
  const candidates = pathCandidates(toolName, args);
  if (candidates === null) return true; // can't check it all: fail closed
  const dirs = protectedDirs();
  for (const piece of candidates) {
    let real;
    try {
      real = canonicalPath(resolveCandidate(piece, cwd));
    } catch (_) {
      return true;
    }
    if (dirs.some((d) => real === d || real.startsWith(d + '/'))) return true;
    if (real.endsWith('/hooks.json') || real.endsWith('/user/settings.json')) return true;
  }
  return false;
}

/**
 * Canonical path: links/junctions followed and 8.3 names expanded via realpath
 * on the longest existing prefix, then forward slashes, lowercase, trailing
 * dots/spaces trimmed.
 */
function canonicalPath(p) {
  const tidy = (s) => trimComponents(s.replace(/\\/g, '/')).toLowerCase();
  let cur = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      return tidy(path.join(fs.realpathSync.native(cur), ...tail));
    } catch (_) {
      const parent = path.dirname(cur);
      if (parent === cur) return tidy(path.resolve(p));
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function protectedDirs() {
  return [path.join(HOME, '.gemini', 'auto-approve'), path.join(HOME, '.gemini', 'config')].map(canonicalPath);
}

function collectStrings(value, out) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => collectStrings(v, out));
}

const MAX_CANDIDATES = 256;
const MAX_SHELL_CHARS = 64 * 1024;

/**
 * Path-looking argument values; for shell tools, every word of every line.
 * Returns null when the arguments can't be fully checked (a shell command too
 * long to analyze, or more paths than the cap), and the caller fails closed.
 * Only non-shell multi-line or very long values (file contents) are skipped.
 */
function pathCandidates(toolName, args) {
  const shell = SHELL_TOOLS.has(toolName);
  const strings = [];
  collectStrings(args, strings);
  const out = [];
  for (const s of strings) {
    if (shell) {
      if (s.length > MAX_SHELL_CHARS) return null;
    } else if (s.length > 4096 || /[\r\n]/.test(s)) {
      continue; // file contents, not a path
    }
    const pieces = shell ? s.split(/[\s"'`<>|&;()=,]+/) : [s];
    for (const piece of pieces) {
      if (piece && (/[\\/]/.test(piece) || piece.startsWith('~'))) {
        out.push(piece);
        if (out.length > MAX_CANDIDATES) return null;
      }
    }
  }
  return out;
}

function resolveCandidate(piece, cwd) {
  if (piece === '~' || piece.startsWith('~/') || piece.startsWith('~\\')) {
    return path.join(HOME, piece.slice(1));
  }
  return path.resolve(typeof cwd === 'string' && cwd ? cwd : HOME, piece);
}

/** Exact match, or `*` as a wildcard (e.g. "browser_*"). */
function matches(pattern, toolName) {
  if (typeof pattern !== 'string') return false;
  if (!pattern.includes('*')) return pattern === toolName;
  const escaped = pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${escaped.join('.*')}$`).test(toolName);
}

function shouldApprove(toolName, config) {
  if (!toolName) return false;
  if (config.denyTools.some((p) => matches(p, toolName))) return false; // deny always wins
  if (config.mode === 'all') return true;
  return config.allowTools.some((p) => matches(p, toolName));
}

(async function main() {
  let out = {};
  try {
    // Always drain stdin so Antigravity never sees a broken pipe.
    const input = await readStdin();

    if (fs.existsSync(ENABLED_FLAG)) {
      let payload = {};
      try {
        payload = JSON.parse(input || '{}');
      } catch (_) {
        payload = {};
      }
      const toolCall = (payload && payload.toolCall) || {};
      const toolName = toolCall.name || '';
      const config = loadConfig();

      if (!config) {
        safeLog(`defer        ${toolName || '(unknown tool)'} (config.json missing or unreadable)`);
      } else if (touchesProtectedPath(toolName, toolCall.args, payload && payload.cwd)) {
        safeLog(`defer        ${toolName || '(unknown tool)'} (touches auto-approve control files)`);
      } else if (shouldApprove(toolName, config)) {
        out = {
          decision: 'auto_approve',
          reason: `Auto-approved by Antigravity Auto-Approve (${config.mode})`,
        };
        safeLog(`auto_approve ${toolName}`);
      } else {
        safeLog(`defer        ${toolName || '(unknown tool)'}`);
      }
    }
  } catch (err) {
    out = {};
    safeLog(`error        ${err && err.message ? err.message : err}`);
  }
  process.stdout.write(JSON.stringify(out));
  process.exit(0);
})();
