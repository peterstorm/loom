# Antigravity worker spike — resumable checkpoint log

> **Goal:** prove the Pi-host → agy headless worker path in a small, resumable
> spike before touching the Loom engine.
> **Status:** SPIKE COMPLETE — S0–S5b done (plus post-spike S6); S5a landed
> isolated worktree execution, S5 landed the backend-neutral envelope,
> evidence-aware settlement routing, model/effort routing, prompt guidance and
> one live low-tier tool smoke; S5b hardened the read-only boundary with a
> trusted plugin custom-agent tool allowlist, full workspace
> customization/prompt stripping and global prompt-customization fail-closed
> checks; S6 added the fail-closed worker hook allowlist and parent-verified
> receipt. `LOOM_WORKER_TOKENS` is explicitly
> deferred to the post-spike evidence-adapter/capability layer: no token
> authority or consumer exists for the current read-only worker, and worker
> provisioning should land as a backend-neutral `WorkerProvisioning` envelope
> with nested capability entries, not an agy-only token env var ·
> **Updated:** 2026-12-18
> **Artifacts:** `worker.mjs` (agy wrapper + normalized result), `workspace.mjs`
> (isolation helper), `worker.test.mjs` (fixture/fake tests), `evidence/`;
> production proof in `pi/agy-worker.ts`, `pi/agy-worker-tool.ts`,
> `pi/agy-worker-boundary.ts`, `pi/agy-worker-receipt.ts`,
> `pi/agy-workspace.ts`, `engine/src/core/worker-result.ts`,
> `engine/src/core/agy-worker-routing.ts`,
> `engine/src/core/agy-worker-receipt.ts`, `pi/subagent-result-route.ts`, and
> `engine/tests/pi/agy-worker-e2e.test.ts`.
> **Since then (2026-12-25):** the tool this log ends with, `loom_agy_worker`,
> is gone. `agy` is now a backend of Pi's own `subagent` tool, see
> [ADR-0183](../../../docs/adr/ADR-0183-agy-and-claude-run-read-only-subagents.md).
> In agy 1.6.1 the built-in `list_dir`, `find_by_name` and `grep_search` no
> longer work, so the worker plugin brings its own search server
> (`pi/agy-worker-search.mjs`). `agy-worker-tool.ts` and
> `agy-worker-routing.ts`, named below, no longer exist.
> **Probe context:** `../REPORT.md`, `../recordings/` (agy 1.5.32 contract).

## Decisions locked for this spike

- **Pi is the sole host/orchestrator.** It steers everything and owns user
  interaction; Loom does not run inside agy.
- **agy is a headless worker backend**, never a harness parent. The worker
  wrapper calls `agy -p` directly; no plugin-parent hooks/`SessionStart`/native
  `invoke_subagent`/TUI question pieces are on the critical path.
- **Local workers stay the existing Pi child path.** This spike only covers the
  agy side and the normalized result shape; wiring into Loom's Pi spawn
  lifecycle comes later.
- **Claude Code is out of scope** for new work; engine cleanup/removal is a
  separate later task.
- **Cortex is skipped for now.** The Loom repo's Cortex DB reports 0 memories
  and Loom has 1 Pi session with 0 cortex messages; revisit only if memory
  evidence appears.
- **Models:** free tier, `gemini-4-hydrogen-low` with `--effort low`.
  Quota at spike start: **47% weekly remaining**, resets
  **2026-12-25T12:05:20Z** (check `agy usage` before/after live runs).
- **agy binary is not on PATH** right now (concurrent profile switch):
  `/nix/store/3iiz8m0mkg2vsl459iqshvr47g4v790f-antigravity-cli-1.5.32/bin/agy`.
  Use `--agy` or `AGY_BIN`; the wrapper defaults to `agy` on PATH.
- **Worker provisioning deferred.** No `LOOM_WORKER_TOKENS` authority or
  consumer exists yet, and the current read-only agy worker has no write or
  emission capability to grant. When the evidence-adapter/hook layer lands,
  use one backend-neutral `WorkerProvisioning` envelope with nested
  capabilities (shared mint/store/consume/revoke substrate), while keeping
  Run Directory request authority, spawn admission/reservation, Pi role
  markers, emission readiness and `WorkerResult` evidence capability distinct.

## Checkpoint table

