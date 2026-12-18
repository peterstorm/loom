# PR #406 remediation plan

- **Branch:** `feat/agy-worker-hook-receipt`
- **Review run:** `.claude/reviews/review-and-fix-runs/run.20261218-pr406`
  - locator `/home/peterstorm/dev/claude-plugins/loom-agy-hook-receipt/.claude/reviews/review-and-fix-runs/run.20261218-pr406`
  - result digest `0a302661496bac888ac104511110755b64b1aef64876885bca6514a75886c35a`
- **Frozen review scope (15 paths):**
  `docs/feature-guard-map.md`, `engine/src/core/agy-worker-receipt.ts`,
  `engine/tests/core/agy-worker-receipt.test.ts`,
  `engine/tests/fixtures/agy-test-env.ts`, `engine/tests/fixtures/fake-agy.ts`,
  `engine/tests/pi/agy-worker-boundary.test.ts`,
  `engine/tests/pi/agy-worker-e2e.test.ts`,
  `engine/tests/pi/agy-worker-tool.test.ts`,
  `engine/tests/pi/agy-worker.test.ts`, `pi/agy-worker-boundary.ts`,
  `pi/agy-worker-receipt.ts`, `pi/agy-worker-tool.ts`, `pi/agy-worker.ts`,
  `probes/antigravity-cli/spike/SPIKE.md`,
  `probes/antigravity-cli/spike/evidence/004-fail-closed-hook-receipt/verification.json`
- **Reviewer roster (7):** code-reviewer, silent-failure-hunter,
  pr-test-analyzer, type-design-analyzer, comment-analyzer,
  architecture-tech-lead, code-simplifier.
- **Result:** 0 emitted criticals, 0 surviving criticals, 0 refuted criticals,
  34 advisories.

## Surviving-critical dispositions

None. No Declared Repair Groups and no critical remediation checks are needed.

## Refuted-finding audit

None (there were no critical findings to refute).

## Advisory dispositions

Published in `.claude/reviews/review-and-fix-runs/run.20261218-pr406-policy`
(`artifacts/disposition.json`, disposition digest
`047e464c353cd2ae4311a784549bf3715267668254fb0dc3d0016802a0cf172c`).
All 34 origins were published in canonical inventory order: 31 accepted, 3
deferred, 0 dismissed.

| Finding ID | Decision | Reason |
| --- | --- | --- |
| `silent-failure-hunter-1` | accepted | A failed HookError append can be invisible if later lifecycle records verify; on append failure the hook will remove the receipt file so parent verification fails closed, and the path is covered by boundary tests. |
| `silent-failure-hunter-2` | accepted | Include bounded JSON.parse error detail in the malformed-receipt diagnostic; the receipt directory is removed after verification, so diagnostics must carry enough context. |
| `pr-test-analyzer-1` | accepted | Add valid-SessionStart plus later mismatched token/conversation tests to pin every-record binding. |
| `pr-test-analyzer-2` | accepted | Add unknown-hookEventName and non-object payload boundary tests asserting HookError record plus verifier rejection. |
| `pr-test-analyzer-3` | accepted | Add direct receipt-session tests for a non-regular receipt file and over-limit receipt size, plus cleanup. |
| `pr-test-analyzer-4` | accepted | Log the receipt directory in fake-agy and assert cleanup after both success and fail-closed receipt cases. |
| `pr-test-analyzer-5` | accepted | Resolve the installed hook command from hooks.json and execute it relative to the plugin directory; assert every event wires an installed script. |
| `pr-test-analyzer-6` | accepted | Add per-mode detail substring assertions to the fail-closed receipt table. |
| `pr-test-analyzer-7` | accepted | Use expectFailure with overrides and assert invalid-expectation kind for both empty expectations. |
| `type-design-analyzer-1` | deferred | No production consumer reads verified receipt records; narrowing would mirror the entire record union and can wait for a consumer of verified postconditions. |
| `type-design-analyzer-2` | accepted | Discriminate PreToolUse allow/deny in the record type and parser so allow requires reason null and deny requires a non-empty reason. |
| `type-design-analyzer-3` | deferred | Conversation id is untrusted agy wire data and token is minted in shell; branding both needs a parsed value-object boundary across the worker result envelope, out of this PR's scope. |
| `type-design-analyzer-4` | accepted | Move the closed hook tool allowlist into core and have the verifier use it directly, removing the caller-supplied allowedTools widening surface. |
| `type-design-analyzer-5` | accepted | Treat a missing tool name as a hook error in the hook script so it emits the HookError grammar the parser owns. |
| `type-design-analyzer-6` | accepted | Collapse receipt session creation, env provisioning, verification and cleanup behind one function that hides the session record. |
| `type-design-analyzer-7` | deferred | AgyWorkerResult exposes one error string and no shell caller branches on failure kind; core keeps typed kinds and tests pin them, so a typed shell wrapper would be unused structure until a consumer needs it. |
| `type-design-analyzer-8` | accepted | Enforce lifecycle order (SessionStart first, Stop last, no tool events after Stop) with a typed lifecycle-order failure and tests. |
| `type-design-analyzer-9` | accepted | Remove extraEnv from AgyArgsOptions, which buildAgyArgs never consumed. |
| `comment-analyzer-1` | accepted | Reword the boundary header to note finish is declared for --json-schema spawns. |
| `comment-analyzer-2` | accepted | Clarify that ../hooks.json resolves relative to the generated agent markdown. |
| `comment-analyzer-3` | accepted | Add the constant-time rationale comment to tokensMatch. |
| `comment-analyzer-4` | accepted | Reword SPIKE.md to say the hook denies outside the hook allowlist (read-only tools plus finish). |
| `architecture-tech-lead-1` | accepted | Hook appends HookError for a missing tool name instead of an empty-tool tool record, aligning producer and verifier contract. |
| `architecture-tech-lead-2` | accepted | Interpolate core receipt version/file constants into the hook script and add a round-trip test feeding installed hook output to verifyAgyWorkerReceipt. |
| `architecture-tech-lead-3` | accepted | Collapse receipt lifecycle behind one function that hands only child env to the callback, verifies before cleanup and returns the verified result. |
| `code-simplifier-1` | accepted | Drop the unreachable not-plain-record arm from parseExactFields; parseReceiptRecord owns that refusal. |
| `code-simplifier-2` | accepted | Merge duplicate SessionStart/Stop receipt members into one lifecycle variant. |
| `code-simplifier-3` | accepted | Drop the impossible ?? '' fallback on an indexed split line. |
| `code-simplifier-4` | accepted | Extract a local readFailure helper for the four readReceiptRaw failure branches. |
| `code-simplifier-5` | accepted | Reuse the shared hook allowlist constant for includeFinish agent tools instead of rebuilding the list. |
| `code-simplifier-6` | accepted | Refactor hook handle() to build one record and response, then append and emit once. |
| `code-simplifier-7` | accepted | Extract receiptEnv(receiptDir) helper in boundary tests. |
| `code-simplifier-8` | accepted | Rename local installedHookScriptPath to remove shadowing of the module helper. |
| `code-simplifier-9` | accepted | Extend expectFailure with optional overrides and reuse it for empty-token and empty-conversation cases. |

