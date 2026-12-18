'use strict';
/*
 * Tests for src/hookManager.ts (compiled to out/hookManager.js): registering
 * the hook in ~/.gemini/config/hooks.json without disturbing anything else in
 * that file, and the live on/off flag. AGY_AUTO_APPROVE_HOME points everything
 * at a throwaway home directory.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hm = require('../out/hookManager.js');

const BUNDLED_HOOK = path.join(__dirname, '..', 'resources', 'auto-approve.js');

function useFreshHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-aa-mgr-'));
  process.env.AGY_AUTO_APPROVE_HOME = home;
  return home;
}

function hooksJsonPath(home) {
  return path.join(home, '.gemini', 'config', 'hooks.json');
}

function writeHooksJson(home, body) {
  fs.mkdirSync(path.dirname(hooksJsonPath(home)), { recursive: true });
  fs.writeFileSync(hooksJsonPath(home), typeof body === 'string' ? body : JSON.stringify(body));
}

function readHooksJson(home) {
  return JSON.parse(fs.readFileSync(hooksJsonPath(home), 'utf8'));
}

test('installHook creates hooks.json with a catch-all PreToolUse entry', () => {
  const home = useFreshHome();
  hm.installHook();
  const entry = readHooksJson(home)[hm.HOOK_NAME];
  assert.ok(entry, 'our named hook exists');
  const group = entry.PreToolUse[0];
  assert.equal(group.matcher, '*');
  assert.equal(group.hooks[0].type, 'command');
  assert.match(group.hooks[0].command, /^node ".*auto-approve\.js"$/);
});

test('installHook keeps other hooks in hooks.json untouched', () => {
  const home = useFreshHome();
  const other = { PostToolUse: [{ matcher: 'run_command', hooks: [{ command: './lint.sh' }] }] };
  writeHooksJson(home, { 'lint-checker': other });
  hm.installHook();
  const data = readHooksJson(home);
  assert.deepEqual(data['lint-checker'], other);
  assert.ok(data[hm.HOOK_NAME]);
});

test('installHook refuses to touch a hooks.json it cannot parse', () => {
  const home = useFreshHome();
  writeHooksJson(home, '{ broken');
  assert.throws(() => hm.installHook(), /hooks\.json/);
  assert.equal(fs.readFileSync(hooksJsonPath(home), 'utf8'), '{ broken');
});

test('installHook repairs a stale or disabled entry', () => {
  const home = useFreshHome();
  writeHooksJson(home, {
    [hm.HOOK_NAME]: {
      enabled: false,
      PreToolUse: [{ matcher: '*', hooks: [{ command: 'node "/old/path/auto-approve.js"' }] }],
    },
  });
  assert.equal(hm.isHookInstalled(), false);
  hm.installHook();
  assert.equal(hm.isHookInstalled(), true);
  const entry = readHooksJson(home)[hm.HOOK_NAME];
  assert.notEqual(entry.enabled, false);
  assert.equal(entry.PreToolUse[0].hooks[0].command, hm.hookCommand());
});

test('uninstallHook removes only our entry', () => {
  const home = useFreshHome();
  writeHooksJson(home, { 'lint-checker': { Stop: [] } });
  hm.installHook();
  assert.equal(hm.isHookInstalled(), true);
  hm.uninstallHook();
  assert.equal(hm.isHookInstalled(), false);
  assert.deepEqual(readHooksJson(home), { 'lint-checker': { Stop: [] } });
});

test('installHook reads hooks.json that starts with a UTF-8 BOM', () => {
  const home = useFreshHome();
  writeHooksJson(home, '﻿{"lint-checker": {"Stop": []}}');
  hm.installHook();
  assert.deepEqual(readHooksJson(home)['lint-checker'], { Stop: [] });
});

test('setEnabled flips the live flag', () => {
  useFreshHome();
  assert.equal(hm.isEnabled(), false);
  hm.setEnabled(true);
  assert.equal(hm.isEnabled(), true);
  hm.setEnabled(false);
  assert.equal(hm.isEnabled(), false);
});

test('describeWidening reports every way a new scope approves more', () => {
  const list = { mode: 'list', allowTools: ['view_file'], denyTools: ['run_command'] };
  assert.deepEqual(hm.describeWidening(list, list), []);
  assert.equal(hm.describeWidening(list, { ...list, mode: 'all' }).length, 1);
  assert.equal(hm.describeWidening(list, { ...list, denyTools: [] }).length, 1);
  assert.equal(hm.describeWidening(list, { ...list, allowTools: ['view_file', 'run_command'] }).length, 1);
});

test('describeWidening ignores changes that only narrow the scope', () => {
  const all = { mode: 'all', allowTools: [], denyTools: [] };
  assert.deepEqual(hm.describeWidening(all, { ...all, mode: 'list', allowTools: ['view_file'] }), []);
  assert.deepEqual(hm.describeWidening(all, { ...all, denyTools: ['run_command'] }), []);
  // allowTools are irrelevant in "all" mode, so adding them widens nothing.
  assert.deepEqual(hm.describeWidening(all, { ...all, allowTools: ['x'] }), []);
});

test('installed script + written config drive real hook decisions', () => {
  const home = useFreshHome();
  hm.ensureHookScript(BUNDLED_HOOK);
  hm.writeConfig({ mode: 'list', allowTools: ['view_file'], denyTools: [] });
  hm.setEnabled(true);

  const decide = (tool) => {
    const res = spawnSync(process.execPath, [hm.paths().script], {
      input: JSON.stringify({ toolCall: { name: tool, args: {} } }),
      env: { ...process.env, AGY_AUTO_APPROVE_HOME: home },
      encoding: 'utf8',
    });
    return JSON.parse(res.stdout);
  };
  assert.equal(decide('view_file').decision, 'auto_approve');
  assert.deepEqual(decide('run_command'), {});
});

test('normalizeScope keeps only well-typed values (what the hook will actually see)', () => {
  assert.deepEqual(
    hm.normalizeScope({ mode: 'LIST', allowTools: 'run_command', denyTools: ['a', 5, null], autoAcceptEdits: 'yes' }),
    { mode: 'all', allowTools: [], denyTools: ['a'], autoAcceptEdits: false }
  );
});

test('describeWidening catches a deny list replaced by a non-array value', () => {
  const prev = hm.normalizeScope({ mode: 'all', denyTools: ['run_command'] });
  const next = hm.normalizeScope({ mode: 'all', denyTools: 'run_command' });
  assert.equal(hm.describeWidening(prev, next).length, 1);
});

test('describeWidening treats turning on autoAcceptEdits as widening', () => {
  const prev = hm.normalizeScope({ mode: 'all', autoAcceptEdits: false });
  const next = hm.normalizeScope({ mode: 'all', autoAcceptEdits: true });
  assert.equal(hm.describeWidening(prev, next).length, 1);
  assert.deepEqual(hm.describeWidening(next, prev), []);
});
