# Sticky sessions + opencode v2 — Design

Date: 2026-11-30

## Intent

Watching a worker today means attaching to its session id. `start_task`
creates a new opencode session per task, so the id changes every task and the
user has to re-point their monitor each time. The user wants the option to
keep **one session id per repo**, cleared between tasks, so watching is a
single fixed id.

The user also wants to be asked which mode to use the first time Claude is
about to dispatch in a conversation, and to keep that choice for the rest of
the conversation. The current per-task mode stays available.

While checking feasibility, we found the adapter still speaks the opencode
**v1** HTTP API (`POST /session`, `/session/:id/prompt_async`). The installed
opencode is **2.4.3**, whose API is `/api/*` and requires auth; v1 calls now
return 405. So this work also ports the adapter to v2.

## Goals

1. On the first foreman dispatch in a Claude conversation, Claude asks the
   user: **per-task sessions** (current) or **sticky**.
2. In sticky mode the same session id is used for every write task in a repo,
   and another fixed id for review tasks. The id appears unchanged in every
   `watch:` line.
3. Sticky mode resets the session (empty context) before each new task, so
   old work does not leak into the next brief.
4. Per-task mode remains the default and behaves exactly as today.
5. The adapter works against opencode 2.4.3: v2 API, auth, worktrees, review,
   merge, permissions.

## Non-goals

- Parallel write tasks in sticky mode. One write slot per repo = one writer.
- Changing the worktree, permission, or review design.
- Supporting v1 and v2 at the same time. This is a v2-only port.
- A custom session store or a new database.

## Constraints discovered

- opencode v2: paths under `/api`, Basic auth as `opencode:<password>`.
  The password lives in `~/.config/opencode/service.json`; the server URL is
  printed by `opencode service status` (random port, not 4096).
- A session id can be chosen at create time, and `DELETE` followed by `POST`
  with the same id recreates an empty session with that id (verified on
  2.4.3).
- `/clear` in opencode is an alias of `/new`: it makes a **new** session, it
  does not reset the current one.
- A session is bound to one directory (`location.directory`). Worktree tasks
  therefore need the sticky session created in that worktree's directory.
- v2 prompts have no `system` field and no per-prompt model/agent. Model and
  agent are set on the session; the worker preamble must go into message text.
- v2 status is `GET /api/session/active` (`{data: {id: {type}}}`), and message
  text is in `content[]` for assistant messages, plain `text` for user ones.
- v2 permissions keep the same semantics with new field names:
  `{action, resource, effect}`. The actions the project needs exist:
  `*`, `question`, `external_directory`, `shell`, `edit`. Last matching rule
  wins; a `deny` anywhere denies the operation.
- The v2 CLI has no `attach`. With the background service the watch command is
  `opencode <repo> --session <id>` (auth is picked up from `service.json`).
  `--server <url>` needs `OPENCODE_PASSWORD` in the environment; only use it
  when `FOREMAN_OPENCODE_URL` points somewhere else.
- There is no per-directory `instance/dispose` in v2. `/api/location/reload`
  reloads every location and is too broad; `finish_task` drops the dispose
  call and relies on the existing `git worktree remove` fallback.

## Approaches considered

- **A. Env default + per-call flag** (chosen): `FOREMAN_STICKY` sets the
  default; `start_task({reuse})` overrides per task. Lets Claude honor the
  user's answer without a second tool, while keeping the old path.
- **B. Env only**: simplest, but a conversation cannot mix modes, and a
  worktree task or review while sticky is on has no escape hatch.
- **C. Separate `start_task_sticky` tool**: explicit, but doubles the tool
  surface and forces a skill branch for the same information.

## The mode UX (skill)

Add a "Session mode" section to `skills/opencode-foreman/SKILL.md`:

- Before the first `start_task` in a conversation, ask the user once:
  - **per-task** (default): new session per task; parallel tasks and worktrees;
    the id changes per task.
  - **sticky**: one fixed id per repo for writes and one for reviews; context
    clears before each task; one write task at a time; the watched id never
    changes.
- Use the answer for every `start_task` in that conversation via
  `reuse: false` / `reuse: true`. Do not ask again unless the user changes it.
- Recognize "ใช้ ssid เดิม", "sticky", "session เดิม" as sticky.

## How it works

### v2 adapter (`server/opencode.ts`)

- `baseUrl()`: `FOREMAN_OPENCODE_URL` if set (tests), else discover via
  `opencode service start` + `opencode service status`, cached.
- Auth: send `Authorization: Basic base64("opencode:" + password)`, password
  from `FOREMAN_OPENCODE_PASSWORD` or `~/.config/opencode/service.json`.
  If the URL responds without auth (fake test server), skip the header.
- `api()` appends `?directory=` only where the endpoint needs it; v2 takes
  location from the session, not a query on every call.
- Rewrite status/message parsing for v2 shapes (`active`, assistant
  `content[]`, `finish`, user `text`); keep `deriveStatus` semantics
  (`running`, `done`, `needs_input`, `error`) and the `QUESTION:` convention.

### Sticky ids and reset (`server/tasks.ts`)

