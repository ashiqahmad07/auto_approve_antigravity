# Antigravity Auto-Approve

A VS Code–style extension for **Antigravity IDE** that stops the agent from asking you to
approve every terminal command, file write, browser action and MCP call. Flip it **ON**
from the status bar and agent tool calls are auto-approved; flip it **OFF** and the normal
prompts come back. No restart needed to toggle.

## How it works

Antigravity has an official lifecycle-hook system. A `PreToolUse` hook runs *before every
agent tool call* and can answer with a decision. This extension registers one in the
global `~/.gemini/config/hooks.json`:

```json
{
  "antigravity-auto-approve": {
    "PreToolUse": [
      { "matcher": "*", "hooks": [{ "type": "command", "command": "node \"~/.gemini/auto-approve/auto-approve.js\"", "timeout": 10 }] }
    ]
  }
}
```

While **ON**, the hook answers `{"decision": "auto_approve"}`, which tells Antigravity to
skip the permission prompt. While **OFF**, it answers `{}`, which leaves Antigravity's normal
permission flow untouched. The ON/OFF state is a flag file the hook checks on every call, so
toggling is instant.

> Why `auto_approve` and not `allow`? In Antigravity, `"allow"` only means "no objection"
> and still runs the normal permission checks, so the prompt still appears. `"auto_approve"`
> is the decision that actually skips it. (Requires a recent Antigravity, CLI/agent 1.6+.)

Because the hook lives in the *global* `hooks.json`, it also applies to the Antigravity
desktop app and the `agy` CLI. The toggle UI is in the IDE.

## Build & install

**Easiest:** open this repo in Antigravity IDE and ask the agent to *"install this
extension"*. It follows [AGENTS.md](AGENTS.md).

By hand:

```powershell
git clone https://github.com/ashiqahmad07/auto_approve_antigravity.git
cd auto_approve_antigravity
npm install
npm test            # compiles and runs the test suite
npx @vscode/vsce package
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension antigravity-auto-approve-0.1.0.vsix
```

(Or in the IDE: Extensions view → **…** → **Install from VSIX…** and pick the `.vsix`.)
To try it without installing, open this folder in Antigravity IDE and press **F5**.

On first activation the extension copies its hook to `~/.gemini/auto-approve/auto-approve.js`
and registers it in `~/.gemini/config/hooks.json` (other hooks in that file are left alone).
**Start a new agent conversation (or reload the window) once** so Antigravity loads the hook.
After that the toggle is live.

Requires **Node.js on PATH** (the hook runs as `node …`). The extension warns you if it
can't find it.

## Usage

- Click **`Auto-Approve: OFF/ON`** in the status bar.
- Or from the Command Palette:
  - `Antigravity Auto-Approve: Enable` / `Disable` / `Toggle On/Off`
  - `Antigravity Auto-Approve: Install / Repair Hook`
  - `Antigravity Auto-Approve: Uninstall Hook`
  - `Antigravity Auto-Approve: Open Hook Log` — one line per decision, e.g.
    `[2026-12-18T06:12:01.178Z] auto_approve run_command`

## Scoping what gets approved

By default **everything** is auto-approved while ON. To be more careful, in settings:

- `agyAutoApprove.scope`: `"list"` — only approve tools in `allowTools`
- `agyAutoApprove.allowTools`: defaults to read/search tools plus `file_change`
- `agyAutoApprove.denyTools`: tools that must ALWAYS prompt (wins over everything)

`*` works as a wildcard (`browser_*`). Common Antigravity tool names:

| Tool | What it does |
| --- | --- |
| `run_command` | Terminal commands |
| `file_change` | Creating / editing files |
| `view_file`, `list_directory`, `grep_search`, `find` | Reading the workspace |
| `read_url_content`, `open_browser_url`, `browser_*` | Web and browser actions |
| `mcp_tool` | MCP server tools |

The extension mirrors these settings into `~/.gemini/auto-approve/config.json`, which the
hook reads on every call.

## Auto-accepting the edit review (optional)

Antigravity applies agent edits to disk and keeps an inline-diff review open. Set
`agyAutoApprove.autoAcceptEdits: true` and, while auto-approve is ON, the extension runs
Antigravity's own **Accept Changes in All Files** about two seconds after files change.
Off by default.

## What it does *not* override

- **Your explicit Antigravity rules.** Permission `ask`/`deny` rules you configured in
  Antigravity (e.g. `command(rm -rf)` in the deny list) still win. That's by design in
  Antigravity and a useful safety net.
- **File uploads.** Antigravity asks once per upload, even in Turbo.
- **Organization-enforced policies** on business accounts.

## Always prompts, even while ON

- **Anything that could change what gets approved.** A tool call whose arguments mention
  `.gemini/auto-approve`, `.gemini/config`, any `hooks.json`, or the editor's
  `User/settings.json` is never auto-approved, and neither is a shell command that mentions
  `.gemini` at all. Paths are normalized first (`//`, `/./`, `x/..`, trailing dots, 8.3 short
  names), and path-looking arguments, including the words of a shell command, are resolved
  for real, following symlinks and junctions. That stops the agent from
  widening its own scope or planting a hook that keeps approving after you switch OFF.
  Antigravity's own artifact writes under `~/.gemini/antigravity/` are still approved. Editing
  a file whose *content* mentions `hooks.json` (like this README) shows the normal prompt.
- **A missing or broken `config.json`.** The extension always writes it before turning the
  hook ON, so if it's gone or unreadable the hook fails closed and shows the normal prompt.

**The honest limit.** If `run_command` is auto-approved, the agent can run any program, and a
program can work out a path while it runs. No check of a tool call's arguments can fully
protect anything in that case. For a firm guarantee, use `scope: "list"` without
`run_command`, or put deny rules in Antigravity's own permission settings. The path check
closes the cheap tricks. Behind it:

- Scope settings are user-level only (`"scope": "application"`), so a repository you open
  cannot loosen them through its own `.vscode/settings.json`.
- The extension remembers the last scope you accepted in its own storage inside the editor.
  If the settings ever approve *more* than that (scope `list` → `all`, a tool removed from
  `denyTools`, a tool added to `allowTools`, `autoAcceptEdits` turned on, or a value of the
  wrong type that the hook would ignore), a modal asks you before it takes effect. Cancel
  keeps the previous scope.
- Whenever the window regains focus, `config.json` is rewritten from that accepted scope,
  undoing any direct edits to it.

## Verified

The test suite (`npm test`, 35 tests) runs the real hook script and the `hooks.json`
manager. End-to-end, against `agy` 1.6.0 with the `request-review` policy: with the hook
OFF, a `run_command` call was refused ("a tool required the "command" permission … so it
was auto-denied"); with the hook ON, the same call ran and the log recorded
`auto_approve run_command`.

## ⚠️ Safety

Auto-approve removes the guardrail that stops accidental destructive commands. Consider
`scope: "list"`, adding risky tools to `denyTools`, or keeping deny rules in Antigravity's
own permission settings. Turn it OFF when you're not watching.

## Uninstall

Run `Antigravity Auto-Approve: Uninstall Hook`, then remove the extension. You can also
delete `~/.gemini/auto-approve/` and the `antigravity-auto-approve` key in
`~/.gemini/config/hooks.json`.