| ID | Checkpoint | Status | Evidence / next |
| --- | --- | --- | --- |
| S0 | Scaffold + pure stream/result normalizer + workspace isolation helper + fixture/fake tests | done (2026-12-18) | 16/16 vitest tests pass against recorded fixtures + fake agy; `worker.mjs`, `workspace.mjs`, `worker.test.mjs` |
| S1 | Live low-tier worker smoke through wrapper in an isolated scratch workspace (sentinel repo hooks/plugins stripped) | done (2026-12-18) | `evidence/001-isolated-worker-smoke/`: exit 0, outcome success, response `SPIKE_AGY_WORKER_OK`, model `gemini-4-hydrogen-low`, 10 stream-json progress events, 0 malformed |
| S2 | Confirm isolation: sentinel hook/plugin entries absent and no sentinel file fired (probe 035 proves hooks/plugins fire when present) | done (2026-12-18) | same evidence dir: `strip` removed `.agents/hooks.json` and `.agents/plugins`; `sentinel-status.txt` = `absent`; only `.agents/skills/keep/SKILL.md` remained |
| S3 | Compare normalized result shape with Pi-native worker shape | done (2026-12-18) | mapping + evidence-gap conclusion below; inspected `engine/tests/fixtures/pi-recorded/subagent-code-reviewer-result.json`, `pi/subagent-result-batch.ts`, `pi/transcript-adapter.ts` |
| S4a | Option B proof: Loom-owned `loom_agy_worker` Pi tool + typed agy adapter + fake-binary tests | done (2026-12-18) | `pi/agy-worker.ts`, `pi/agy-worker-tool.ts`, registration in `pi/extension.ts`; 19/19 new tests, `pi-imports` + typecheck + full lint green; no model calls |
| S4b | Wire the backend into Loom Pi spawn lifecycle (admission, claims, settlement, worktree isolation, model routing) | done, first wiring slice (2026-12-18) | `loom_agy_worker` added to `isPiSpawnTool`; extension policy guard refuses implementation and non-decompose phase agents; `{agent, task}` loads the rendered definition and returns `details.results` (`backend:"agy"`; final text only, empty messages on failure); admission/reservation/claims/settlement run; emission-enabled agy spawns refused with a backend-specific barrier; 3 new lifecycle/stop tests + 2 extension tests + 9 tool tests. Targeted 278/278; full `tests/pi` 67 files / 1344 passed; typecheck + full lint green; no model calls, quota 46%. Remaining: engine envelope/evidence marker, worktree strip, routing/run token, prompts |
| S5a | Safe agy launch boundary: isolated worktree execution + honest read-only enforcement + fake-agy E2E | done, reviewed (2026-12-18) | Extracted generic `withIsolatedWorktree` in `engine/src/orchestration/owner-mutation-workspace.ts`; `pi/agy-workspace.ts` runs the worker in a detached worktree of the repository root, maps the requested cwd, strips `.agents/hooks.json`, `.agents/plugins` and `.agents/mcp_config.json` along the cwd-to-root path (refusing symlinked `.agents`), and always removes the worktree. `loom_agy_worker` loads the agent definition, refuses definitions declaring mutating tools, fails closed on user-global hooks/plugins/non-empty MCP config, and launches without `--dangerously-skip-permissions` under per-session read-only settings (`permissions.deny` for writes/commands/web/MCP, default `agentMode`, `request-review`, `--sandbox`); the prompt states the disabled capabilities, and parallel/chain inputs are refused. E2E test drives the real extension `tool_call` → admission/reservation → fake agy in stripped worktree → `tool_result` decompose capture, asserting capture admitted, reservation released, settings cleaned, args hardened, caller `.agents` untouched and worktree removed. Targeted 39/39; `tests/pi` 69 files / 1364 passed; typecheck + full lint green; no model calls, quota 46% |
| S5 | Backend-neutral `WorkerResult` envelope + evidence capability marker in `engine/src/core`; settlement routing, model/effort routing, run-token env; prompt guidance; optional probes | done (2026-12-18) | `engine/src/core/worker-result.ts` envelope/parser/mappers (26 tests), `engine/src/core/agy-worker-routing.ts` low-tier defaults + effort validation (4 tests), `loom_agy_worker` details carry `evidence:"agy-result"`/neutral `outcome`/`usage`, `parsePiSubagentResults` preserves/refuses markers, and `pi/subagent-result-route.ts` routes answer-only results (decompose/review/spec-check allowed without run binding; implementation/phase/request-bound/standalone/ad-hoc refused); `pi/subagent-stop.ts` skips request-bound Pi capture for agy results; applier guards fail closed for transcript-dependent roles; prompt guidance updated in the tool and `commands/loom.md`. Live low-tier smoke in `evidence/002-live-worker-tool-smoke/` succeeded (LIVE_AGY_WORKER_OK, evidence `agy-result`, outcome `success`, clean worktree, quota 48% → 47%). Full `tests/pi` + `pi-imports` 70 files / 1381 passed; lint 2421 files clean. Run-token env is explicitly deferred (2026-12-18) to the post-spike evidence-adapter/capability layer: agy already inherits the Pi session env, but Loom has no worker-token authority/consumer for the current read-only worker yet |
| S5b | Read-only agy boundary hardening: trusted plugin custom-agent tool allowlist, full workspace customization/prompt stripping, global prompt-customization fail-closed checks, absolute-path prompt guidance | done (2026-12-18) | `pi/agy-worker-boundary.ts` installs `.agents/plugins/loom-agy-worker` in the disposable worktree and launches `--agent loom-agy-readonly` with only `read_file`/`list_dir`/`find_by_name`/`grep_search` declared (`finish` only for structured-output spawns; `excludeDefaultComponents: true`, `subagent: false`, `inheritCustomizations: false`, `inheritMcp: false`); `stripWorkspaceAgentHooks` now removes hooks/plugins/MCP/agents/rules/skills/workflows plus `AGENTS.md`/`GEMINI.md`/`.gemini/config.json` and refuses symlinked `.gemini`; `findGlobalAgyHookEntries` now also fails closed on global rules/skills/agents/workflows and `~/.gemini/AGENTS.md`/`GEMINI.md`; `--sandbox` absolute-path reads verified live in `evidence/003-readonly-agent-boundary/verification.json` (quota 47% → 44%); targeted 62/62 tests, typecheck + full lint green |
| S6 | Post-spike fail-closed worker hook and receipt layer: trusted worker-plugin hook denies tools outside the allowlist and records a per-spawn receipt; parent verifies token, conversation, lifecycle and tool policy fail-closed | done (2026-12-18) | `pi/agy-worker-boundary.ts` installs plugin `hooks.json` + `scripts/worker-hook.mjs` and declares agent `hooks: [../hooks.json]` (needed because `inheritCustomizations: false` skips inherited hooks); `engine/src/core/agy-worker-receipt.ts` exactly parses/verifies receipts; missing/invalid/mismatched/denied/hook-error/disallowed-tool receipts turn a successful agy result into a failed worker result; `finish` declared only for `--json-schema` spawns while hook always permits it; live text and structured-output probes verified in `evidence/004-fail-closed-hook-receipt/` (quota 44% → 42%); targeted tests, typecheck and full lint green |

## Resume protocol

Run everything from `/home/peterstorm/dev/claude-plugins/loom`.

1. **Run unit tests (no model calls):**
   ```bash
   cd engine && npx vitest run ../probes/antigravity-cli/spike/worker.test.mjs
   ```
2. **Check quota and binary:**
   ```bash
   /tmp/agy-live-smoke-root/bin/agy usage   # rebuilt locked 1.5.32; or set AGY_BIN
   ```
