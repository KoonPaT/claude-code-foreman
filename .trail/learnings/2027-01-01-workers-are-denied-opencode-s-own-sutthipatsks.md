---
title: "Workers are denied opencode's own API and session tools"
author: SutthipatSKS
date: 2027-01-01
branch: fix/deny-opencode-api
id: l-9cf2d529
scope: repo
status: active
src: agent
touches:
  - AGENTS.md
  - README.md
  - opencode.json
  - server/tasks.ts
  - test/v2-api.test.ts
  - test/git.test.ts
---

## Decided
Workers start from `* allow`, so opencode 2.7.0's new `opencode_api` action was open to them, readonly reviewers included. `permissions()` now denies it together with `opencode_session_create`, `opencode_session_prompt` and `opencode_session_interrupt`, because those tools reach the same sessions. Workers have no need to drive other sessions.

## Watch out
- This guards against accidents, not a determined worker: shell can still run `opencode api`.
- Checked against opencode's source and API schema only. The e2e suite has not been run on 2.7.0.
- `test/git.test.ts` "mergeWorktree aborts on conflict" fails on Windows with `core.autocrlf=true` (CRLF vs LF), unrelated to opencode.
