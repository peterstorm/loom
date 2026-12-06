# PR #337 remediation: every accepted advisory, fixed at its root

Branch `fix/328-decompose-admission`. Inputs: the 32 accepted advisories in
`.claude/reviews/review-and-fix-runs/work/rf-337-advisories.md` (partitions rf-337-a and rf-337-b2) and the
orchestrator's X1–X5. Each item lists its change, or its reasoned decline. No item is declined outright; one
(rf-337-a silent-failure-hunter-1, the walk's skipped directories) keeps a deliberate rule and records why.

## rf-337-a

| Id | Disposition |
|---|---|
| code-reviewer-1 | **Fixed.** A refused `decompose_capture` records `planSha256`, the digest of the plan it judged (null when the run records none). `decomposeRespawnRequirement(capture, prompt, currentPlan)` binds only while the run's plan has that digest; `validate-phase-order` reads the plan through `ArtifactProbe.sha256` and blocks when it cannot (whether the refusal binds is then unknown). Clearing the capture on leaving decompose was rejected: the refusal's truth depends on the plan, not the phase, and the admitted capture must survive into execute for re-population (X4). Recorded in ADR-0129. |
| silent-failure-hunter-1 | **Fixed.** `pinning-test-scan` lists every non-directory entry; a symlinked test is read at its `realpath` when inside the repository, and refused by name when it points outside or nowhere; a non-regular test (FIFO, socket) is refused by name; reads open `O_NONBLOCK` and `fstat` the descriptor. The non-Git walk's skipped directories are now the named, exported `WALK_SKIPPED_DIRECTORIES` plus dot-directories, documented in ADR-0129 as a rule (installed dependencies and build output hold no test a Task could break); kept, not silent. |
| silent-failure-hunter-2 | **Fixed.** The plan is resolved once (`recordedPlanPath`): a recorded plan that cannot be read is `unavailable`; with none recorded, an unreadable payload `plan_file` is a refused defect naming the path and the remedy. |
| pr-test-analyzer-1 | **Fixed.** `advance-phase.test.ts` drives the real handler with a `SubagentHandback` transcript: a defective answer settles as an error carrying the re-spawn block (not a block), and an admissible one is admitted. Liveness is now `AgentLiveness`, derived through the existing `claudeFinalTurnHandedBack`. |
| pr-test-analyzer-2 | **Fixed.** A missing and an untrimmed `agent_id` are each refused through the real handler, naming the parse error, with no capture recorded. |
| pr-test-analyzer-3 | **Fixed.** `populate-task-graph-admission.test.ts` swaps the capture under the lock through the new `openStore` seam of `createPopulateTaskGraphHandler`; population refuses and installs nothing. The capture stop's own locked decision has the same test (`decompose-capture-stop.test.ts`). |
| type-design-analyzer-1 | **Fixed.** `DecomposeParse`, `PlanObligationParse` and `PinningWaiverParse` carry `NonEmpty<string>` on failure. |
| type-design-analyzer-2 | **Fixed.** `DecomposeReply {value: JsonValue, digest: DecompositionDigest}` is built only by `decomposeReplyOf`/`decomposeReplyFrom`; `decompositionDigest(unknown)` is gone; the admitted arm carries the `reply` it admitted. |
| type-design-analyzer-3 | **Fixed.** `sameObligation` compares a structural `obligationKey` (kind plus id or node), independent of display wording. |
| architecture-tech-lead-1 | **Fixed.** Admission is parse (`parseDecomposition`), observe in the shell (`observeRecordedPlan`, the pinning scan), and decide in the pure core (`core/decompose-admission.ts`: `decideDecomposition`, `pinningScanTargets`). `unavailable` lives only in the shell. |
| architecture-tech-lead-2 | **Fixed.** Each Task is parsed once. `validateFull` judges a stored graph only; the decompose roster rules (`decomposeRosterErrors`) run inside `parseDecomposeInput`; the Wave rules have one owner (`core/roster-waves.ts`) shared with `validateFull`; both `Set` dedupes are gone. |
| architecture-tech-lead-3 | **Fixed.** `validate-task-graph --decompose-payload` is a read-only shell over `admitDecomposition`, against the run's TaskGraph, recorded plan and frozen manifest suffixes; `ENGINE_DEFAULT_DECOMPOSE_CONTEXT` is gone. |
| code-simplifier-1 | **Fixed** with architecture-tech-lead-2. |
| code-simplifier-2 | **Fixed** with type-design-analyzer-1: `refused()` is total and the `invariant: … named no defect` fallbacks are gone. |
| code-simplifier-3 | **Fixed.** The admitted arm carries no `envelope`. |
| code-simplifier-4 | **Fixed.** `prepareVerificationManifest` takes the resolved root; it, `PreparedManifest` and `canonicalGitRoot` are no longer exported. |
| code-simplifier-5 | **Fixed.** `allParsed` lists each Task field once and yields every error or the built value. |
| code-simplifier-6 | **Fixed.** `requiredStrings` has one contract; the Spec Trace fields use `specTraceStrings`, chosen by the caller. |
| code-simplifier-7 | **Fixed.** The `spellsWholePath` comment says it returns whether the needle occurs as a whole path. |
| code-simplifier-8 | **Fixed** with type-design-analyzer-3. |
| code-simplifier-9 | **Fixed.** `previous?.kind === "refused" && previous.agentId === agentId`. |

## rf-337-b2

| Id | Disposition |
|---|---|
| silent-failure-hunter-1 | **Fixed.** `captureDecomposition` throws when `LOOM_STATE_PATH` is unset, the graph is not a JSON object, or the payload is not JSON; `parsedDecomposition`/`admittedCaptureOf` throw on non-JSON data. Pinned by `engine/tests/fixtures/decompose-capture.test.ts`. |
| pr-test-analyzer-1 | **Fixed** (same test as rf-337-a pr-test-analyzer-3). |
| pr-test-analyzer-2 | **Fixed.** `engine/tests/pi/subagent-stop.test.ts` dispatches a real Pi batch: decompose-agent is captured with agentId `pi:<call>:<index>` (matches `/^pi:.+:\d+$/`); an architecture-agent result leaves `decompose_capture` untouched; a missing tool call id is refused by name. |
| type-design-analyzer-1 | **Fixed** (X5). `piDecomposeAgentId` refuses a missing or blank tool call id with a named error; no `pi:unknown`. |
| type-design-analyzer-2 | **Fixed.** `AgentLiveness` (`live` / `handed-back`) and the branded `DecomposeAgentId` replace the boolean and the bare string; `decideDecomposeCapture(previous, stop)` takes one `DecomposeStop` record. |
| comment-analyzer-1 | **Fixed.** The comment names `populate-task-graph-admission.test.ts`. |
| architecture-tech-lead-1 | **Fixed** with rf-337-a architecture-tech-lead-3; the runbook's 4a is now optional and describes the full admission; ADR-0129's Negative consequence about a shape-only CLI is removed. |
| architecture-tech-lead-2 | **Fixed.** `captureDecomposeStop` returns `not-in-decompose`; the Pi applier drops its own load and phase check and maps it to the phase applier; Claude reports it as a passthrough diagnostic. |
| code-simplifier-1 | **Fixed.** One `outcome(...)` call; only the processing-error list differs. |
| code-simplifier-2 | **Fixed.** `NO_OBLIGATIONS` is exported from the fixture and spread into every complete payload fixture; refusal tests keep explicit literals. |
| code-simplifier-3 | **Fixed.** The `populate` wrapper's comment says the explicit `captureDecomposition` calls exist only so a test's "before" bytes hold the capture. |

## X1–X5

| Id | Disposition |
|---|---|
| X1 | **Done.** Template rules 4, 6, 14 and 15 read "Admission (when you stop, and again at population) refuses …"; rule 15 also names the admitted top-level fields. |
| X2 | **Done.** `validate-task-graph --decompose-payload` prints the admitted payload's digest; `artifacts/tests/test-validate-task-graph.sh` writes the decompose-phase state, takes the digest from the CLI, then records the capture (no `jq -S -c | sha256sum`). |
| X3 | **Done.** `decompose-admission.test.ts`: a real `## Pipeline` plan with an AuthoredDag refuses a roster with neither codegen nor node Task, naming both obligations, and admits a codegen Task plus a node Task that depends on it. |
| X4 | **Done.** `populate-task-graph-admission.test.ts`: after population moves to execute, the same captured payload re-populates; an edited payload is refused with "not the decompose agent's captured output" and the Tasks are unchanged. |
| X5 | **Done.** `PiResultApplier` has its own `decompose` route; `piDecomposeAgentId` fails closed. |

## Also changed

- Unsupported top-level payload fields are named by `parseDecomposeInput` beside every Task defect, instead of
  stopping the parse at the envelope ("every defect named together").
- `core/decompose-capture.ts` no longer imports `types.ts` (`PlanRecord` spells the two plan fields), keeping
  the source-domain graph acyclic.

## Distill (apply mode)

1. advance-phase reuses `claudeFinalTurnHandedBack` instead of re-deriving the `.handback` origin rule.
2. `observeRecordedPlan` takes `PlanRecord`, the type `recordedPlanPath` already reads.
3. `DecomposeStopOutcome.not-in-decompose` and the locked `left-decompose` carry `Phase`, not `string`.

Skipped: the inline `error instanceof Error ? error.message : String(error)` idiom (project-wide, 140 files).
