# opencode-foreman

A Claude Code plugin that makes Claude the **foreman** and
[opencode](https://opencode.ai) the **worker**. Claude splits work, briefs
opencode sessions, reviews their output, sends fixes back, and merges. The
heavy implementation tokens are spent on whatever model you run in opencode.

It ships:

- **An MCP server** (`server/foreman.ts`) with these tools:
  - `list_models`
  - `start_task`
  - `task_status`
  - `wait_task`
  - `send_message`
  - `list_tasks`
  - `cancel_task`
  - `task_details`
  - `finish_task`
- **The `opencode-foreman` skill**, which teaches Claude the
  dispatch → review → fix → merge loop. It is a replacement for
  subagent-driven development.

## Requirements

- Node ≥ 23.6. The server is plain `.ts` run by Node's built-in type
  stripping, with no npm dependencies and no build step.
- `opencode` 2.x on PATH, already working with your models. The plugin uses
  opencode's background service and the v2 API.
- git (for worktree tasks).

## Install

```
/plugin marketplace add KoonPaT/claude-code-foreman
/plugin install opencode-foreman@claude-code-foreman
```

Restart Claude Code. `/mcp` should then list `opencode-foreman`.

## How it works

- **The opencode server.** The MCP uses opencode's background service
  (`opencode service start` / `status`) and the password in
  `~/.config/opencode/service.json`. Workers survive Claude restarts, and
  several Claude windows share one server. Set `FOREMAN_OPENCODE_URL` (and
  `FOREMAN_OPENCODE_PASSWORD` when that server needs auth) to point at
  another server.
- **Tasks.** Each task is one opencode session, and the task id is the
  session id. Sessions are tagged (`[foreman] ` title prefix plus metadata),
  so `list_tasks` still works after a restart.
- **Status.** `start_task` and `send_message` return immediately.
  `wait_task` blocks until any of the given tasks finishes. A task's status
  is one of:
  - `running`
  - `done`
  - `needs_input`: the worker ended with a `QUESTION:` line
  - `error`
- **Permissions.** Workers run unattended with a per-session ruleset. The
  ruleset denies `git push`, `npm publish`, `sudo`, destructive `rm -rf`,
  writes outside the task directory, interactive questions, and opencode's
  own API and session tools (creating, prompting or interrupting other
  sessions). A denied command is reported back and never hangs the task.
  Your own opencode config is untouched. The deny list is best-effort, not
  a sandbox: a determined worker can still use the shell to write, push or
  reach opencode.
- **Worktrees.** With `worktree: true`, the task runs in its own git
  worktree at `<repo>/../<repo>.foreman/<slug>`, on the branch
  `foreman/<slug>`. `finish_task` merges or discards the branch and removes
  the worktree. A conflicting merge is aborted cleanly and the worktree is
  kept.

## Usage

Just ask Claude, naming a model if you want one:

> ใช้ opencode model opencodex/gpt-5.5 ทำหน้า login ตามแผนนี้ แล้วให้ opencode/big-pickle review

> Use opencode with opencodex/gpt-5.5 to implement the plan in docs/plan.md, two tasks in parallel.

If you name no model, Claude asks you to pick one. To control the choices,
set your favorites in `~/.claude/settings.json`:

```json
"env": { "FOREMAN_MODELS": "opencodex/gpt-6-luna,opencodex/tokenme/google/gemma-4-31b-it" }
```

`list_models` shows them first, under `favorites:`.

## Watching workers

Every `start_task` returns a `web:` URL and a `watch:` command for the new
session. Open the `web:` URL in a browser to watch the worker live, or run
the `watch:` command (`opencode <repo> --session <id>`) to attach.
`list_tasks` gives a quick summary of running and finished tasks.

## Session modes

Claude asks once per conversation which mode to use:

- **Per-task** (default): a new opencode session per task. Parallel tasks and
  per-task worktrees work as usual; the task id changes with each task.
- **Sticky**: one fixed session id per repo for writes and one for reviews.
  The transcript is cleared before each new task, so work never leaks, while
  the id and the `watch:` command stay the same. Sticky runs one write task at
  a time, so finish a task before dispatching the next.

Set `FOREMAN_STICKY=1` to make sticky the default when Claude does not choose.
`start_task` also takes `reuse: true|false` per task.

## Tests

```
npm test                                  # unit + MCP protocol + git tests
FOREMAN_E2E=1 FOREMAN_E2E_MODEL=<provider/model> node --test test/e2e.test.ts
```
The e2e defaults to the free `opencode/big-pickle` model; set
`FOREMAN_E2E_MODEL` when that model is not available in your opencode.

## License

[MIT](LICENSE)
