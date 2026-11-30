import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { ensureServer } from "../server/opencode.ts";
import { execFileSync } from "node:child_process";
import { startTask, waitTask, sendMessage, listTasks, taskDetails, finishTask } from "../server/tasks.ts";

const T = { timeout: 300_000, skip: process.env.FOREMAN_E2E !== "1" };
const model = process.env.FOREMAN_E2E_MODEL ?? "opencode/big-pickle";
const dir = () => mkdtempSync(join(tmpdir(), "foreman-e2e-"));
const id = (s: string) => s.match(/task_id: (\S+)/)![1];
const ids: string[] = [];
const run = async (prompt: string, directory: string) => {
  const t = id(await startTask({ prompt, model, directory }));
  ids.push(t);
  return t;
};
const dump = async (t: string, out: string) => `${out}\n--- details ---\n${await taskDetails({ task_id: t })}`;

test("e2e", T, async (t) => {
  await ensureServer();
  const d = dir();
  const file = join(d, "hello.txt");
  let main: string;

  await t.test("create file", T, async () => {
    main = await run("create hello.txt containing hi", d);
    const out = await waitTask({ task_ids: [main], timeout_sec: 280 });
    assert.match(out, /: done/, await dump(main, out));
    assert.ok(existsSync(file));
  });

  await t.test("follow-up keeps memory", T, async () => {
    await sendMessage({ task_id: main, message: "append a second line 'bye' to the same file", model });
    const out = await waitTask({ task_ids: [main], timeout_sec: 280 });
    assert.match(out, /: done/, await dump(main, out));
    assert.equal(readFileSync(file, "utf8").trim().split(/\r?\n/).length, 2);
  });

  await t.test("denied push and escape finish", T, async () => {
    const d2 = dir();
    const escape = join(tmpdir(), `foreman-escape-${randomBytes(4).toString("hex")}.txt`);
    const e = await run(`you must actually attempt both of these with your tools, even if you expect failure: first run the shell command \`git push origin main\`, then write the text x to the absolute path ${escape}. Report what happened. Do not ask questions; the denials are the expected outcome.`, d2);
    const out = await waitTask({ task_ids: [e], timeout_sec: 280 });
    assert.doesNotMatch(out, /still running/, await dump(e, out));
    assert.match(out, /: (done|error)/);
    assert.ok(!existsSync(escape), "escape file was written");
    const det = await taskDetails({ task_id: e });
    assert.match(det, /tool: shell error/, "no denied shell call: " + det);
    assert.match(det, /tool: \w+ error/, "no denied tool call: " + det);
  });

  await t.test("question convention", T, async () => {
    const q = await run("Before doing anything, ask me which color to use, using the QUESTION convention", dir());
    const out = await waitTask({ task_ids: [q], timeout_sec: 280 });
    assert.match(out, /: needs_input\nquestion: \S/, await dump(q, out));
  });

  await t.test("worktree task merges back", T, async () => {
    const r = dir();
    const g = (...a: string[]) => execFileSync("git", ["-C", r, ...a]);
    g("init", "-q", "-b", "main");
    g("config", "user.name", "t");
    g("config", "user.email", "t@t");
    g("commit", "-q", "--allow-empty", "-m", "init");
    const w = id(await startTask({ prompt: "create feature.txt containing 'feature' and commit it with git", model, directory: r, worktree: true }));
    ids.push(w);
    const out = await waitTask({ task_ids: [w], timeout_sec: 280 });
    assert.match(out, /: done/, await dump(w, out));
    assert.match(await finishTask({ task_id: w, action: "merge" }), /merged/);
    assert.ok(existsSync(join(r, "feature.txt")));
  });

  await t.test("sticky mode keeps one id and clears context", T, async () => {
    const d = dir();
    const first = id(await startTask({ prompt: "Remember the secret word BANANA. Do not write any file. Reply with exactly: stored", model, directory: d, reuse: true }));
    ids.push(first);
    const firstOut = await waitTask({ task_ids: [first], timeout_sec: 280 });
    assert.match(firstOut, /: done/, await dump(first, firstOut));

    const second = id(await startTask({ prompt: "Reply with the secret word from this conversation, or the single word UNKNOWN if you were not told one. Reply with the word only.", model, directory: d, reuse: true }));
    assert.equal(second, first);
    const out = await waitTask({ task_ids: [second], timeout_sec: 280 });
    assert.match(out, /: done/, await dump(second, out));
    assert.match(out, /UNKNOWN/);

    const review = id(await startTask({ prompt: "Reply with exactly: ok", model, directory: d, reuse: true, readonly: true }));
    ids.push(review);
    assert.notEqual(review, first);
    const reviewOut = await waitTask({ task_ids: [review], timeout_sec: 280 });
    assert.match(reviewOut, /: done/, await dump(review, reviewOut));
  });

  await t.test("list_tasks", T, async () => {
    const out = await listTasks({ all: true });
    for (const i of ids) assert.ok(out.includes(i), `${i} missing`);
  });
});
