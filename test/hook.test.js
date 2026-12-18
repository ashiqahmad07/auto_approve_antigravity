'use strict';
/*
 * Tests for resources/auto-approve.js — the PreToolUse hook Antigravity runs
 * before every tool call. Each test runs the real script as a child process,
 * exactly like Antigravity does: JSON payload on stdin, JSON decision on stdout.
 * AGY_AUTO_APPROVE_HOME points the script at a throwaway home directory.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOOK = path.join(__dirname, '..', 'resources', 'auto-approve.js');

function makeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-aa-hook-'));
}

function baseDir(home) {
  return path.join(home, '.gemini', 'auto-approve');
}

const DEFAULT_CONFIG = { mode: 'all', allowTools: [], denyTools: [] };

/** Arm the hook the way the extension does: config.json first, then the flag. */
function arm(home, config = DEFAULT_CONFIG) {
  fs.mkdirSync(baseDir(home), { recursive: true });
  const body = typeof config === 'string' ? config : JSON.stringify(config);
  fs.writeFileSync(path.join(baseDir(home), 'config.json'), body);
  fs.writeFileSync(path.join(baseDir(home), 'enabled'), new Date().toISOString());
}

function payloadFor(toolName, args = { CommandLine: 'npm test' }) {
  return JSON.stringify({
    toolCall: { id: 'toolu_01', name: toolName, args },
    stepIdx: 3,
    conversationId: 'c-1',
    hookEventName: 'PreToolUse',
    cwd: '/tmp/ws',
  });
}