- Repo key = the main git repo root, not the literal `directory` argument.
  Run `git rev-parse --git-common-dir` in the task directory and take its
  parent (a linked worktree's common dir is `<repo>/.git`); fall back to the
  resolved directory when it is not a git repo. This makes a review launched
  in `<repo>.foreman/<slug>` hash to the same repo as the implementer.
- `write` id = `ses_foreman<sha1(repoKey)[0..16]>w`;
  `review` id = `ses_foreman<sha1(repoKey)[0..16]>r`.
- `start_task({reuse})`: `reuse` defaults to `FOREMAN_STICKY === "1"`.
  - `reuse: false`: create a fresh session exactly as today.
  - `reuse: true`: pick the slot by `readonly`.
    - Refuse if that session is active ("sticky mode runs one task at a
      time") instead of resetting under a running worker.
    - Refuse if the slot's metadata still carries `branch`/`worktree` from an
      unfinished task: the user must `finish_task` first, otherwise the only
      record of that branch would be overwritten.
    - Otherwise DELETE, POST the same id, then **verify** the reset: the
      returned session must have a fresh `time.created` and zero messages.
      A failed delete is a hard error, never a silent "kept the transcript".
    - Create it in the task directory (worktree path when `worktree: true`),
      with the title prefix, metadata `{foreman, sticky, slot, repo, ...wt}`,
      permissions, model, and agent.
- Create the worktree before resetting, so the session is born in the
  directory the worker will use.
- `PREAMBLE` is prepended to the first prompt text (both modes); v2 has no
  `system` field.
- On a successful `finish_task` for a sticky session, move the session back to
  the repo root (`POST /api/session/{id}/move`) so the id stays valid and
  `list_tasks` does not see a dead directory. On a merge conflict the
  worktree is kept, so the session stays in it; the next successful
  `finish_task` does the move.
- `send_message` never resets; fix rounds keep context.

### Permissions on v2

Map the existing ruleset one-to-one:

| v1 | v2 |
| --- | --- |
| `{permission:"*", pattern:"*", action:"allow"}` | `{action:"*", resource:"*", effect:"allow"}` |
| `{permission:"question", ...deny}` | `{action:"question", resource:"*", effect:"deny"}` |
| `{permission:"external_directory", ...deny}` | `{action:"external_directory", resource:"*", effect:"deny"}` |
| `{permission:"bash", pattern:<deny glob>, ...}` | `{action:"shell", resource:<deny glob>, effect:"deny"}` |
| readonly `{permission:"edit", pattern:"*", action:"deny"}` | `{action:"edit", resource:"*", effect:"deny"}` |

The safety promises in the README (no push/publish/sudo/rm -rf, no edits
outside the task directory, no interactive prompts, readonly denies edits)
still hold. The shell deny list remains best-effort, as before.

### Watch line

`start_task` prints `watch: opencode <directory> --session <id>` and
`web: <baseUrl>`. In sticky mode both stay the same across tasks; in per-task
mode only the id changes. When `FOREMAN_OPENCODE_URL` is set, print
`--server <url>` and mention `OPENCODE_PASSWORD` instead of the default
service command.

### Unchanged behavior

- `task_status`, `wait_task`, `cancel_task`, `task_details`, `list_tasks`,
  `finish_task` keep their contracts; only the transport and ids change.
- Worktree create/merge/discard and the permission ruleset stay as they are.
- `list_tasks` keeps filtering `metadata.foreman === true` and the current
  directory/repo.

## Edge cases

- A TUI attached during a sticky reset sees the session disappear and be
  recreated. It should reconnect on refresh; the id is unchanged.
- Two Claude windows in the same repo in sticky mode share one slot and will
  collide. Sticky assumes one foreman per repo; the second dispatch fails
  loudly while the slot is active.
- An unfinished sticky task (branch/worktree still in metadata) blocks the
  next dispatch in that slot. The error tells Claude to `finish_task` first.
- The review slot may point at a worktree removed after merge; `finish_task`
  moves only the task's own session, so a stale review location is recreated
  at the next review dispatch (reset does not need the old location).
- If `opencode service` is not running, `ensureServer` starts it instead of
  spawning a private server. `FOREMAN_OPENCODE_URL` still bypasses discovery.
- A custom `FOREMAN_OPENCODE_URL` needs `OPENCODE_PASSWORD`; the watch line
  says so instead of hiding it.
- `git rev-parse` fails outside a git repo; the repo key falls back to the
  resolved directory and sticky still works.

## Testing

- Unit: sticky id derivation (stable, repo-scoped, slot-scoped, worktree
  normalization), v2 status parsing, permission mapping, preamble placement.
- MCP: tool list still has 9 tools; `start_task` schema includes `reuse`.
- E2E (real opencode 2.4.3): sticky write id is identical across two tasks and
  the second worker cannot recall the first task's file; review uses the
  review id; per-task mode still creates distinct ids; worktree merge still
  works; reset verification rejects a failed delete; the deny-list tests
  (push, escape write, QUESTION) still pass on the v2 ruleset.

## Decisions made

- Ask the mode once per conversation in the skill, not per task (user).
- Implement option A behind the ask (env default + per-call override).
- Sticky is serial per slot; the user accepted losing parallel writes.
- Review tasks get their own fixed id so monitoring stays stable for them too.
- v2-only: stop and revisit if the user's runtime turns out to be opencode v1.
- Repo key normalizes worktree paths via `git rev-parse --git-common-dir`.
- Reset is verified (fresh `time.created`, zero messages) and hard-fails.
- `finish_task` moves a sticky session only after a successful merge/discard.
- The v2 permission model maps 1:1; the safety promises are preserved.
- No `instance/dispose` in v2; drop it and keep the Windows removal fallback.
- The watch command is `opencode <repo> --session <id>` on the background
  service.
