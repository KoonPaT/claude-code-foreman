# Sticky Sessions + opencode v2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the user choose, on first dispatch, between per-task opencode sessions and a sticky session id per repo, and make the plugin work against opencode 2.4.3's v2 API.

**Architecture:** Keep the MCP server's nine tools and the worktree/review loop. Replace the v1 HTTP transport in `server/opencode.ts` with v2 discovery, auth, and message parsing. In `server/tasks.ts`, map every handler to `/api/*`, then add deterministic sticky ids that are reset by delete-and-recreate. The skill asks for the mode once per conversation and passes `reuse` on every `start_task`.

**Tech Stack:** Node ≥ 23.6 (TypeScript type stripping, no dependencies), opencode 2.4.3 HTTP API, `node:test`, git worktrees.

**Spec:** `docs/superpowers/specs/2026-11-30-sticky-session-design.md`

## Global Constraints

- opencode **2.4.3** only; API paths are under `/api`, Basic auth is `opencode:<password>` from `~/.config/opencode/service.json`, and the server URL comes from `opencode service status`.
- Node ≥ 23.6, no npm dependencies, no build step.
- Windows: spawn `opencode` with `shell: true`; keep `windowsHide: true`.
- Keep exactly nine MCP tools. The only schema addition is `reuse` on `start_task`.
- Default mode is per-task (`reuse: false`); `FOREMAN_STICKY=1` changes the default.
- Do not change worktree create/merge/discard semantics or the safety promises (deny push/publish/sudo/rm -rf, external writes, interactive questions, readonly edits).
- Sticky mode is single-writer per slot; a running or unfinished slot must fail loudly, never reset silently.
- `FOREMAN_OPENCODE_URL` + optional `FOREMAN_OPENCODE_PASSWORD` must still work for tests and remote servers.

## Review Focus

- A custom `FOREMAN_OPENCODE_URL` pointing at a server with no auth: the adapter must not require or send a password.
- opencode service stopped or `service.json` missing: `ensureServer` must fail with a clear message within its timeout, not hang.
- Sticky dispatch while the slot session is running: must error and preserve the transcript, never delete under a live worker.
- Sticky dispatch while the slot still owns an unfinished worktree: must error and keep the branch metadata.
- A review dispatched in `<repo>.foreman/<slug>`: the repo key must normalize to the main repo so the review id stays fixed.

---

### Task 1: v2 transport and message parsing

**Files:**
- Modify: `server/opencode.ts`
- Test: `test/opencode.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `type Message = { type: string; text?: string; content?: Array<{ type: string; text?: string; name?: string; state?: { status?: string; error?: string } }>; finish?: string; error?: unknown }`
  - `deriveStatus(busy: boolean, messages: Message[]): StatusResult` (same statuses as today)
  - `serviceUrlFromStatus(stdout: string): string | undefined`
  - `baseUrl(): string`
  - `ensureServer(): Promise<void>`
  - `api<T>(method: string, path: string, opts?: { body?: unknown }): Promise<T>`
  - `parseModel(id: string): { providerID: string; modelID: string }` (unchanged)
  - `truncate(text: string, max?: number): string` (unchanged)

- [ ] **Step 1: Rewrite the failing status tests for v2 messages**

In `test/opencode.test.ts`, replace the `user`/`asst` fixtures with v2 shapes and keep the same assertions:

```ts
const user: Message = { type: "user", text: "go" };
const asst = (finish: string | undefined, ...texts: string[]): Message => ({
  type: "assistant",
  finish,
  content: texts.map((text) => ({ type: "text", text })),
});
```

Add:

```ts
test("serviceUrlFromStatus reads the only URL", () => {
  assert.equal(serviceUrlFromStatus("http://127.0.0.1:28894\n"), "http://127.0.0.1:28894");
  assert.equal(serviceUrlFromStatus("not running"), undefined);
});

