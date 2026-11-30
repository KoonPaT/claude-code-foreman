import { test } from "node:test";
import assert from "node:assert/strict";
import { stickySessionId } from "../server/tasks.ts";

test("stickySessionId is stable per repo and distinct per slot", () => {
  assert.equal(stickySessionId("C:\\repo", "w"), stickySessionId("C:\\repo", "w"));
  assert.notEqual(stickySessionId("C:\\repo", "w"), stickySessionId("C:\\repo", "r"));
  assert.notEqual(stickySessionId("C:\\repo", "w"), stickySessionId("C:\\other", "w"));
  assert.match(stickySessionId("C:\\repo", "w"), /^ses_foreman[0-9a-f]{16}w$/);
});
