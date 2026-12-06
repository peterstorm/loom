# ADR-0129: A decomposition is admitted only when every obligation is answered

## Status
Accepted (2026-12-06). Applies ADR-0128's rule to decomposition; closes loom#328 and loom#300.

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
  - It reads every test file (by the frozen manifest's suffixes) and asks the pure `testReferencesPath`. The
    matcher reads TS/JS import specifiers and path aliases, Java fully qualified names and packages, Rust module
    paths and `mod` declarations, repository paths, and paths relative to the test.
  - For each declared non-test file that exists, admission is refused unless one of the tests that reference it is
    in the same Task's `file_list` or in a Task of an earlier Wave. The refusal names the tests.
  - The only escape is a typed waiver `{path, test, reason}` in `pinning_waivers`. A waiver that names an absent
    file, a test that does not pin the file, or a pair already in scope is refused.
  - A test that cannot be read makes admission unavailable; it is never treated as pinning nothing.
- **One admission, at production (B11).** `admitDecomposition` runs the shape, the plan bindings, the plan
  obligations and the pinning scan, and names every defect in one refusal. It runs when the agent stops: the
  Claude SubagentStop and the Pi result read its final message (pure JSON; prose is a defect).
  - Admitted: the TaskGraph records `decompose_capture` `{kind:"admitted", payloadSha256, agentId, attempt}`,
    where the digest is the sha256 of the payload's canonical JSON.
  - Refused, on a Claude agent that has not handed back, before attempt 3: the stop is blocked with every defect
    (`## Refused decomposition: …`), so the same agent answers again. `dispatch` returns that block before cleanup.
  - Refused otherwise (a handed-back agent, any Pi result, the last attempt): it is recorded as
    `{kind:"refused", defects}` and the stop fails. A plan that cannot be read or a repository that cannot be
    scanned records nothing: that is the engine's failure, not the agent's.
- **The retry carries the defects as data.** While the capture is refused, `validate-phase-order` blocks a
  decompose-agent spawn whose prompt does not contain the retry block verbatim.
- **Installation is bound to the capture.** `populate-task-graph` refuses when no capture exists, when the capture
  is refused, or when the piped payload's digest is not the admitted one. It checks the digest again under the
  TaskGraph lock. It then runs the same admission again before writing, so a plan or a test that changed since the
  stop is still caught.

## Consequences

**Positive:**
- No installed Task holds an answer the agent did not give, and a refusal lists every defect at once.
- A Task can no longer be scheduled without the test that pins its file.
- A hand-edited or hand-written graph cannot be installed; a correction goes through the agent.

**Negative:**
- Payloads grow by three fields per Task, most of them `[]`.
- Admission scans every test file in the repository twice per decomposition (stop and population); a very large
  test file is refused rather than skipped.
- The reference matcher is lexical. It can see a pin that is only a string in a test fixture. The repair is a
  waiver with a reason, or listing that test.
- The binding is a digest of the admitted value, not stored bytes: the orchestrator must still pipe the reply, and
  whitespace or key order may differ.
- `validate-task-graph --decompose-payload` stays a shape check. It does not read the plan or scan the
  repository, so it can pass a payload that the stop then refuses.