test("ensureServer fails fast for an unreachable custom URL", async () => {
  process.env.FOREMAN_OPENCODE_URL = "http://127.0.0.1:1";
  process.env.FOREMAN_NO_SPAWN = "1";
  __resetTransportForTests();
  await assert.rejects(ensureServer(), /not reachable/);
  delete process.env.FOREMAN_OPENCODE_URL;
  delete process.env.FOREMAN_NO_SPAWN;
  __resetTransportForTests();
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/opencode.test.ts`
Expected: FAIL — `serviceUrlFromStatus` is not exported, and the v2 fixtures do not match `Message`.

- [ ] **Step 3: Implement the v2 transport in `server/opencode.ts`**

- Add `import { execFileSync } from "node:child_process"`, `readFileSync`, `homedir`, `join`.
- `Message` as defined above; `deriveStatus` reads `content[]` text parts, `finish`, and `error` exactly as the old logic did with `parts`/`info`.
- Keep `parseModel`, `truncate`, `TaskStatus`, `StatusResult`.
- Module cache `let cached: { url: string; password?: string } | undefined`.
- `baseUrl()` returns `cached?.url ?? process.env.FOREMAN_OPENCODE_URL ?? "http://127.0.0.1:4096"`.
- `serviceUrlFromStatus(stdout)` returns the first `https?://\S+` match or `undefined`.
- `ensureServer()`:
  - If `cached?.url` is set and `up()` succeeds, return.
  - If `FOREMAN_OPENCODE_URL` is set: set `cached = { url, password: process.env.FOREMAN_OPENCODE_PASSWORD }`; if `up()` fails and `FOREMAN_NO_SPAWN` is set, throw `` `opencode not reachable at ${url}` ``; otherwise throw the same after the check (no private spawn for a custom URL).
  - Else run `opencode service start` and `opencode service status` with `execFileSync(..., { encoding: "utf8", shell: process.platform === "win32", timeout: 30_000 })`; parse the URL; read `~/.config/opencode/service.json` for `password`; cache both.
  - Verify `up()` (`GET baseUrl() + "/doc"`, 2 s timeout); throw `` `could not start opencode service` `` on failure.
- `api()` sends `Authorization: Basic base64("opencode:" + password)` when `cached?.password` is set, `content-type` when a body exists, keeps the 30 s timeout and the existing error format. Drop the `directory` query option.
- Export `__resetTransportForTests()` that clears `cached` (used by tests that change `FOREMAN_OPENCODE_URL`).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/opencode.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/opencode.ts test/opencode.test.ts
git commit -m "feat: speak the opencode v2 API in the transport"
```

---

### Task 2: Port every task handler to v2

**Files:**
- Modify: `server/tasks.ts`
- Modify: `README.md`
- Test: `test/v2-api.test.ts` (create)

**Interfaces:**
- Consumes: `api`, `baseUrl`, `deriveStatus`, `parseModel` from Task 1.
- Produces (same public names/signatures as today unless noted):
  - `startTask(a: { prompt; model?; directory?; title?; agent?; worktree?; readonly? }): Promise<string>`
  - `statusOf(id: string): Promise<StatusResult & { directory: string }>`
  - `taskStatus`, `waitTask`, `sendMessage`, `listTasks`, `cancelTask`, `taskDetails`, `finishTask`
  - `permissions(readonly?: boolean): Array<{ action: string; resource: string; effect: "allow" | "deny" }>`
  - internal helpers: `getSession(id)`, `messagesOf(id)`, `createSession(body)`, `activeIds()`, `deleteSession(id)`
  - `type SessionInfo = { id: string; title: string; metadata?: Record<string, any>; location: { directory: string }; time: { created: number } }`

- [ ] **Step 1: Write the failing fake-v2 integration tests**

Create `test/v2-api.test.ts` with a small `node:http` server that answers the v2 routes in memory and records `{ method, path, body }`. Set `process.env.FOREMAN_OPENCODE_URL` and `FOREMAN_NO_SPAWN=1` in a `before` hook, and `DELETE /api/session/:id` removes the session. Routes: `GET /doc`, `GET/POST /api/session`, `GET/PATCH/DELETE /api/session/:id`, `POST /api/session/:id/prompt`, `POST /api/session/:id/interrupt`, `POST /api/session/:id/move`, `GET /api/session/:id/message`, `GET /api/session/:id/diff`, `GET /api/session/active`, `GET /api/model`, `GET /api/model/default`.

Tests (assert the recorded calls):

```ts
test("start_task creates a v2 session, prompts with the preamble, and watches the directory")
// POST /api/session body: title starts "[foreman] ", location.directory === d,
// metadata.foreman === true, permissions has {action:"*",resource:"*",effect:"allow"}
// no Authorization header (custom URL with no password)
// POST /api/session/:id/prompt body.text starts with the preamble and contains the prompt
// output contains `task_id: `, `watch: opencode`, `web: `

test("task_status maps the active map and assistant text")
// prime a session with finish "stop", text "done"
// expect "done"; prime active[id] = {type:"running"} → expect "running"

test("send_message prompts the same session without the preamble")
// expect POST /api/session/:id/prompt; body.text === message

test("list_tasks keeps only foreman sessions in this directory")
// one metadata.foreman session in d, one without metadata, one in another directory
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/v2-api.test.ts`
Expected: FAIL — the handlers still call v1 paths.

- [ ] **Step 3: Implement the v2 handlers in `server/tasks.ts`**

- `permissions(readonly)` returns the v2 rules: allow `*`, deny `question`, deny `external_directory`, deny each shell pattern, and deny `edit` for readonly.
- `getSession` → `GET /api/session/{id}` returns `.data`; `createSession` → `POST /api/session` returns `.data`; `activeIds` → `GET /api/session/active` returns `Object.keys(.data)`; `messagesOf` → `GET /api/session/{id}/message?limit=100&order=desc`, reverse `.data`; `deleteSession` → `DELETE`, ignore 404.
- `startTask`: create the session with `{ title: PREFIX + title, location: { directory }, metadata: { foreman: true, ...wt }, permissions: permissions(readonly), model: model ? { providerID, id: modelID } : undefined, agent }`; prompt with `{ text: PREAMBLE + "\n\n" + prompt }`. Watch line: `watch: opencode <directory> --session <id>`.
- `statusOf`: `busy = activeIds().has(id)`.
- `sendMessage`, `cancelTask` (`/interrupt`), `taskDetails` (map `content[]`, diff `.data[].file`), `listTasks` (`GET /api/session?limit=100`, filter `metadata.foreman` and directory/repo), `finishTask` unchanged except removing `/instance/dispose`.
- `listModels`: `GET /api/model` + `GET /api/model/default`, mark the default `(default)`, keep `FOREMAN_MODELS` favorites.
- Update the README requirements/watch lines to say opencode 2.x and `opencode <repo> --session <id>`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/v2-api.test.ts test/opencode.test.ts test/mcp.test.ts`
Expected: PASS.

- [ ] **Step 5: Run the existing e2e against real opencode**

Run: `$env:FOREMAN_E2E=1; node --test test/e2e.test.ts` (PowerShell)
Expected: PASS; the old per-task flow still works on 2.4.3.

- [ ] **Step 6: Commit**

```bash
git add server/tasks.ts README.md test/v2-api.test.ts
git commit -m "feat: port task handlers to the opencode v2 API"
```

---

### Task 3: Repo key and sticky ids

**Files:**
- Modify: `server/git.ts`
- Modify: `server/tasks.ts`
- Test: `test/git.test.ts`, `test/tasks.test.ts` (create)

**Interfaces:**
- Consumes: nothing new.
- Produces:
  - `repoRoot(directory: string): string` — the main repo root; falls back to `resolve(directory)`.
  - `stickySessionId(repoKey: string, slot: "w" | "r"): string` — `ses_foreman<sha1(repoKey)[0..16]><slot>`.

- [ ] **Step 1: Write the failing tests**

In `test/git.test.ts`:

```ts
test("repoRoot normalizes a linked worktree to the main repo", () => {
  // init repo r, commit; createWorktree(r, "x"); expect repoRoot(wt.worktree) === r
  // and repoRoot(r) === r
});

test("repoRoot falls back to the resolved directory outside git", () => {
  // mkdtemp without git; expect resolve(dir)
});
```

In `test/tasks.test.ts`:

```ts
test("stickySessionId is stable per repo and distinct per slot", () => {
  assert.equal(stickySessionId("C:\\repo", "w"), stickySessionId("C:\\repo", "w"));
  assert.notEqual(stickySessionId("C:\\repo", "w"), stickySessionId("C:\\repo", "r"));
  assert.notEqual(stickySessionId("C:\\repo", "w"), stickySessionId("C:\\other", "w"));
  assert.match(stickySessionId("C:\\repo", "w"), /^ses_foreman[0-9a-f]{16}w$/);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/git.test.ts test/tasks.test.ts`
Expected: FAIL — neither export exists.

- [ ] **Step 3: Implement**

- `repoRoot` runs `git -C <dir> rev-parse --git-common-dir` with `stdio: ["ignore","pipe","ignore"]`; `resolve(dir, out)` then `dirname`; `catch` returns `resolve(dir)`.
- `stickySessionId` uses `createHash("sha1").update(repoKey).digest("hex").slice(0, 16)`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/git.test.ts test/tasks.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/git.ts server/tasks.ts test/git.test.ts test/tasks.test.ts
git commit -m "feat: derive stable sticky session ids from the repo"
```

---

### Task 4: Sticky dispatch, reset, and finish cleanup

**Files:**
- Modify: `server/tasks.ts`
- Modify: `server/foreman.ts`
- Test: `test/v2-api.test.ts`, `test/mcp.test.ts`

**Interfaces:**
- Consumes: `repoRoot`, `stickySessionId`, the v2 helpers from Task 2.
- Produces:
  - `startTask` accepts `reuse?: boolean`.
  - `resetStickySession(o: { repo: string; slot: "w" | "r"; directory: string; title: string; metadata: Record<string, unknown>; model?: string; agent?: string; readonly?: boolean }): Promise<SessionInfo>`
  - `finishTask` clears sticky worktree metadata and moves the session to `metadata.repo` after a successful merge/discard.

- [ ] **Step 1: Write the failing tests**

In `test/v2-api.test.ts`:

```ts
test("sticky start_task reuses one id and resets the transcript")
// two startTask({... reuse:true}) in d → same task_id; recorded calls show
// DELETE /api/session/<id> then POST /api/session with id === task_id, fresh time.created,
// and the prompt; the fake server must keep only the new message.

test("sticky start_task refuses a running slot")
// prime active[id] = {type:"running"}; expect rejects with /still running/ and NO delete call.

test("sticky start_task refuses an unfinished worktree slot")
// session metadata has {worktree, branch}; expect rejects with /finish_task/ and NO delete.

test("sticky reset fails loudly if the session was not recreated")
// fake server returns the existing session on POST with the old created time;
// expect rejects with /reset failed/.
```

In `test/mcp.test.ts`, assert the `start_task` schema contains `reuse`:

```ts
const start = (await rpc("tools/list")).result.tools.find((t: any) => t.name === "start_task");
assert.ok(start.inputSchema.properties.reuse);
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/v2-api.test.ts test/mcp.test.ts`
Expected: FAIL — `reuse` is unknown and no sticky code exists.

- [ ] **Step 3: Implement sticky dispatch**

- In `startTask`: `const reuse = a.reuse ?? process.env.FOREMAN_STICKY === "1"`; `const repo = repoRoot(a.directory ?? process.cwd())`; keep the worktree creation before the session. For `reuse`, call `resetStickySession` with `{repo, slot: a.readonly ? "r" : "w", directory, title, metadata: { foreman: true, sticky: true, slot, repo, ...wt }, model: a.model, agent: a.agent, readonly: a.readonly}`; otherwise create as in Task 2.
- `resetStickySession`: compute the id; if `activeIds()` has it throw `` `sticky session ${id} is still running; wait for it or dispatch with reuse:false` ``; `getSession(id)` catching 404; if `metadata.worktree || metadata.branch` throw `` `sticky slot ${slot} has an unfinished task (${id}); call finish_task first` ``; `t0 = Date.now()`; delete; create with the id; fetch messages; throw `` `sticky reset failed for ${id}` `` unless `s.id === id`, `s.time.created >= t0`, and `messages.length === 0`.
- In `finishTask`, after a successful merge/discard and only when `metadata.sticky`: `PATCH /api/session/{id}` with metadata minus `worktree`/`branch`/`base`, then `POST /api/session/{id}/move` with `{ directory: metadata.repo }`; both best-effort (`catch {}`). On a merge conflict `mergeWorktree` throws before this block, so the session stays in the worktree.
- In `server/foreman.ts`, add to the `start_task` schema: `reuse: { type: "boolean", description: "reuse one fixed session id per repo (sticky mode); default from FOREMAN_STICKY" }`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/v2-api.test.ts test/mcp.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/tasks.ts server/foreman.ts test/v2-api.test.ts test/mcp.test.ts
git commit -m "feat: add opt-in sticky sessions with verified reset"
```

---

### Task 5: Teach the skill and verify on real opencode

**Files:**
- Modify: `skills/opencode-foreman/SKILL.md`
- Modify: `README.md`
- Test: `test/e2e.test.ts`

**Interfaces:**
- Consumes: `start_task({ reuse })` from Task 4.
- Produces: no code interface; the skill contract Claude follows.

- [ ] **Step 1: Add the failing e2e test**

In `test/e2e.test.ts`, add:

```ts
test("sticky mode keeps one id and clears context", T, async () => {
  const d = dir();
  const first = id(await startTask({ prompt: "Remember the secret word BANANA. Do not write any file. Reply with exactly: stored", model, directory: d, reuse: true }));
  await waitTask({ task_ids: [first], timeout_sec: 280 });
  const second = id(await startTask({ prompt: "Reply with the secret word from this conversation, or the single word UNKNOWN if you were not told one. Reply with the word only.", model, directory: d, reuse: true }));
  assert.equal(second, first);
  const out = await waitTask({ task_ids: [second], timeout_sec: 280 });
  assert.match(out, /: done/, await dump(second, out));
  assert.match(out, /UNKNOWN/);
  const review = id(await startTask({ prompt: "Reply with exactly: ok", model, directory: d, reuse: true, readonly: true }));
  assert.notEqual(review, first);
});
```

- [ ] **Step 2: Run it to verify it fails without the skill/doc change (sanity)**

Run: `$env:FOREMAN_E2E=1; node --test test/e2e.test.ts`
Expected: PASS on the code from Task 4; if it fails, fix the sticky code before touching docs.

- [ ] **Step 3: Update the skill**

Add a "Session mode" section before "The loop":

- Before the first dispatch in a conversation, ask the user once, in the same `AskUserQuestion` as the model question: **per-task** (default) or **sticky**.
- Use the chosen value as `reuse: false` or `reuse: true` on every `start_task` in that conversation. Do not ask again unless the user changes it.
- Recognize "ใช้ ssid เดิม", "sticky", "session เดิม" as sticky.
- In sticky mode: one write task at a time; call `finish_task` before the next dispatch in the same slot; the `watch:` id stays the same; review uses its own fixed id.
- If the user picks per-task, the current parallel/worktree behavior is unchanged.

Update the README "Watching workers" and add a "Session modes" section with the same rules and `FOREMAN_STICKY`.

- [ ] **Step 4: Run the full checks**

Run: `npm test`
Expected: PASS (e2e skipped).
Run: `$env:FOREMAN_E2E=1; node --test test/e2e.test.ts`
Expected: PASS.

- [ ] **Step 5: Refresh the repo graph**

Run: `graft build`
Expected: completes without errors.

- [ ] **Step 6: Commit**

```bash
git add skills/opencode-foreman/SKILL.md README.md test/e2e.test.ts
git commit -m "feat: let Claude ask per-task or sticky on first dispatch"
```
