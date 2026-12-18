# AGENTS.md — Antigravity Auto-Approve

Instructions for an AI agent (Antigravity / Gemini) working in this repository.

## What this repository is

A VS Code-style extension for **Antigravity IDE**. While the user has it switched ON, it
auto-approves the agent's tool-permission prompts (terminal commands, file edits, browser
actions, MCP tools). It works through Antigravity's official `PreToolUse` hook:

- `resources/auto-approve.js` is the hook. It reads the tool call as JSON on stdin and
  prints `{"decision":"auto_approve","reason":"..."}` while ON, or `{}` while OFF. It has
  no dependencies.
- On activation, the extension copies that script to `~/.gemini/auto-approve/auto-approve.js`
  and registers it under the key `antigravity-auto-approve` in the global
  `~/.gemini/config/hooks.json`.
- ON/OFF is the flag file `~/.gemini/auto-approve/enabled`. The hook checks it on every
  call, so toggling needs no restart.
- Scope settings (`agyAutoApprove.*`) are mirrored to `~/.gemini/auto-approve/config.json`.

## Task: install this extension for the user

Run these steps in order from the repository root. Stop and report to the user if any step
fails. Do not work around a failure by hand-editing `~/.gemini/config/hooks.json`.

1. **Check Node.js.** Run `node --version`. It must be v18 or newer. If Node is missing,
   stop and tell the user to install it from https://nodejs.org. The hook runs as `node …`
   and does nothing without it.
2. **Install dev dependencies.** Run `npm install`.
3. **Build and test.** Run `npm test`. Expected: `tests 32`, `pass 32`, `fail 0`. If any
   test fails, stop and show the user the failing test names.
4. **Package.** Run `npx --yes @vscode/vsce package`. Expected:
   `antigravity-auto-approve-0.1.0.vsix` appears in the repository root.
5. **Install into Antigravity IDE.**
   - Windows (PowerShell):
     `& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension "<absolute path to the .vsix>"`
   - Any OS, if that path does not exist: ask the user to open the Extensions view, click
     **…**, choose **Install from VSIX…**, and pick the `.vsix`.
   - Expected output includes `was successfully installed`. Lines that mention
     `antigravityAnalytics` are harmless noise.
6. **Tell the user what to do next.** Give them these three steps:
   1. Run **Developer: Reload Window**. On startup the extension registers its hook and
      shows **Auto-Approve: OFF** in the status bar.
   2. Click the status-bar item so it reads **ON**.
   3. Start a new agent conversation once, so Antigravity loads the new hook.

The extension starts OFF. Turning it ON is the user's choice; do not create the `enabled`
flag file yourself.

## Rules for changing this code

- **The hook decision must be `auto_approve`.** In Antigravity, `"allow"` only means "no
  objection" and still runs the normal permission checks, so the prompt still appears.
  Never change the decision to `allow`.
- **The hook must always exit 0 and print valid JSON.** When OFF, or when a tool is not in
  scope, print exactly `{}`. Antigravity parses hook output strictly, so unknown top-level
  keys make it fail.
- **Keep the safety exceptions.** Tests cover each of these; do not remove or weaken them.
  - **No agent self-escalation.** The hook must never auto-approve a tool call whose
    normalized arguments mention `.gemini/auto-approve`, `.gemini/config`, `hooks.json`, or
    `/user/settings.json`, nor a shell command that mentions `.gemini`. Path-looking
    arguments, including shell-command words, are resolved with `realpath`, so links,
    junctions and 8.3 names into those folders are caught too.
  - **Fail closed.** The hook must print `{}` when `config.json` is missing or cannot be
    parsed.
  - **User-only settings.** Every `agyAutoApprove.*` setting keeps
    `"scope": "application"`.
  - **Confirm before widening.** The extension must ask the user (modal) before applying a
    state wider than the last one they accepted (`describeWidening`, which includes turning on
    `autoAcceptEdits`). Both sides go through `normalizeScope` first, so the comparison sees
    exactly what the hook will act on.
  - **Self-repair.** The extension rewrites `config.json` from that accepted scope whenever
    the window regains focus.
- **Never remove or rewrite other entries in `~/.gemini/config/hooks.json`.** Only the
  `antigravity-auto-approve` key belongs to this extension. If the file is not valid JSON,
  refuse and report it; do not overwrite it. `src/hookManager.ts` already enforces this, and
  the tests cover it.
- **Keep `src/hookManager.ts` free of `vscode` imports**, so plain Node can test it.
- **Work test-first.** Add or adjust a test in `test/` before changing behavior, then run
  `npm test`. Tests point everything at a temporary home via `AGY_AUTO_APPROVE_HOME`; they
  never touch the real `~/.gemini`.

## Layout

| Path | Purpose |
| --- | --- |
| `resources/auto-approve.js` | The PreToolUse hook script (plain Node, no deps) |
| `src/hookManager.ts` | Installs/uninstalls the hook in `hooks.json`, ON/OFF flag, scope config |
| `src/extension.ts` | Status-bar toggle, commands, settings sync, optional edit auto-accept |
| `test/hook.test.js` | Runs the real hook script with stdin payloads |
| `test/hookManager.test.js` | `hooks.json` merge/repair/uninstall and an end-to-end decision check |

## Verifying against real Antigravity (optional)

The default `auto` agent mode runs safe commands without asking anyway, so force the
`request-review` policy to see the difference the hook makes. In a throwaway folder that
has this hook registered (in `.agents/hooks.json` or the global `hooks.json`), run:

```
agy --no-server --settings '{"agentMode":"","toolPermission":"request-review"}' -p "Use your run_command tool to run: echo PROBE > probe.txt"
```

- Hook OFF: stderr says the tool was auto-denied, and `probe.txt` is not created.
- Hook ON: `probe.txt` is created, and `~/.gemini/auto-approve/hook.log` records
  `auto_approve run_command`.

These runs use the user's Antigravity quota, so ask before running them.