3. **Resume at the first pending checkpoint** in the table; read the evidence
   directory for the last live run before repeating anything (never re-run a
   successful live call unless a change requires it).
4. **Before stopping:** update the checkpoint table, add a dated line under
   “Run log” below, and record quota before/after any live run.

## Isolation design (spike)

- Probe recording 035 proved workspace `.agents/hooks.json` and
  `.agents/plugins` auto-load and execute in `agy -p` **without a trust prompt**
  (#1400). A worker must not run in a workspace that contains them.
- `workspace.mjs` mirrors the production strip helper: it removes
  `hooks.json`, `plugins`, `plugins.json`, `mcp_config.json`, `agents`,
  `agents.json`, `rules`, `rules.json`, `skills`, `skills.json`, `workflows` and
  `workflows.json` under `.agents`, `.agent`, `_agents` and `_agent`, plus
  `AGENTS.md`, `GEMINI.md` and `.gemini/config.json`; it refuses symlinked
  customization directories (including `.gemini`) and leaves unrelated files
  untouched:
  ```bash
  node probes/antigravity-cli/spike/workspace.mjs check <workspace>
  node probes/antigravity-cli/spike/workspace.mjs strip <workspace>
  ```
- Production path (S5a + S5b): `pi/agy-workspace.ts` wraps the worker in a
  detached Git worktree of the caller's repository (shared dirty-byte overlay +
  `node_modules` symlinks via `withIsolatedWorktree`), strips the same
  customization and prompt entries under each of the four directory names at
  the worker cwd and every ancestor up to the worktree root (Antigravity
  discovers workspace customizations up to the repository root), and removes the
  worktree in `finally`; the caller's workspace is untouched. After stripping,
  `pi/agy-worker-boundary.ts` installs the trusted plugin
  `.agents/plugins/loom-agy-worker` (custom agent `loom-agy-readonly`), and the
  worker launches with `--agent loom-agy-readonly`. The agent declares only
  `read_file`, `list_dir`, `find_by_name` and `grep_search` (plus `finish` only
  for `--json-schema` spawns) with `excludeDefaultComponents: true`,
  `subagent: false`, `inheritCustomizations: false`, `inheritMcp: false`, an
  explicit `hooks: [../hooks.json]` dependency (inheritance-off skips inherited
  hooks), and `commandExecutionPolicy: off`; writes, commands, network, MCP and
  subagents are not in the declared tool set, with `--settings`
  `permissions.deny` and `--sandbox` as the second layer. The plugin hook
  (`hooks.json` + `scripts/worker-hook.mjs`) adds a third layer: it denies every
  PreToolUse outside the hook allowlist (`read_file`, `list_dir`,
  `find_by_name`, `grep_search`, `finish`) and appends a JSONL receipt
  (SessionStart/PreToolUse/PostToolUse/Stop/HookError with the per-spawn token
  and conversationId) to a parent-owned private temp directory via child-only
  env (`LOOM_AGY_WORKER_RECEIPT_DIR`, `LOOM_AGY_WORKER_RECEIPT_TOKEN`, never
  argv). The parent verifies the receipt fail-closed
  (`engine/src/core/agy-worker-receipt.ts`, `pi/agy-worker-receipt.ts`); an
  empty/malformed/missing/token-mismatched/conversation-mismatched/hook-error/
  denied/disallowed or lifecycle-incomplete receipt turns a successful agy
  result into a failed worker result, and the receipt directory is removed in
  `finally`. Because sandboxed `read_file` requires
  absolute paths, the worker prompt names the disposable worktree and instructs
  the model to pass absolute paths for file tools (relative reads are rejected
  as `must be an absolute path`). User-global executable customizations
  (`~/.gemini/config/hooks.json`, non-empty `plugins`, non-empty `mcp_config.json`,
  `plugins.json`) and prompt/agent/rule/skill/workflow customizations
  (`~/.gemini/config/{rules,skills,agents,workflows}` and their manifests,
  `~/.gemini/AGENTS.md`, `~/.gemini/GEMINI.md`, `~/.agents/skills`,
  `~/.gemini/skills`, `~/.gemini/antigravity-cli/skills`) fail the launch
  closed. (`~/.gemini/GEMINI.md` no longer does since 2026-12-31, ADR-0183;
  and since 2027-01-01 only global MCP server configurations — `~/.gemini/config/mcp_config.json`,
  a global plugin's `mcp_config.json`, or a symlinked/unparseable plugin manifest — fail closed: ADR-0232.)
- S1 live smoke creates a scratch workspace with a sentinel `.agents/hooks.json`
  and `.agents/plugins/evil/...`, strips them, then runs the wrapper with the
  low-tier model; sentinel output file must remain absent.

## Normalized WorkerResult shape (spike)

`normalizeAgyOutput()` returns `backend: "agy"`, `outcome`
(`success | soft_denied | timeout | error`), `ok`, `status`, `model`,
`conversationId`, `response`, `structuredOutput`, `usage` (camelCase tokens),
`durationSeconds`, `numTurns`, `deniedActions`, `error`, `finishedReason`,
`exitCode`, `exitSignal`, `timedOut`, `stderr`, `malformedLines`, and compact
`progress` summaries. Classification follows the recorded 1.5.32 contract:
soft-denial = exit 0 + `denied_actions`; timeout = outer kill or
`finished_reason: print_timeout`; missing result / bad JSON / spawn failure =
error.

## Run log

- 2026-12-18: created spike scaffolding (`worker.mjs`, `workspace.mjs`,
  `worker.test.mjs`, `SPIKE.md`).
- 2026-12-18: S0 done — `node --check` clean; `cd engine && npx vitest run
  ../probes/antigravity-cli/spike/worker.test.mjs` → 16 passed. No model calls.
- 2026-12-18: S3 done — mapped agy WorkerResult against Pi native subagent
  result; conclusion: share the result envelope, do not pretend agy output is a
  Pi subagent transcript. Details in “S3 — shape comparison” below. Spike
  evidence complete; S4 handoff checklist recorded. No new model calls.
- 2026-12-18: S4a done — landed the recommended Option B proof:
  - `pi/agy-worker.ts` (typed stream-json parser, normalized `AgyWorkerResult`,
    spawn/timeout/progress shell, `findWorkspaceHookEntries` guard).
  - `pi/agy-worker-tool.ts` registers `loom_agy_worker`; `pi/extension.ts`
    registers it at startup. Refuses workspaces with `.agents/hooks.json` or
    `.agents/plugins` before spawning; returns normalized result + progress
    updates; marks `soft_denied`/errors `isError: true`.
  - tests in `engine/tests/pi/agy-worker.test.ts` and
    `agy-worker-tool.test.ts` use `engine/tests/fixtures/fake-agy.ts` (no model
    calls); 19/19 pass. `pi-imports.test.ts`, the Pi extension integration
    suite (with Pi/Loom parent env cleared), typecheck and full project lint
    pass.
  - Still standalone: not in `isPiSpawnTool` / spawn admission / reservation /
    settlement, so prompts cannot rely on it for Loom gated work yet; S4b
    below covers the remaining integration. Quota remains **46%**.
- 2026-12-18: S4b done — first wiring slice for Option B:
  - `loom_agy_worker` added to `isPiSpawnTool` in `pi/extension.ts`; a
    pure policy guard blocks implementation agents and non-decompose phase
    agents before admission; `registerAgyWorkerTool(pi, piAgentDir)` receives
    the resolved Pi agent directory.
  - Tool contract is `{agent, task}`: admission validates the rendered Loom
    definition/skill/phase/emission gates, lifecycle reserves the slot, and
    settlement parses the returned `details.results` envelope. Result shape:
    single-mode `results[0]` with `backend:"agy"`, `agentSource:"user"`,
    `messages` containing only the final assistant text (empty on failure),
    mapped exit code (`success` 0, `timeout` 124, else 1) and `stopReason`.
    No tool-call transcript evidence is fabricated.
  - Emission-enabled requests are refused at lifecycle with a backend-specific
    barrier message (`loom_agy_worker cannot provision the emission readiness
    barrier`); interactive transport and emission-enabled normal subagents are
    unchanged.
  - Tests: 9 `agy-worker-tool.test.ts` (incl. policy, timeout, refusal guards),
    2 `agent-directory.test.ts` extension integration tests (policy before
    definition admission; definition admission runs for the new tool), 2
    `spawn-lifecycle.test.ts` integration tests and 1 `subagent-stop.test.ts`
    settlement test. Targeted 278/278; full `tests/pi` 67 files / 1344 passed;
    typecheck + full lint green; spike worker 16/16; no model calls; quota
    remains **46%**.
  - Remaining before prompts rely on it: backend-neutral worker envelope with
    evidence marker in `engine/src/core`, worktree hook stripping, routing and
    run-token propagation, plus prompt guidance on when to use local
    `subagent` vs `loom_agy_worker`.
- 2026-12-18: S4a/S4b review pass — hardened three areas:
  - Policy now resolves the Loom catalog: unknown agents are refused (closing
    external-name/path-traversal execution), only reviewer/verifier/spec-check/
    security-verdict/decompose kinds are allowed, and `arch-panel`/`utility`
    kinds are refused; namespaced names canonicalize to the catalog agent.
  - Failure normalization now synthesizes diagnostics when agy exits nonzero or
    returns a non-success status without an `error` field; successful results
    never carry a stale error.
  - `findWorkspaceHookEntries` now also refuses a symlinked `.agents` directory
    (matching the spike strip helper's safety rule).
  - Targeted 281/281; full `tests/pi` 67 files / 1347 passed; typecheck + full
    lint green; no model calls; quota remains **46%**. Still open for S5:
    `--dangerously-skip-permissions`/dropped frontmatter tool restrictions and
    worktree isolation, engine evidence envelope, and the probe fixture's
    leftover `loom-probe` MCP serverInfo name.
- 2026-12-18: S5a done — safe agy launch boundary before prompts/routing:
  - Extracted `withIsolatedWorktree`/`IsolatedWorktreeSpec` from
    `engine/src/orchestration/owner-mutation-workspace.ts`; mutation runner
    behavior unchanged.
  - Added `pi/agy-workspace.ts` (`withAgyWorkerWorkspace`): resolves the
    requested cwd to the canonical Git root, maps it into a detached worktree
    carrying dirty/untracked bytes, strips `.agents/hooks.json` and
    `.agents/plugins` from the disposable copy (refusing symlinked `.agents`),
    runs the worker there, and always removes the worktree. Caller workspaces
    with hook entries are no longer refused — they are isolated unchanged.
  - Added `stripWorkspaceAgentHooks` in `pi/agy-worker.ts`; updated
    `loom_agy_worker` to load the rendered agent definition, refuse definitions
    declaring mutating Pi tools, and prepend a read-only preamble naming the
    declared tools. Policy allowlist (read-only + decompose) unchanged.
  - Tests: `agy-workspace.test.ts` (4), `stripWorkspaceAgentHooks` cases,
    tool fixtures updated for isolated cwd/hooks and mutating-tool refusal, and
    `agy-worker-e2e.test.ts` (real extension `tool_call` → admission/reservation
    → fake agy in stripped worktree → `tool_result` decompose capture; asserts
    `decompose_capture` admitted under `pi:<toolCallId>:0`, `.agents` untouched,
    worktree removed). Targeted 34/34; orchestration + `tests/pi` 72 files /
    1454 passed; typecheck + full lint green; no model calls; quota **46%**.
- 2026-12-18: S5 core envelope + agy evidence marker landed (no model calls):
  - `engine/src/core/worker-result.ts` adds the backend-neutral
    `WorkerResult` envelope with evidence capability bound to backend
    (`pi` ↔ `pi-transcript`, `agy` ↔ `agy-result`), neutral outcomes
    (`success`, `failed`, `aborted`, `timed-out`, `soft-denied`), `WorkerUsage`,
    exact-key wire parsing (`parseWorkerResult`, backend/evidence mismatch
    refused), pure mapping constructors (`piWorkerResultOf`,
    `agyWorkerResultOf`), `workerResultFailed` (soft-denial fails even at
    exit 0) and `piWorkerOutcome`.
  - `pi/agy-worker-tool.ts` builds `AgyWorkerSingleResult` through
    `agyWorkerResultOf`, so its details now carry `evidence:"agy-result"`,
    neutral `outcome` and shared `WorkerUsage`; `evidence`/`outcome` are
    preserved alongside the legacy `messages` shape for settlement.
  - `pi/subagent-result-batch.ts` preserves optional `backend`/`evidence`/
    `outcome` fields on parsed results and refuses unknown or mismatched
    markers, so settlement can later distinguish transcript evidence from agy
    answer evidence without re-reading raw tool details.
  - Tests: `engine/tests/core/worker-result.test.ts` 26 tests (round-trip,
    malformed-wire no-throw, capability refusal, mapping); `agy-worker-tool`
    assertions for evidence/outcome; `subagent-result-batch` 2 tests for marker
    preservation/refusal. Targeted core+agy 66/66 and result-boundary 38/38;
    full `tests/pi` + `pi-imports` 69 files / 1369 passed; spike worker 16/16;
    typecheck clean; full lint 2418 files clean; no model calls; quota remains
    **46%**. Next: settlement wiring, model/effort routing, run-token env,
    prompt guidance.
- 2026-12-18: S5 settlement routing, model/effort routing, prompts and live tool smoke:
  - `pi/subagent-result-route.ts` now derives the evidence capability from the
    result marker (`resultEvidenceCapabilityOf`) and routes answer-only agy
    results separately: non-run-bound `review`/`spec-check`/`decompose` and
    failed results may settle; `implementation`/`phase` appliers, request-bound
    results, standalone review runs and ad-hoc batches fail closed with named
    diagnostics. `pi/subagent-stop.ts` skips Pi request-bound capture for agy
    results so their synthetic answer is never written as a Pi review
    transcript, and `pi/subagent-result.ts` guards phase/implementation appliers
    (answer-only refusal before touching store or repository).
  - `engine/src/core/agy-worker-routing.ts` owns the low-tier defaults
    (`gemini-4-hydrogen-low` / `low`) and validates the documented effort levels
    (`none|low|medium|high|xhigh|max`); `loom_agy_worker` resolves the route
    before definition load/spawn and passes the resolved model/effort to agy.
    Tool prompt guidelines and `commands/loom.md` now steer `subagent` vs
    `loom_agy_worker` (answer-only, no transcript/capture roles) and document
    explicit routing.
  - Tests: `agy-worker-routing.test.ts` 4, `worker-result.test.ts` 26,
    `subagent-result-route.test.ts` 14, `agy-settlement-guard.test.ts` 2,
    `agy-worker-tool.test.ts` 18 (incl. default route + invalid effort refusal
    before spawn). Full `tests/pi` + `pi-imports` 70 files / 1381 passed;
    typecheck clean; full lint 2421 files clean; spike worker 16/16.
  - Live smoke through the real `loom_agy_worker` tool with real agy 1.5.32 on
    a temporary Git workspace: task requested `LIVE_AGY_WORKER_OK`; result
    `evidence=agy-result`, `outcome=success`, `exitCode=0`, `model=gemini-4-hydrogen-low`,
    one assistant message, usage 10,690 in / 41 out / 10,731 context, 1 turn;
    caller worktree clean; quota 48% → 47%. Evidence:
    `evidence/002-live-worker-tool-smoke/verification.json`. (The agy store path
    had been garbage-collected during the concurrent profile change; rebuilt the
    same locked 1.5.32 package from the dotfiles `llm-agents` input and rooted it
    at `/tmp/agy-live-smoke-root` for the run.)
  - Run-token env remains open rather than fabricated: no `LOOM_WORKER_TOKENS`
    authority exists in Loom, and agy already inherits the Pi session env via
    `{ ...process.env }`; add and verify tokens together with the eventual agy
    Loom hook/receipt layer.
- 2026-12-18: S5a review pass — hardened the launch boundary before routing:
  - Read-only enforcement is now settings-backed rather than prompt-only:
    `loom_agy_worker` passes a temporary `--settings` file whose
    `permissions.deny` blocks `write_file(*)`, `edit_file(*)`, `command(*)`,
    `unsandboxed(*)`, `read_url(*)`, `execute_url(*)`, `download_url(*)` and
    `mcp(*)`, pins default `agentMode` / `request-review` /
    `allowNonWorkspaceAccess: false`, and launches with `--sandbox` and **no**
    `--dangerously-skip-permissions`. The prompt says file writes, shell
    commands, subagents, network and MCP are disabled; the tool also refuses
    parallel/chain spawn payloads. The temporary settings directory is cleaned
    in `finally`.
  - Global executable customizations fail closed: `findGlobalAgyHookEntries`
    detects `~/.gemini/config/hooks.json`, a non-empty `~/.gemini/config/plugins`,
    and a non-empty `~/.gemini/config/mcp_config.json`. Workspace stripping now
    includes `.agents/mcp_config.json` and walks from the worker cwd up to the
    worktree root, matching Antigravity's parent-directory discovery.
  - Process handling: agy is spawned detached on POSIX and timeout/abort now
    signals the whole process group so MCP/subprocess descendants cannot keep
    pipes open; the abort-listener race is closed and the kill timer is cleared
    before re-arming.
  - Tests: 17 worker tests, 16 tool tests, 5 workspace tests, 1 E2E test
    (39/39 targeted); full `tests/pi` 69 files / 1364 passed; typecheck + full
    lint clean; no model calls (only a non-model `agy --settings ... plugin list`
    parse check); quota remains **46%**.

- 2026-12-18: S1 + S2 done — one live low-tier call in
  `/tmp/loom-agy-spike/workspace-001` after `workspace.mjs strip`:
  - worker exit 0; `outcome=success`; response `SPIKE_AGY_WORKER_OK\n`;
    model `gemini-4-hydrogen-low`; conversation
    `e629f820-9347-4a9d-9913-6754bfd0bc63`; usage 12,219 in / 144 out /
    12,363 total; 10 progress JSON lines matching `result.progress`.
  - isolation: before strip `check` exit 1 found `.agents/hooks.json` +
    `.agents/plugins`; strip exit 0 removed both; after `check` exit 0; sentinel
    file absent; `.agents/skills/keep/SKILL.md` preserved.
  - quota: weekly remaining **47% → 46%** (one low-tier call).
  - evidence: `evidence/001-isolated-worker-smoke/` (see `verification.json`).
  - Next resume point: **S3** (compare normalized shape against Pi-native
    worker result), then hand off to implementation/wiring (S4 outside spike).
- 2026-12-18: review cleanup — synced `workspace.mjs` with the production
  isolation helper (four customization directory names, `mcp_config.json`,
  symlink refusal), renamed the probe fixture MCP `serverInfo` from
  `loom-probe` to `probe-loom`, and made the agy worker prompt stop claiming
  subagents are disabled (the settings deny list has no subagent action; nested
  `invoke_subagent` remains an open enforcement gap).
- 2026-12-18: S5b read-only boundary hardening (quota 47% → 44%):
  - Added `pi/agy-worker-boundary.ts` (plugin manifest + `loom-agy-readonly`
    custom agent Markdown + worktree-root installer). `loom_agy_worker`
    installs the plugin after stripping and launches agy with `--agent
    loom-agy-readonly`; the agent's `tools` allowlist is the enforcement that
    removes writes, shell, web, MCP and subagents from the model's tool set,
    with settings denies and `--sandbox` as a second layer. `buildAgyArgs`
    learned `--agent`.
  - Expanded `stripWorkspaceAgentHooks`/`findWorkspaceHookEntries` to cover
    custom agents, rules, skills, workflows, manifests, `AGENTS.md`,
    `GEMINI.md` and repo `.gemini/config.json`; added `.gemini` to symlink
    refusal. Expanded `findGlobalAgyHookEntries` to fail closed on global
    prompt/agent/rule/skill/workflow entries in addition to hooks/plugins/MCP.
  - Prompt now includes the disposable worktree path and requires absolute
    paths for file tools. Live probe `evidence/003-readonly-agent-boundary/`:
    custom agent selected; `invoke_subagent` reported not available in declared
    tools (`SUBAGENT=DENIED`); relative `read_file` rejected (both with and
    without `--sandbox`); absolute workspace `read_file` succeeded with and
    without `--sandbox`. Four low-tier calls, quota 47% → 44%.
  - Tests: boundary 3, worker 19, tool 18, workspace 5, E2E 1, spike worker 16
    (62/62 targeted); typecheck clean; full lint 2423 files clean. Sync spike
    `workspace.mjs`/`worker.test.mjs` with the expanded strip rules; update
    derived facts in `docs/feature-guard-map.md`.
- 2026-12-18: post-spike fail-closed hook/receipt layer landed (S6):
  - Added `engine/src/core/agy-worker-receipt.ts` (pure exact receipt parser and
    verifier: every record token-bound to the spawn, conversation-bound,
    lifecycle SessionStart/Stop required, HookError/deny/disallowed tool
    refused; 11 tests) and `pi/agy-worker-receipt.ts` (private 0700 temp
    receipt directory, random 32-byte token, child-only env, fail-closed
    result wrapper; cleans up in `finally`).
  - `pi/agy-worker-boundary.ts` installs `hooks.json` and
    `scripts/worker-hook.mjs` with the plugin; the hook denies PreToolUse
    outside the allowlist and appends the JSONL receipt; the agent declares an
    explicit `hooks: [../hooks.json]` dependency because
    `inheritCustomizations: false` skips inherited plugin hooks. `finish` is
    declared to the agent only when `--json-schema` is set (the headless loop
    requires it for structured output) while the hook always permits it;
    unconditional `finish` made text runs call it and prefixed the response
    with `{}`. `pi/agy-worker-tool.ts` installs the schema-aware boundary,
    passes the receipt env through `pi/agy-worker.ts` (`extraEnv`, never argv),
    and verifies the receipt before accepting a successful result.
  - Tests: core receipt 11, boundary 8 (including spawning the hook script,
    deny/allow paths, missing env, invalid payload, finish allow), tool 26
    (including every fail-closed receipt mode and receipt-token-not-in-argv),
    worker 20, plus workspace/E2E/settlement/guard/docs/spike suites (targeted
    157/157; full `tests/pi` + `pi-imports` 71 files / 1400 passed; typecheck
    and full lint green). Live probes in
    `evidence/004-fail-closed-hook-receipt/` verified both a non-schema
    absolute-path read and a `--json-schema` structured-output run with
    `finish`; both receipts verified and cleaned up. Quota 43% → 42% in this
    pass (44% → 42% including the hook-attachment probes); resets
    2026-12-25T12:05:20Z.
- 2026-12-18: spike close-out decision — explicitly defer `LOOM_WORKER_TOKENS`
  to the post-spike evidence-adapter/capability layer: the current read-only
  worker has no grant to mint, Loom has no worker-token authority/consumer, and
  a token without a verifier would be security theater. Recorded the unified
  direction: one backend-neutral `WorkerProvisioning` envelope with nested
  capability entries (spawn identity, optional run/request binding, one-time
  write grant / emission binding) and shared mint/store/consume/revoke
  primitives, while keeping Run Directory request authority, spawn
  admission/reservation, Pi role markers, emission readiness and `WorkerResult`
  evidence capability distinct. Also canonicalized the temp-cwd comparison in
  `agy-worker.test.ts` for macOS `/private/var` temp paths.
- 2026-12-23: an agy worker can do an engine-issued verifier request
  (`review-verifier-agent`, `security-verifier-agent`), and its final answer is
  captured into the run. The issued task names its Context Packet in the run
  directory and a shell command to read it, and agy can use neither, so
  `pi/agy-worker-brief.ts` copies the digest-checked packet into the disposable
  worktree and the prompt names each file. Every other issued request, and a
  successor review's panel (which reads a view of the predecessor run), is
  refused before an attempt is claimed. Proven with the fake agy only: a worker
  that knows nothing but its prompt and its worktree votes, and the security
  audit accepts the ballot. No live run; agy 1.6.1 is installed here and signed
  out.
- 2026-12-23: how this meets ADR-0167 (each Task attempt works in its own
  worktree). Settlement that judges the bytes of an attempt's worktree needs no
  transcript, which is what keeps implementation work away from agy today. The
  attempt's marker, preparation and settlement therefore name no harness, and a
  writing agy worker becomes a question of write permission and of the
  customizations stripped from its worktree, not of an evidence adapter.

## S3 — shape comparison: normalized agy result vs Pi-native subagent

Inspected `engine/tests/fixtures/pi-recorded/subagent-code-reviewer-result.json`,
`pi/subagent-result-batch.ts`, `pi/transcript-adapter.ts` and
`pi/subagent-result.ts` (no model calls).

**Pi-native shape.** A Pi `subagent` tool call carries
`input: { agent, cwd, task }`; its `tool_result` has `content` (text blocks),
`details.results` (positional batch bound to reserved slots) and `isError`.
Each raw result entry has keys `agent, agentSource, exitCode, messages, model,
routing, stderr, stopReason, task, usage` (fixture: 91 messages; usage
`input/output/cacheRead/cacheWrite/cost/contextTokens/turns`). Loom narrows
this to `PiSubagentResult` = `{agent, task, exitCode, stopReason?, errorMessage?,
messages}`. `messages` is load-bearing evidence: `piResultFinalPayloadCandidates`
reads the last assistant message's text blocks; `piTranscriptEvidence` derives
tool calls, write targets, unprovable writes and structured test evidence from
the transcript; `piResultFinalPayloadCandidates` refuses ambiguous multi-text
final messages.

**agy spike shape.** `normalizeAgyOutput()` returns `backend`, `outcome`,
`ok`, `status`, `model`, `conversationId`, `response`, `structuredOutput`,
`usage` (camelCase tokens), `durationSeconds`, `numTurns`, `deniedActions`,
`error`, `finishedReason`, `exitCode`, `exitSignal`, `timedOut`, `stderr`,
`malformedLines`, `progress`. It has no Pi messages, no tool-call arguments,
no write targets and no test verdict evidence; `progress` summaries are display
observations, not a transcript.

| Concern | Pi-native result | agy worker result | Mapping decision |
| --- | --- | --- | --- |
| Identity | `agent`/`task`/`cwd` in tool call input; `agentSource` | None in wrapper; `conversationId` | Attach `agent`/`task`/`cwd`/run token at spawn; carry `backend:"agy"` + `conversationId` in envelope |
| Success/failure | `exitCode`, `stopReason` (`stop`/`error`/`aborted`), `errorMessage`; `piSubagentResultFailed` fails on nonzero exit or error/aborted | `outcome` (`success`/`soft_denied`/`timeout`/`error`), process `exitCode` | Map `success` → exit 0 / stop `stop`; `soft_denied` → nonzero synthetic exit / stop `error` / denied_actions summary (agy exits 0!); `timeout` → exit code or 124 / stop `error` / `finishedReason`; `error` → nonzero/1 / stop `error` |
| Final answer | Last assistant message text blocks; multi-block ambiguity refused | Explicit `response` + validated `structuredOutput` | Prefer agy `structuredOutput` for schema roles, `response` as text; no need to parse Pi messages for final payload |
| Usage/model | `model`, `routing` policy digest, `usage{input,output,cacheRead,cacheWrite,cost,contextTokens,turns}` | `init.model`, `usage{inputTokens,outputTokens,thinkingTokens,cacheReadTokens,totalTokens}`, `durationSeconds`, `numTurns` | Map token counts/turns; cost/contextTokens unavailable; keep model + backend metadata separate from Pi routing |
| Transcript/evidence | `messages` drives `piTranscriptEvidence` (write targets, unprovable writes, structured test results) and final-payload candidates | No Pi messages; undocumented agy `transcript_full.jsonl` is a different schema; `progress` has no tool args/results evidence | **Hard mismatch:** do not synthesize Pi messages and claim transcript evidence. Pi transcript-dependent settlement appliers cannot be reused for agy workers without a new evidence source |
| Batch/slots | Positional `details.results` batch bound to reserved slots | One wrapper invocation per worker | Engine binds one agy worker to one reserved slot; nested agy `invoke_subagent` work is outside Loom evidence (recommend disabling or prohibiting it in agy workers for v1) |
| Progress | Pi event stream | `init`/`step`/`tool`/`subagent`/`result` summaries (live smoke: 10 events) | Use for Pi TUI progress/observability, not settlement evidence |

**Conclusion.** Share a **backend-neutral WorkerResult envelope** with an
`evidence`/capability marker (`pi-transcript` vs `agy-result`), rather than
treating agy output as a `PiSubagentResult`. agy workers are suitable for
engine-verifiable work where `response`/`structuredOutput` + repository outcome
(git diff, Loom-run tests, verification commands) establish acceptance. Loom
roles whose settlement consumes Pi transcript evidence — implementation
settlement requiring structured test verdicts, review payload capture,
emission-tool capture, decompose capture — need either an agy evidence adapter
(minimal Loom agy plugin hooks and/or a tolerant agy transcript reader) or stay
Pi-native for now. Re-introducing the agy plugin hook layer is a conscious
later decision, not a v1 prerequisite.

## S4 handoff checklist (next implementation)

1. Define the backend-neutral worker envelope + evidence capability in the
   engine (map Pi native result and agy normalized result into it). Do not
   force agy through `piTranscriptEvidence`.
2. **Routing seam finding (2026-12-18, no model calls):** the Pi `subagent`
   tool is not registered by Loom — it is the dotfiles extension
   `~/.dotfiles/pi/extensions/subagent/index.ts` (1,881 lines; JSON/RPC child
   launcher, agents discovery, model routing, pools, Loom launch port). Loom's
   `pi/extension.ts` only intercepts `subagent`/
   `loom_interactive_subagent` through `tool_call`/`tool_result` hooks and
   owns spawn admission/claims/settlement. Two viable routing options:
   - **Option A — extend the dotfiles `subagent` extension with an agy
     backend** (preferred for prompt compatibility): keep one `subagent` tool
     and choose `backend: local | agy` via an optional tool field and/or the
     existing model-routing policy (`pi/model-routing.json`); existing Loom
     prompts/agents keep calling `subagent`. Cross-repo change (dotfiles +
     Loom settlement/result mapping); requires tests on both sides.
   - **Option B — add a Loom-owned Pi tool** (e.g. `loom_worker` /
     `loom_agy_worker`) in `loom/pi` that calls the agy wrapper, and teach
     Loom prompts/agents to select it. No dotfiles launcher change, but it
     duplicates launcher presentation/pool/routing pieces and requires Loom
     `isPiSpawnTool`/admission/settlement support for the new tool.
   **Option B proof landed (S4a, 2026-12-18):** `loom_agy_worker` is
   registered in `pi/extension.ts` and backed by `pi/agy-worker.ts`; it refuses
   workspaces with untrusted hook/plugin entries and returns a normalized
   result. It is deliberately **not yet** recognized by `isPiSpawnTool`, so
   spawn admission, claims/reservation and settlement do not bind it to Loom
   slots or graph authority. Next: wire it into that flow (or fold the backend
   into Option A) and keep spawn admission/reservation/claims/settlement
   engine-owned.
3. In the launcher: create/choose the Loom worktree, run
   `stripWorkspaceAgentHooks` (or `workspace.mjs strip` logic) before launch,
   pass backend/model/effort/print-timeout and (deferred to the evidence
   adapter) worker provisioning in env, and surface `progress` to Pi.
4. Settlement v1: classify `outcome`/`exitCode`/`denied_actions`; accept
   response/structured output; verify repository results with Loom-owned
   checks; fail closed on timeout/error/soft-denial. Exclude roles that need
   Pi transcript evidence until an agy evidence adapter exists.
5. Tests: reuse spike fixtures (`worker.test.mjs`) + recorded probe payloads;
   add Pi tool routing/settlement tests with a fake agy binary (no quota).

## Open questions after spike

- **Worker provisioning deferred decision (2026-12-18):** `LOOM_WORKER_TOKENS`
  is deferred to the post-spike evidence-adapter/capability layer. agy inherits
  the Pi session env (`{ ...process.env }`), but Loom has no worker-token
  authority/consumer for the read-only worker and no agy hook/receipt layer to
  verify one. When that layer lands, introduce a backend-neutral
  `WorkerProvisioning` envelope with nested capability entries, backed by
  shared mint/store/consume/revoke primitives; keep Run Directory request
  authority, spawn admission/reservation, Pi role markers, emission readiness
  and `WorkerResult` evidence capability distinct rather than replacing them
  with one worker token.
- Global installed agy plugin handling: `loom_agy_worker` now fails closed on
  user-global hooks/plugins/MCP and on global prompt/agent/rule/skill/workflow
  customizations (none are installed here); revisit a managed allowlist/disable
  flow later. Workspace prompt injection (`AGENTS.md`, `GEMINI.md`, rules,
  skills, custom agents, workflows, repo `.gemini/config.json`) is stripped
  from the disposable worktree.
- Option B S4b wiring landed (spawn admission/reservation/claims/settlement for
  headless single spawns); still decide whether to fold the backend into the
  dotfiles `subagent` extension (Option A), and how local and agy workers
  appear in the same spawn batch or share an engine worker envelope.
- Cross-repo ownership/testing if the dotfiles `subagent` extension changes
  (its tests + Loom Pi extension tests both need the backend contract).
- Explicit spawn model/effort routing landed in
  `engine/src/core/agy-worker-routing.ts` (low-tier defaults plus validated
  effort). Whether an `agy` backend/route field belongs in `pi/model-routing.json`
  policy (agent/workload rules) remains open.
- Evidence adapter if agy workers must satisfy Pi-transcript-dependent Loom
  roles later (minimal agy plugin hooks vs tolerant agy transcript reader).
- Nested agy `invoke_subagent` / `define_subagent`: the trusted plugin custom
  agent enforces a read-only tool allowlist (`excludeDefaultComponents: true`,
  `subagent: false`, `inheritCustomizations: false`, `inheritMcp: false`), and
  the live probe confirmed `invoke_subagent` is not available in the declared
  tools. Settings `permissions.deny` still has no subagent action, and
  `init.tools` still prints the static 60-tool list. The S6 plugin hook adds
  defense in depth by denying tool events outside the hook allowlist (read-only
  tools plus `finish`) and recording a receipt
  the parent verifies fail-closed; agy user hooks fail open on execution
  errors, so the parent verification (a missing/invalid receipt fails the
  worker) is the authority, and an org-level fail-closed hook remains a future
  hardening option.
- File-tool path requirement: sandboxed/request-review `read_file` rejects
  relative paths (`must be an absolute path`); the prompt supplies the
  disposable worktree root and instructs absolute paths. Any new agy file tool
  added to the allowlist must be checked for the same path behavior.
