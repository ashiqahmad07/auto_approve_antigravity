'use strict';
/*
 * The extension's settings decide what gets auto-approved, so a workspace
 * (e.g. a cloned repo's .vscode/settings.json) must not be able to loosen them.
 * "application" scope makes VS Code ignore workspace and folder values.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const manifest = require(path.join(__dirname, '..', 'package.json'));

test('every agyAutoApprove setting is application-scoped', () => {
  const props = manifest.contributes.configuration.properties;
  const keys = Object.keys(props).filter((k) => k.startsWith('agyAutoApprove.'));
  assert.ok(keys.length > 0);
  for (const key of keys) {
    assert.equal(props[key].scope, 'application', `${key} must have "scope": "application"`);
  }
});
