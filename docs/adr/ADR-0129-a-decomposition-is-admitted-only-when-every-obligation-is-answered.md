# ADR-0129: A decomposition is admitted only when every obligation is answered

## Status
Accepted (2026-12-06). Applies ADR-0128's rule to decomposition; closes loom#328 and loom#300. Amended by
[ADR-0133](ADR-0133-a-task-that-removes-a-symbol-holds-its-callers.md): a fourteenth Task field, `removed_symbols`.

Amended by [ADR-0168](ADR-0168-a-reshaped-type-travels-with-the-files-that-depend-on-its-shape.md) (2026-12-24): a
sixteenth Task field, `reshaped_types`.

## Context
The decompose agent's task graph is the engine's most consequential LLM answer: every later Task, Wave and gate
is derived from it. Admission had filled in for the agent wherever it fell short (loom#328):

- An omitted `depends_on`, `plan_context` or `judged_paths` was defaulted to "none".
- An unknown Task key was dropped without a word, and pre-stamped execution state was stripped.
- `--fix` rewrote the payload before installing it.
- A `new_tests` waiver was second-guessed by a keyword list (NO_TEST_KEYWORDS) whose only output was a stderr
  WARNING.
- A plan decision `AD-N` or a pipeline node without a Task surfaced late or never.
- `populate-task-graph` installed whatever JSON was piped to it, including a hand-edited graph.

loom#300 is the same failure in another field. Task T43 declared scripts/verify.sh but not
scripts/\_\_tests\_\_/verify-shell.test.ts, which pins it. The implementer could not change the file without
breaking a test outside its scope, and nothing said so until the Wave ran.

## Options Considered

1. **Keep defaults, add warnings.** Rejected: a warning on stderr is not an answer, and the default is still an
   answer the agent never gave.
2. **Check at the wave gate.** Rejected: the defect is visible when the graph is produced; finding it a Wave later
   costs an implementation attempt.
3. **One admission at production and at installation, binding what is installed to what was admitted (chosen).**

## Decision

**A decomposition is admitted only when every field of every Task is answered and every obligation the plan and
the repository issue is met; the engine never fills, strips or repairs, and it installs only the admitted answer.**

- **Every field answered (B1).** `depends_on`, `plan_context`, `judged_paths`, `plan_obligations` and
  `pinning_waivers` are required on an authored Task. An explicit `[]` (or `""` for `plan_context`) is the answer
  "none"; an omission is refused with the field and the way to say "none".
- **An exact field set (B2).** A decompose Task carries exactly its thirteen fields (`DECOMPOSE_TASK_FIELDS`). Any
  other key is refused, naming the key and the Task. Execution state (`status`, `findings`, hashes) is refused by
  name, never stripped.
- **No repair (B3).** `--fix` is refused by `populate-task-graph` and by `validate-task-graph --decompose-payload`.
  On an operator's stored graph, every change `--fix` makes is listed in its output. Discarding a malformed
  `depends_on` is data loss: it is refused unless `--accept-data-loss` is given, and the note names the discarded
  value to restore by hand.
- **Waivers agree with path classes (C1).** The keyword list and its warning are gone. A `documentation-only` waiver
  is refused when a declared path is not a document (`reviewedFileClass`). A `generated-artifact` waiver is refused
  when a declared path is not generated: in this engine, a generated path is one declared by the Task that answers
  the plan's `pipeline-codegen` obligation. The refusal happens when the payload is parsed.
- **Plan obligations (B9).**
  - Each `### AD-N` under the plan's `## Architectural Decisions` needs exactly one `adr-writer-agent` Task that
    names `{"kind":"decision","id":"AD-N"}` in `plan_obligations`.
  - A plan `## Pipeline` needs one `{"kind":"pipeline-codegen"}` Task.
  - Each pipeline node needs one `{"kind":"pipeline-node","node":…}` Task that depends on the codegen Task.
  - A missing, doubled or unissued answer is refused, naming the obligation (`core/plan-obligations.ts`).
- **Pinning tests (loom#300).**
  - The shell lists the repository: Git's tracked and untracked files, or a bounded walk outside Git.
  - It reads every test file (by the frozen manifest's suffixes) and asks the pure `referencesFile` (named testReferencesPath until
    [ADR-0143](ADR-0143-a-removal-travels-with-the-files-that-reference-it.md) shared it with the Removal rule). The
    matcher reads TS/JS import specifiers and path aliases, Java fully qualified names and packages, Rust module
    paths and `mod` declarations, repository paths, and paths relative to the test.
  - For each declared non-test file that exists, admission is refused unless one of the tests that reference it is
    in the same Task's `file_list` or in a Task of an earlier Wave. The refusal names the tests.
  - The only escape is a typed waiver `{path, test, reason}` in `pinning_waivers`. A waiver that names an absent
    file, a test that does not pin the file, or a pair already in scope is refused.
  - A test that cannot be read makes admission unavailable; it is never treated as pinning nothing. That includes
    a test that is a symlink to a target outside the repository or to nothing, and a test that is not a regular
    file (a FIFO, a socket): each is named, never skipped. A symlink inside the repository is read at its target.
  - The walk outside Git skips dot-directories and the named set `WALK_SKIPPED_DIRECTORIES` (`node_modules`,
    `target`, `build`, `dist`): installed dependencies and build output, which hold no test a Task could break.
    Inside Git the listing is Git's own.
- **One admission, at production (B11).** Admission parses the reply once (`parseDecomposition`: the envelope, then
  every field of every Task, then the roster rules over the Tasks that parsed), observes the run in the shell (the
  recorded plan, and the repository once for every rule that judges the roster by its files, `observeRepository`,
  loom#349), and decides in the pure core (`core/decompose-admission.ts`:
  `decideDecomposition`), naming every defect in one refusal (`NonEmpty`). It runs when the agent stops: the Claude
  SubagentStop and the Pi result read its final message (pure JSON; prose is a defect).
  - The reply is a `DecomposeReply`: the JSON value and its digest (the sha256 of its canonical JSON), built by one
    constructor, so a digest is never paired with another payload.
  - The plan is the run's recorded plan (`recordedPlanPath`: `plan_file`, then the architecture artifact), read
    once. When the run records one and it cannot be read, admission is unavailable. When the run records none, the
    payload's own `plan_file` is read, and one that cannot be read is a defect of the reply, refused by name.
  - The agent id is parsed at each harness boundary (`DecomposeAgentId`, trimmed and non-empty). A Claude stop with
    no usable `agent_id` captures nothing and says so. A Pi result is `pi:<tool call id>:<result index>`; a result
    with no tool call id captures nothing and names the result, never a made-up id.
  - Admitted: the TaskGraph records `decompose_capture` `{kind:"admitted", payloadSha256, agentId, attempt}`.
  - Refused, on a live Claude agent (`AgentLiveness` `live`: its final turn delivered no `SubagentHandback`), before
    attempt 3: the stop is blocked with every defect (`## Refused decomposition: …`), so the same agent answers
    again. `dispatch` returns that block before cleanup.
  - Refused otherwise (a handed-back agent, any Pi result, the last attempt): it is recorded as
    `{kind:"refused", agentId, attempt, defects, planSha256}` and the stop fails. `planSha256` is the digest of the
    plan the refusal judged (null when the run records none). A recorded plan that cannot be read or a repository
    that cannot be scanned records nothing: that is the engine's failure, not the agent's.
  - The attempt is counted from the capture read under the TaskGraph lock, and the phase is checked again there.
    A stop that finds the run outside decompose returns `not-in-decompose`: Claude reports it, and Pi settles the
    result as a phase agent's.
- **The retry carries the defects as data, for the plan they describe.** While the capture is refused and the run's
  plan still has the digest the refusal recorded, `validate-phase-order` blocks a decompose-agent spawn whose
  prompt does not contain the retry block verbatim. After a loop-back that changes the plan, the old refusal binds
  nothing. A loop-back that leaves the plan's bytes as they were keeps the refusal binding: its defects still
  describe that plan. A plan the gate cannot read blocks the spawn, since whether the refusal binds cannot be known.
  Clearing the capture when the run leaves decompose was rejected: whether a refusal still holds depends on the
  plan, not the phase, and the admitted capture must outlive decompose for re-population in execute.
- **Installation is bound to the capture.** `populate-task-graph` refuses when no capture exists, when the capture
  is refused, or when the piped payload's digest is not the admitted one. It checks the digest again under the
  TaskGraph lock. It then runs the same admission again before writing, so a plan or a test that changed since the
  stop is still caught. Re-population in execute installs only the same captured reply.
- **One judgement for operators too.** `validate-task-graph --decompose-payload` is a read-only shell over the same
  admission, against the run's TaskGraph and frozen manifest. On admission it prints the digest the stop captures;
  that is the one entry point that computes a decomposition digest outside the stop.

## Consequences

**Positive:**
- No installed Task holds an answer the agent did not give, and a refusal lists every defect at once.
- A Task can no longer be scheduled without the test that pins its file.
- A hand-edited or hand-written graph cannot be installed; a correction goes through the agent.

**Negative:**
- Payloads grow by three fields per Task, most of them `[]`.
- Admission scans every test file in the repository at each stop and at population (and at each
  `--decompose-payload` check); a very large test file is refused rather than skipped.
- The reference matcher is lexical. It can see a pin that is only a string in a test fixture. The repair is a
  waiver with a reason, or listing that test.
- The binding is a digest of the admitted value, not stored bytes: the orchestrator must still pipe the reply, and
  whitespace or key order may differ.
- A refused capture stays in the TaskGraph after the run leaves decompose. It binds nothing once the plan changes,
  but a loop-back that leaves the plan untouched still requires the retry block on the next spawn.
- Every decompose spawn after a refusal reads the plan's bytes once more, in `validate-phase-order`.
