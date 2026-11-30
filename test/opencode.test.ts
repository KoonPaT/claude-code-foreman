import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseModel,
  deriveStatus,
  truncate,
  serviceUrlFromStatus,
  ensureServer,
  __resetTransportForTests,
} from "../server/opencode.ts";
import type { Message } from "../server/opencode.ts";

const user: Message = { type: "user", text: "go" };
const asst = (finish: string | undefined, ...texts: string[]): Message => ({
  type: "assistant",
  finish,
  content: texts.map((text) => ({ type: "text", text })),
});

test("parseModel splits on first slash", () => {
  assert.deepEqual(parseModel("opencodex/9arm/qwen3.8-27b-fp8"), { providerID: "opencodex", modelID: "9arm/qwen3.8-27b-fp8" });
  assert.throws(() => parseModel("big-pickle"), /model must be provider\/model/);
});

test("deriveStatus running cases", () => {
  assert.deepEqual(deriveStatus(true, [user, asst("stop", "x")]), { status: "running" });
  assert.deepEqual(deriveStatus(false, [user]), { status: "running" });
  assert.deepEqual(deriveStatus(false, [user, asst("tool-calls")]), { status: "running" });
});

test("deriveStatus done / needs_input", () => {
  assert.deepEqual(deriveStatus(false, [user, asst("stop", "Done. Edited a.ts")]), { status: "done", message: "Done. Edited a.ts" });
  const t = "I read the spec.\nQUESTION: Which port?";
  assert.deepEqual(deriveStatus(false, [user, asst("stop", t)]), { status: "needs_input", question: "Which port?", message: t });
});

test("deriveStatus error", () => {
  const m: Message = { type: "assistant", error: { name: "ProviderAuthError" }, content: [] };
  const r = deriveStatus(false, [user, m]);
  assert.equal(r.status, "error");
  assert.match(r.message!, /ProviderAuthError/);
});

test("deriveStatus joins text parts", () => {
  assert.equal(deriveStatus(false, [user, asst("stop", "a", "b")]).message, "a\nb");
});

test("truncate", () => {
  const s = "\n…[truncated; use task_details]";
  const out = truncate("x".repeat(5000));
  assert.equal(out.length, 4000 + s.length);
  assert.ok(out.endsWith("…[truncated; use task_details]"));
  assert.equal(truncate("short"), "short");
});

test("deriveStatus: newer user message after a finished turn is running", () => {
  assert.deepEqual(deriveStatus(false, [user, asst("stop", "x"), user]), { status: "running" });
});

test("deriveStatus: length finish is an error", () => {
  assert.deepEqual(deriveStatus(false, [user, asst("length", "hit the output limit")]), {
    status: "error",
    message: "finish: length\nhit the output limit",
  });
});

test("deriveStatus: content-filter finish is an error", () => {
  assert.deepEqual(deriveStatus(false, [user, asst("content-filter", "blocked")]), {
    status: "error",
    message: "finish: content-filter\nblocked",
  });
});

test("deriveStatus: an idle message carries provider errors", () => {
  const idle: Message = {
    type: "idle",
    outcome: "failed",
    error: { type: "provider.no-route", message: "Model unavailable: opencode/big-pickle" },
  };
  const r = deriveStatus(false, [user, idle]);
  assert.equal(r.status, "error");
  assert.match(r.message!, /Model unavailable/);
});

test("deriveStatus: idle succeeded falls through to the assistant text", () => {
  const idle: Message = { type: "idle", outcome: "succeeded" };
  assert.deepEqual(deriveStatus(false, [user, asst("stop", "done"), idle]), { status: "done", message: "done" });
});

test("serviceUrlFromStatus reads the only URL", () => {
  assert.equal(serviceUrlFromStatus("http://127.0.0.1:28894\n"), "http://127.0.0.1:28894");
  assert.equal(serviceUrlFromStatus("not running"), undefined);
});

test("ensureServer fails fast for an unreachable custom URL", async () => {
  process.env.FOREMAN_OPENCODE_URL = "http://127.0.0.1:1";
  process.env.FOREMAN_NO_SPAWN = "1";
  __resetTransportForTests();
  try {
    await assert.rejects(ensureServer(), /not reachable/);
  } finally {
    delete process.env.FOREMAN_OPENCODE_URL;
    delete process.env.FOREMAN_NO_SPAWN;
    __resetTransportForTests();
  }
});