## Accepted advisory fixes

- Core receipt verifier (`engine/src/core/agy-worker-receipt.ts`): one closed
  hook tool allowlist owned by core; PreToolUse allow/deny discriminated types
  and parse rules; lifecycle order enforcement (`Set` from first `SessionStart`
  to last `Stop`, tool events not after `Stop`); bounded JSON parse detail;
  duplicate lifecycle type merged; unreachable parser arm and dead fallback
  removed; constant-time token comparison rationale documented.
- Hook/boundary (`pi/agy-worker-boundary.ts`): interpolate core receipt
  version/file constants; missing tool name becomes a HookError record;
  HookError append failure removes the receipt to fail closed; `handle()` builds
  one record/response; shared allowlist reused for structured-output agent
  tools; header and dependency comments corrected.
- Receipt shell (`pi/agy-worker-receipt.ts`): collapse session creation, env
  provisioning, verification and cleanup behind one function; single failure
  helper; verification occurs before receipt-directory cleanup.
- Worker args (`pi/agy-worker.ts`): remove unused `extraEnv` from
  `AgyArgsOptions`.
- Tests: all accepted test advisories (late record mismatches, unknown event
  and non-object payloads, non-regular/oversized receipts, receipt-directory
  cleanup, manifest-resolved hook command execution, round-trip hook output to
  core verifier, per-mode detail assertions, invalid-expectation kinds) plus
  test helper extractions.
- Docs (`probes/antigravity-cli/spike/SPIKE.md`): hook boundary wording matches
  the hook allowlist.

## Validation commands

```bash
cd engine
npx vitest run tests/core/agy-worker-receipt.test.ts \
  tests/pi/agy-worker-boundary.test.ts tests/pi/agy-worker-tool.test.ts \
  tests/pi/agy-worker.test.ts tests/pi/agy-worker-e2e.test.ts \
  tests/pi/agy-workspace.test.ts tests/pi/agy-settlement-guard.test.ts \
  tests/pi/subagent-result-route.test.ts tests/pi/subagent-result-batch.test.ts \
  tests/pi/subagent-stop.test.ts tests/utils/git-spawn-seam-guard.test.ts \
  tests/docs/facts.test.ts ../probes/antigravity-cli/spike/worker.test.mjs
bun scripts/typecheck.ts
bun ../scripts/lint-project.ts
env -u PI_CODING_AGENT -u LOOM_PI_SUBAGENT -u LOOM_PI_PARENT_PID \
  -u LOOM_PI_PARENT_SESSION -u LOOM_PI_EXTENSION_RUNTIME_REVISION \
  -u LOOM_PI_EXTENSION_RUNTIME_ROOT -u LOOM_PLUGIN_ROOT -u CLAUDE_PLUGIN_ROOT \
  npx vitest run tests/pi tests/pi-imports.test.ts
git diff --check
```
