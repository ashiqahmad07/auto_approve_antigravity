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
 * Missing config -> the defaults (approve all, like the extension's defaults).
 * Unreadable/corrupt config -> null, and the caller defers (fails closed), so a
 * broken file can never silently widen a restricted setup.
 */
function loadConfig() {
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { mode: 'all', allowTools: [], denyTools: [] };
    }
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    return {
      mode: parsed.mode === 'list' ? 'list' : 'all',
      allowTools: Array.isArray(parsed.allowTools) ? parsed.allowTools : [],
      denyTools: Array.isArray(parsed.denyTools) ? parsed.denyTools : [],
    };
  } catch (_) {
    return null;
  }
}

/**
 * Never auto-approve a tool call that mentions this hook's own control files
 * (~/.gemini/auto-approve/...) or any hooks.json. Otherwise the agent could use
 * an approved tool to widen its own scope, or install a hook that keeps
 * approving after the user switches this OFF. Such calls get Antigravity's
 * normal prompt. Best-effort: it matches the text of the arguments, so a
 * deliberately obfuscated path is not caught.
 */
function touchesProtectedPath(args) {
  let text;
  try {
    text = JSON.stringify(args === undefined ? null : args);
  } catch (_) {
    return true;
  }
  text = text.toLowerCase().replace(/\\\\/g, '/');
  return text.includes('.gemini/auto-approve') || text.includes('hooks.json');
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
        safeLog(`defer        ${toolName || '(unknown tool)'} (config.json unreadable)`);
      } else if (touchesProtectedPath(toolCall.args)) {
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