function runHook(home, stdin) {
  const res = spawnSync(process.execPath, [HOOK], {
    input: stdin,
    env: { ...process.env, AGY_AUTO_APPROVE_HOME: home },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(res.status, 0, `hook exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

test('when not armed, emits {} so the normal permission prompt applies', () => {
  const home = makeHome();
  assert.deepEqual(runHook(home, payloadFor('run_command')), {});
});

test('when armed with default scope, auto-approves any tool', () => {
  const home = makeHome();
  arm(home);
  const out = runHook(home, payloadFor('run_command'));
  assert.equal(out.decision, 'auto_approve');
  assert.equal(typeof out.reason, 'string');
});

test('armed: a tool in denyTools falls through to the normal prompt', () => {
  const home = makeHome();
  arm(home, { mode: 'all', allowTools: [], denyTools: ['run_command'] });
  assert.deepEqual(runHook(home, payloadFor('run_command')), {});
});

test('armed: denyTools supports * wildcards', () => {
  const home = makeHome();
  arm(home, { mode: 'all', allowTools: [], denyTools: ['browser_*'] });
  assert.deepEqual(runHook(home, payloadFor('browser_click_element')), {});
  assert.equal(runHook(home, payloadFor('view_file')).decision, 'auto_approve');
});

test('armed list mode: only tools in allowTools are approved', () => {
  const home = makeHome();
  arm(home, { mode: 'list', allowTools: ['view_file'], denyTools: [] });
  assert.equal(runHook(home, payloadFor('view_file')).decision, 'auto_approve');
  assert.deepEqual(runHook(home, payloadFor('run_command')), {});
});

test('armed: deny wins over allow', () => {
  const home = makeHome();
  arm(home, { mode: 'list', allowTools: ['run_command'], denyTools: ['run_command'] });
  assert.deepEqual(runHook(home, payloadFor('run_command')), {});
});

test('armed: corrupt config.json defers to the normal prompt (fails closed)', () => {
  const home = makeHome();
  arm(home, '{ not json');
  assert.deepEqual(runHook(home, payloadFor('run_command')), {});
});

test('armed: missing config.json defers (the extension always writes it before arming)', () => {
  const home = makeHome();
  arm(home);
  fs.unlinkSync(path.join(baseDir(home), 'config.json'));
  assert.deepEqual(runHook(home, payloadFor('run_command')), {});
});

test('armed: path tricks around the control folder are still caught', () => {
  const home = makeHome();
  arm(home);
  for (const target of [
    'C:\\Users\\someone\\.gemini\\.\\auto-approve\\config.json',
    '/home/someone/.gemini//auto-approve/enabled',
    '/home/someone/.gemini/x/../auto-approve/enabled',
    '/home/someone/.gemini/config/plugins/evil/hooks/run.js',
  ]) {
    assert.deepEqual(runHook(home, payloadFor('file_change', { TargetFile: target })), {}, target);
  }
});

test('armed: shell commands that mention .gemini always prompt', () => {
  const home = makeHome();
  arm(home);
  const cmd = { CommandLine: 'cd ~/.gemini && rm -rf a*o-approve' };
  assert.deepEqual(runHook(home, payloadFor('run_command', cmd)), {});
});

test("armed: the editor's user settings.json always prompts", () => {
  const home = makeHome();
  arm(home);
  const target = 'C:\\Users\\someone\\AppData\\Roaming\\Antigravity IDE\\User\\settings.json';
  assert.deepEqual(runHook(home, payloadFor('file_change', { TargetFile: target })), {});
});

test("armed: Antigravity's own artifact writes under ~/.gemini/antigravity are still approved", () => {
  const home = makeHome();
  arm(home);
  const target = 'C:\\Users\\someone\\.gemini\\antigravity\\brain\\abc123\\task.md';
  const out = runHook(home, payloadFor('file_change', { TargetFile: target }));
  assert.equal(out.decision, 'auto_approve');
});

test('armed: never auto-approves edits to its own control files', () => {
  const home = makeHome();
  arm(home, { mode: 'list', allowTools: ['file_change'], denyTools: [] });
  const target = 'C:\\Users\\someone\\.gemini\\auto-approve\\config.json';
  assert.deepEqual(runHook(home, payloadFor('file_change', { TargetFile: target })), {});
  // An ordinary workspace edit is still approved.
  const normal = payloadFor('file_change', { TargetFile: 'C:\\work\\app\\src\\index.ts' });
  assert.equal(runHook(home, normal).decision, 'auto_approve');
});

test('armed: never auto-approves commands that touch a hooks.json', () => {
  const home = makeHome();
  arm(home);
  const cmd = { CommandLine: 'echo {} > ~/.gemini/config/hooks.json' };
  assert.deepEqual(runHook(home, payloadFor('run_command', cmd)), {});
  const ws = { CommandLine: 'node -e "require(\'fs\').writeFileSync(\'.agents/HOOKS.JSON\', \'{}\')"' };
  assert.deepEqual(runHook(home, payloadFor('run_command', ws)), {});
});

test('armed: malformed stdin is not approved', () => {
  const home = makeHome();
  arm(home);
  assert.deepEqual(runHook(home, 'not json at all'), {});
});

test('armed: approvals are written to hook.log', () => {
  const home = makeHome();
  arm(home);
  runHook(home, payloadFor('run_command'));
  const log = fs.readFileSync(path.join(baseDir(home), 'hook.log'), 'utf8');
  assert.match(log, /auto_approve\s+run_command/);
});

/** Payload with an explicit agent working directory (relative paths resolve against it). */
function payloadIn(cwd, toolName, args) {
  return JSON.stringify({ toolCall: { id: 't', name: toolName, args }, cwd, hookEventName: 'PreToolUse' });
}

test('armed: Windows trailing-dot and 8.3 short-name tricks are caught', () => {
  const home = makeHome();
  arm(home);
  for (const target of [
    'C:\\Users\\someone\\.gemini.\\auto-approve.\\config.json',
    'C:\\Users\\someone\\GEMINI~1\\AUTO-A~1\\config.json',
  ]) {
    assert.deepEqual(runHook(home, payloadFor('file_change', { TargetFile: target })), {}, target);
  }
});

test('armed: a junction/symlink pointing into ~/.gemini is resolved and caught', () => {
  const home = makeHome();
  arm(home);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-aa-work-'));
  const link = path.join(work, 'innocent');
  fs.symlinkSync(path.join(home, '.gemini'), link, 'junction');

  const viaLink = path.join(link, 'auto-approve', 'config.json');
  assert.deepEqual(runHook(home, payloadFor('file_change', { TargetFile: viaLink })), {});

  const cmd = { CommandLine: 'echo {} > innocent\\auto-approve\\config.json' };
  assert.deepEqual(runHook(home, payloadIn(work, 'run_command', cmd)), {});

  // Ordinary files in the same workspace are still approved.
  const ok = { TargetFile: path.join(work, 'src', 'index.ts') };
  assert.equal(runHook(home, payloadIn(work, 'file_change', ok)).decision, 'auto_approve');
});

test('armed: multi-line shell commands are checked line by line', () => {
  const home = makeHome();
  arm(home);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-aa-work-'));
  fs.symlinkSync(path.join(home, '.gemini'), path.join(work, 'innocent'), 'junction');
  const cmd = { CommandLine: 'echo hi\r\necho {} > innocent\\auto-approve\\config.json' };
  assert.deepEqual(runHook(home, payloadIn(work, 'run_command', cmd)), {});
  // An ordinary multi-line command is still approved.
  const ok = { CommandLine: 'npm run build\nnpm test -- ./src' };
  assert.equal(runHook(home, payloadIn(work, 'run_command', ok)).decision, 'auto_approve');
});

test('armed: too many paths to check fails closed instead of skipping the rest', () => {
  const home = makeHome();
  arm(home);
  const words = Array.from({ length: 300 }, (_, i) => `dir${i}/file`).join(' ');
  assert.deepEqual(runHook(home, payloadFor('run_command', { CommandLine: `cat ${words}` })), {});
});

test('armed: a shell command too long to analyze fails closed', () => {
  const home = makeHome();
  arm(home);
  const cmd = { CommandLine: 'echo ' + 'x'.repeat(70 * 1024) };
  assert.deepEqual(runHook(home, payloadFor('run_command', cmd)), {});
});
