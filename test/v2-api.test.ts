import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureServer, __resetTransportForTests } from "../server/opencode.ts";
import { startTask, statusOf, sendMessage, listTasks, permissions, taskDetails } from "../server/tasks.ts";

type Session = {
  id: string;
  title: string;
  metadata?: Record<string, any>;
  permissions?: any[];
  location: { directory: string };
  time: { created: number };
  messages: any[];
};
type Call = { method: string; path: string; body?: any; authorization?: string };

const sessions = new Map<string, Session>();
const active = new Map<string, { type: string }>();
const calls: Call[] = [];
let server: ReturnType<typeof createServer>;
let seq = 0;

const json = (res: ServerResponse, status: number, body?: unknown) => {
  if (body === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const read = (req: IncomingMessage) =>
  new Promise<any>((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const t = Buffer.concat(chunks).toString();
      resolve(t ? JSON.parse(t) : undefined);
    });
  });

const mk = (body: any): Session => ({
  id: body.id ?? `ses_test${++seq}`,
  title: body.title ?? "",
  metadata: body.metadata,
  permissions: body.permissions,
  location: body.location,
  time: { created: Date.now() },
  messages: [],
});

before(async () => {
  server = createServer(async (req, res) => {
    const u = new URL(req.url!, "http://x");
    const p = u.pathname;
    const body = req.method === "POST" || req.method === "PATCH" ? await read(req) : undefined;
    calls.push({ method: req.method!, path: p + (u.search || ""), body, authorization: req.headers.authorization });

    if (p === "/doc") return json(res, 200, { ok: true });
    if (p === "/api/model") return json(res, 200, { data: [{ providerID: "p", modelID: "m" }] });
    if (p === "/api/model/default") return json(res, 200, { data: { providerID: "p", modelID: "m" } } );
    if (p === "/api/session/active") return json(res, 200, { data: Object.fromEntries(active) });
    if (p === "/api/session") {
      if (req.method === "GET")
        return json(res, 200, { data: [...sessions.values()].map(({ messages: _m, ...s }) => s) });
      if (req.method === "POST") {
        const existing = body.id ? sessions.get(body.id) : undefined;
        if (existing) return json(res, 200, { data: existing });
        const s = mk(body);
        sessions.set(s.id, s);
        return json(res, 200, { data: s });
      }
    }
    const m = p.match(/^\/api\/session\/([^/]+)(?:\/(.*))?$/);
    if (m) {
      const s = sessions.get(m[1]);
      if (!s) return json(res, 404, { error: "not found" });
      const sub = m[2] ?? "";
      if (sub === "" && req.method === "GET") return json(res, 200, { data: s });
      if (sub === "" && req.method === "DELETE") {
        sessions.delete(s.id);
        return json(res, 204);
      }
      if (sub === "" && req.method === "PATCH") {
        Object.assign(s, body);
        return json(res, 200, { data: s });
      }
      if (sub === "prompt" && req.method === "POST") {
        s.messages.push({ type: "user", text: body.text });
        return json(res, 204);
      }
      if (sub === "interrupt") return json(res, 204);
      if (sub === "move") {
        s.location = { directory: body.directory };
        return json(res, 204);
      }
      if (sub === "diff") return json(res, 200, { data: [] });
      if (sub === "message" && req.method === "GET") {
        const data = [...s.messages];
        if (u.searchParams.get("order") === "desc") data.reverse();
        return json(res, 200, { data });
      }
    }
    json(res, 404, { error: `no route ${req.method} ${p}` });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as AddressInfo;
  process.env.FOREMAN_OPENCODE_URL = `http://127.0.0.1:${addr.port}`;
  process.env.FOREMAN_NO_SPAWN = "1";
  delete process.env.FOREMAN_OPENCODE_PASSWORD;
  __resetTransportForTests();
  await ensureServer();
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  delete process.env.FOREMAN_OPENCODE_URL;
  delete process.env.FOREMAN_NO_SPAWN;
  __resetTransportForTests();
});

const dir = () => mkdtempSync(join(tmpdir(), "foreman-v2-"));
const idOf = (s: string) => s.match(/task_id: (\S+)/)![1];

test("start_task creates a v2 session, prompts with the preamble, and watches the directory", async () => {
  calls.length = 0;
  const d = dir();
  const out = await startTask({ prompt: "do the thing", directory: d, model: "p/m" });
  const id = idOf(out);

  const create = calls.find((c) => c.method === "POST" && c.path === "/api/session");
  assert.ok(create, "no create call");
  assert.match(create.body.title, /^\[foreman\] /);
  assert.deepEqual(create.body.location, { directory: d });
  assert.equal(create.body.metadata.foreman, true);
  assert.deepEqual(create.body.permissions[0], { action: "*", resource: "*", effect: "allow" });
  assert.deepEqual(create.body.model, { providerID: "p", id: "m" });
  assert.equal(create.authorization, undefined, "sent auth to a no-password server");

  const prompt = calls.find((c) => c.method === "POST" && c.path === `/api/session/${id}/prompt`);
  assert.ok(prompt, "no prompt call");
  assert.match(prompt.body.text, /^You are a worker dispatched by a foreman/);
  assert.match(prompt.body.text, /do the thing/);

  assert.match(out, /task_id: /);
  assert.match(out, /watch: opencode/);
  assert.match(out, /web: /);
});

test("task_status maps the active map and assistant text", async () => {
  const d = dir();
  const id = idOf(await startTask({ prompt: "go", directory: d }));
  assert.equal((await statusOf(id)).status, "running");

  const s = sessions.get(id)!;
  s.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] });
  assert.equal((await statusOf(id)).status, "done");

  active.set(id, { type: "running" });
  assert.equal((await statusOf(id)).status, "running");
  active.delete(id);
});

test("send_message prompts the same session without the preamble", async () => {
  const d = dir();
  const id = idOf(await startTask({ prompt: "go", directory: d }));
  calls.length = 0;

  await sendMessage({ task_id: id, message: "fix it" });

  const prompt = calls.find((c) => c.method === "POST" && c.path === `/api/session/${id}/prompt`);
  assert.ok(prompt, "no prompt call");
  assert.equal(prompt.body.text, "fix it");
});

test("list_tasks keeps only foreman sessions in this directory", async () => {
  const d = dir();
  const other = dir();
  const a = idOf(await startTask({ prompt: "a", directory: d }));
  const b = idOf(await startTask({ prompt: "b", directory: other }));
  sessions.set("ses_plain", {
    id: "ses_plain",
    title: "plain",
    location: { directory: d },
    time: { created: Date.now() },
    messages: [],
  });

  const prev = process.cwd();
  process.chdir(d);
  try {
    const out = await listTasks({});
    assert.match(out, new RegExp(a));
    assert.doesNotMatch(out, new RegExp(b));
    assert.doesNotMatch(out, /ses_plain/);
  } finally {
    process.chdir(prev);
  }
});

test("permissions deny dangerous shell commands and edits when readonly", () => {
  const r = permissions(true);
  assert.deepEqual(r[0], { action: "*", resource: "*", effect: "allow" });
  assert.ok(r.some((x) => x.action === "shell" && x.resource === "*git*push*" && x.effect === "deny"));
  assert.ok(r.some((x) => x.action === "edit" && x.resource === "*" && x.effect === "deny"));
  assert.ok(!permissions(false).some((x) => x.action === "edit"));
});

test("task_details renders a structured tool error", async () => {
  const d = dir();
  const id = idOf(await startTask({ prompt: "go", directory: d }));
  sessions.get(id)!.messages.push({
    type: "assistant",
    finish: "tool-calls",
    content: [{ type: "tool", name: "shell", state: { status: "error", error: { message: "Permission denied: shell" } } }],
  });

  const out = await taskDetails({ task_id: id });
  assert.match(out, /tool: shell error Permission denied: shell/);
});
