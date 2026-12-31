# Read-only helpers

These helpers print what the engine already knows. Use them before a mutating operation, or when a refusal needs explaining. `$LOOM_DIR` is defined in [Operations](../operations.md#prerequisites).

## Shared behaviour

- **Read-only, with four exceptions.** No helper documented on this page writes the State File or the evidence ledger, and none takes the TaskGraph lock. None writes the runtime directory except `mutation-check` and `owner-check`, each of which writes one runtime record (their rows below) and updates its line of the attempt's [Open Stop Checks](../verification.md#open-stop-checks); and `run-tests` runs the project's runner, which writes its report at the path the frozen manifest names (its row below). `change-check` writes one receipt outside the repository; `branch-review` only reads there. Each is safe to run while a Wave, a Wave Gate or a subagent is live. `ledger-epoch` never writes, truncates or creates a file, the ledger and the subagent directory included.
- **Which graph.** The TaskGraph helpers read the default State File. Set `LOOM_STATE_PATH` to read a non-default graph.
- **Shared refusals (exit 1).** `contract-status`, `stop-check-plan` and `red-then-green-status` exit 1 with `No task graph at <path>` when no TaskGraph exists, and with the load boundary's error when the graph is unreadable or corrupt. A corrupt graph is never reported as missing.
- **`--task <id>` helpers.** `stop-check-plan` and `red-then-green-status` take exactly one argument. They also exit 1 when `--task` is missing or has no value, when an argument is left unconsumed, and when the Task id is not in the TaskGraph (`No task <id> in the TaskGraph`). A typo never reads as "nothing owed" or "not owed".

| Helper | Answers | Documented |
|---|---|---|
| `helper orchestration status` | where the graph is, and the one next action | [Canonical status](../operations.md#canonical-status) |
| `helper orchestration inspect` | what state one run is in | [below](#inspecting-one-run) |
| `helper contract-status` | where each Acceptance Contract stands | [below](#where-does-each-acceptance-contract-stand) |
| `helper retro-facts [--wave <N>] [--graph <path>]` | the friction the run recorded, per Wave, and which Waves crossed a retro threshold, as JSON (ADR-0083) | [Operations](../operations.md#retrospectives) |
| `helper review-backends [--repo <directory>] [--json]` | how the reviews of each model turned out, over every run kept in the repository's worktrees (ADR-0195) | [below](#which-model-reviews-best) |
| `helper stop-check-plan --task <id>` | what the stop checks would run for a Task | [below](#what-will-the-stop-checks-run-at-a-tasks-stop) |
| `helper red-then-green-status --task <id>` | where a Task stands on red-then-green (I6) | [below](#where-does-a-task-stand-on-i6) |
| `scripts/ledger-epoch.ts` | the facts one attempt recorded | [below](#reading-an-attempts-ledger-epoch) |
| `helper family-sites` | how many second sites each invariant family has in Loom's own source | [Development](../development.md#measuring-second-sites-the-family-site-metric) |
| `helper lint-wave-gate` | the full-tier lint refusal a replayed rejection no longer carries | [Operations](../operations.md#wave-gate-full-tier-lint-refuses-imports-the-branch-allows) |
| `helper suggest-affected-runner [--preset <id>]` | the `affectedRunner` to declare, detected from the repository's `package.json` and lockfile, as a manifest fragment to paste | [Verification](../verification.md#declaring-the-affected-runner) |
| `helper suggest-verification-manifest [--preset <id>]` | a whole Verification Manifest for a project that has none, from the same detection, as JSON for `helper write-verification-manifest` | [Verification](../verification.md#installing-the-manifest) |
| `helper run-tests --files <path>...` | the engine test run: the frozen `affectedRunner`, or the runner of the toolchain that owns the file, over the named test files, ending with the receipt line the evidence ledger records. In a TaskGraph with engine-run test evidence it is the only run settlement counts. Not read-only: the runner writes its report | [Verification](../verification.md#red-then-green-i6-what-a-run-must-be) |
| `helper report-problem --task <id> --kind bug\|scope-need\|contract-wrong --file <path> --statement <text>` | nothing: an implementation agent states a problem it may not repair, and the last output line is the receipt the evidence ledger records. It must be the whole Bash command; a subagent's call in any other form is refused before it runs. It reads the State File and writes nothing | [Verification](../verification.md#problem-reports) |
| `helper mutation-check --task <id>` | which changed lines a Task's tests do not answer. Not read-only: it writes one runtime record and only reads the real workspace | [Verification](../verification.md#task-mutation-check) |
| `helper owner-check --task <id>` | the Wave Gate's owner verification over the owned invariants a Task writes, before it stops: a sibling the matrix test misses, a mutant of the owner it lets survive. Not read-only: it writes one runtime record and only reads the real workspace | [Verification](../verification.md#task-owner-check) |
| `helper change-check [--base <ref>] [--fix] [--title <text>]` | whether a diff passes the implementation checks, with no TaskGraph: lint, typecheck, affected tests, mutation and, with `--fix` or a pull request title that declares a fix, a fix proof. Exits 0 passed (or excepted by the newest commit's `Change-Gate-Exception` trailer), 2 failed, 1 undecided. Not read-only: it writes one receipt outside the repository | [Verification](../verification.md#the-change-gate) |
| `helper branch-review` | whether the branch, as it stands, has been reviewed: some completed review read each changed file's present bytes, and no critical is unanswered. Prints the exact start input of the review it asks for. Exits 0 reviewed, 2 a review or repair is owed, 1 undecided | [Standalone review](../standalone-review.md#the-fix-review) |

## Inspecting one run

`status` answers “where is the graph”; `inspect` answers “what state is this run in, and is it recoverable or stale?”. It is a pure read — it advances nothing.

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration inspect \
  --runs-root <root> --run <run-directory> [--json]
```

It reports the registered program, the machine state read through that program’s own checkpoint shape, every issued slot with its attempt, capture status, the model that answered it (where the run recorded one, ADR-0195) and the diagnostic that refused it, the event tail, and any abandonment marker. Facts it cannot read are reported as `unavailable` with the cause, never defaulted — so an unreadable checkpoint is distinguishable from a run that never wrote one. Prefer it over hand-reading `authority.json`, `program.json`, `checkpoint.json`, and `events/`. Like `status`, it stays available during a Pi runtime-revision skew, because it is exactly what diagnosing that skew needs.

For standalone review, `inspect` calls `inspectStandaloneFacade`, re-proving
independent registration, issued protocol, publication, checkpoint and actual
result/receipt bytes. Only an authenticated done result gets
`renderStandaloneReviewSummary`: emitted/admitted counts, after-refutation counts,
and escaped rows with IDs, reviewers, locations, claims and full current
basis/reason. The canonical result is `result.json` at the Run Directory root,
not `artifacts/result.json`. JSON inspection retains its existing shape; no
summary artifact or model-authored arithmetic becomes authority.

For a standalone review, `inspect` also takes `--lineage` (with the three `--disposition*` flags) and `--replay`; see [Immediate advisory publication](../standalone-review.md#immediate-advisory-publication) and [Native delivery, replay and remediation](../standalone-review.md#native-delivery-replay-and-remediation). Across a branch's review-and-fix passes, `inspect --runs-root <root> --convergence --round <run>...` reports whether the rounds still converge; see [Fix Round convergence](../standalone-review.md#fix-round-convergence).

## Which model reviews best?

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper review-backends [--repo <directory>] [--json]
```

It reads every run in the `reviews` folder of `.claude` and `.pi` in each worktree of the repository (by default the one you are in) and prints a row per model and, under it, one per reviewer:

| Column | Counts |
|---|---|
| `accepted` | answers Loom accepted |
| `refused` | answers Loom did not accept, on a first or a last attempt |
| `failed` | attempts whose child ended without an answer: it failed, was stopped, or could not start |
| `criticals` | criticals in the accepted answers |
| `survived`, `refuted` | what a finished Refutation Panel said of them, also one of a later Wave Gate that carried the review |
| `unverified` | criticals no panel finished over, or that two answers of one reviewer role filed alike |
| `advisories` | advisories in the accepted answers |

`not recorded` is every review made before Loom recorded its model, or whose harness named none. The models did not review the same changes, so compare them over many reviews. An answer nobody decided about, as in a review that was abandoned, is not counted. Runs of a removed worktree are gone, and a copy of a run made elsewhere is counted and not read. A run that cannot be read is named with the reason. It is a pure read. See [ADR-0195](../adr/ADR-0195-a-run-records-which-model-answered.md).

## Where does each Acceptance Contract stand?

Before revising a contract, or to see which acceptance testcases are still allowed to fail, print the Contract Status:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper contract-status
```

It takes no arguments. For each Acceptance Contract, in TaskGraph order, it prints:

- `CT-n  <title>  (contract Task Tn)`;
- the freeze state: `awaiting RED`, `frozen at Wave N` followed by every roster testcase as `<file> › <name> — <anchors>`, or `revised (k revisions); roster cleared until the next Wave Gate re-records it` followed by the re-stamped paths;
- when the contract owes a deferred runtime-seam check ([ADR-0140](../adr/ADR-0140-a-runtime-seam-a-later-wave-writes-is-checked-at-the-first-green-judgement.md)), `runtime seams deferred at Wave N; checked at the first GREEN judgement` followed by each deferred acceptance file as `<file>: <seams> — owed by Tn (Wave N, <support module>), …`;
- each covered Requirement as `AS-00n due Wave N` (the latest Wave of a Task that claims it) or `AS-00n unclaimed`;
- when Tasks build toward the contract in Waves no gate judges, `built in Waves N, K, but no gate requires an acceptance test to pass before Wave M` (population says the same line). Two or more such Waves make the contract late, and the line ends in the plan's `(reason: …)`, or in `(no reason recorded)` when the TaskGraph is older than [ADR-0227](../adr/ADR-0227-a-contract-built-untested-for-two-waves-needs-a-reason.md) or a plan edit made it late;
- one line per completed Wave Gate that ran its acceptance tests, `k of n acceptance tests pass at Wave N`, followed by `; no longer passing: <file> › <name> (passed at Wave M); …` when a test turned red again. Tests are matched by file and name, so one a Contract Revision made stricter is named too. The gate's `done` action says its own Wave's line in `acceptanceStanding`. A red test whose Requirements are not due does not block;
- `revisions: k` when the contract has any Contract Revision.

A TaskGraph without contracts prints the single line `no Acceptance Contracts`. It exits 0, or 1 on the [shared refusals](#shared-behaviour).

## What will the stop checks run at a Task's stop?

Before dispatching a Task, or when a stop check keeps an Agent working and you want to see why, print the Stop-Check Plan for that Task. It covers both the Acceptance Stop Check and the Affected-Test Stop Check:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper stop-check-plan --task T2
```

It takes exactly one argument, `--task <id>`. When the check is on, it prints:

- `T2 (Wave 2): acceptance stop check on`;
- each owed testcase, grouped under its contract id, as `  <file> › <name>`. A roster testcase is owed only when every anchor it carries is due by the Task's Wave;
- `files:` followed by each owed acceptance file, repository-relative;
- `cwd: <runner cwd>`, then `argv: [...]` as JSON, with `{files}` already expanded so each owed file is one argument relative to the cwd, then `report: <report path>`.

When the check is off, it prints one line, `T2 (Wave 2): acceptance stop check off — <reason>`. The reason is one of: no acceptance runner is frozen in the TaskGraph, the Task owes no frozen acceptance testcase due by its Wave (a contract still awaiting RED owes nothing), or the runner command could not be formed for the owed files. In the last case the runner's refusal follows on indented lines.

An `affected tests:` section follows the acceptance lines. When the affected check is on, the section prints:

```text
affected tests:
  changed files:
    <file>              one line per changed file the runner gets as itself, in first-write order
  test support files:
    <file> — <what runs>   one line per changed Test Support File, in first-write order
  declared tests:
    <file>              one line per other declared test file that exists beneath the cwd, in declared order
  cwd: <affected runner cwd>
  argv: [...]           {files} expanded, each file relative to the cwd
  report: <report path>
```

Each section appears only when it lists a file. A changed Test Support File (a Java fixture or harness under src/test/java that the frozen `testFileSuffixes` do not call a test) is never passed as itself; its line says what runs instead: `run through the tests that reach it: <test>, …`, `no test reaches it: not run`, or `its reach could not be resolved (<why>): run as itself` ([ADR-0111](../adr/ADR-0111-junit-file-level-entries-and-test-support-files.md)). The helper reads the test source roots the way the hook does, so the argv it prints is the one the hook launches.

When the affected check is off, the section prints `  affected stop check off — <reason>`. The reason is exactly one of these, in this precedence:
1. no affected runner is frozen in this TaskGraph;
2. this Task's attempt has no changed files beneath the affected runner cwd. Each changed file outside the cwd follows on its own line, as `outside the affected runner cwd: <file>`;
3. every changed file beneath the affected runner cwd is test support that no test reaches, so there is nothing to run. Each such file follows on its own line, as `test support no test reaches: <file>`;
4. every changed file beneath the affected runner cwd is test support reached only by tests outside that cwd, or by none, so there is nothing to run. Each reached file follows on its own line, as `test support reached only by tests outside the affected runner cwd: <file>`, then each unreached one as `test support no test reaches: <file>`;
5. the affected runner command could not be formed for the changed files. The refusal follows on indented lines.

The helper reads the changed files from the Task's live attempt, read-only, through the same `changedFilesAtStop` derivation the hook uses. On Claude Code, the live attempt is the one implementation sidecar naming the Task, read from the session ledger. The subagent directory is shared by every project on the machine, so each sidecar is first placed by the TaskGraph its own record names: one naming another TaskGraph is set aside, even when that TaskGraph has since been deleted. Only a sidecar that may name this TaskGraph and cannot be read as one adds the closing `note:` line saying the changed files may be incomplete. Its causes are a closed set: a file name with no valid session and agent key, a record that cannot be read, malformed JSON, JSON that is not a sidecar record, a record whose session or agent is not the one its file name keys, and a recorded TaskGraph path that may be this one but is not canonical or cannot be resolved. The note quotes the first such sidecar in the same words SubagentStop uses for its own sidecar. A sidecar removed between the listing and the read is an ended attempt and adds no note. With no live attempt, which includes every Pi run, there are no changed files. A live attempt whose ledger epoch cannot be read exits 1 with the cause, so it never reads as "no changed files".

The plan is `planStopChecks`, the one pure function both live checks decide from, on Claude Code and on Pi. So whenever a check's plan reads `off`, that check skips, or for a refused command it notes the refusal and runs nothing. When it reads `on`, the check would launch exactly the printed argv from the printed cwd. A parity matrix test runs the hook, the Pi stop and the helper over the same fixtures to pin this. At the stop itself the live checks also consult per-stop state the plan does not read: each check's block counter (after 3 blocks that check stops blocking), the repository root, the runner lock (another stop may hold it), and, for the affected check, the remaining hook budget. When one of those stops the check, the hook emits a note, the stop proceeds, and the plan still reads `on`. The helper never runs the runner. It exits 1 only on the [shared refusals](#shared-behaviour) and on a live attempt whose ledger epoch cannot be read.

## Where does a Task stand on I6?

Use this before dispatching a Task, while its attempt is live, or after it fails with `proof:red-then-green-unproven:<gap>`. It prints the Red-Then-Green Status for that Task: whether the Task owes I6, how settlement splits its files, what the live attempt shows so far, and what the frozen Proof stores.

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper red-then-green-status --task T1
```

It takes exactly one argument, `--task <id>`. The output has four parts, always in this order.

**1. Header.** One line, `<id> (Wave N, <status>): ` followed by one of:

- `owes I6`;
- `I6 not owed — <reason>`, where the reason is the first of these that applies:
  - `TaskGraph predates I6`: the frozen manifest carries no `testFiles`;
  - `writes Acceptance Contract <id>'s frozen files; the contract gate's red window is its red evidence`: the Task is that contract's contract Task, which never owes I6 (see [Task fails I6](../operations.md#task-fails-i6-red-then-green));
  - `every declared file is a test file: the tests-only Proof is owed`: the Task is a Test-File Task, which owns no implementation file and owes a changed test file and passing tests instead (see [ADR-0144](../adr/ADR-0144-a-task-that-declares-only-test-files-owes-the-tests-only-proof.md));
  - `claimant (acceptance contract)`: the Task is an Acceptance Contract claimant, which waives its new tests;
  - `new tests waived: <reason>`: any other new-test waiver, for example `new tests waived: documentation-only`;
  - `the frozen Proof carries no red-then-green obligation`: the Task requires new tests, but its frozen Proof owes no I6. The State File's load check makes this unreachable for a graph it admits; the line exists so every not-owed answer has a reason;
- `I6 undeterminable — <reason>`: the Task's test-file classification or its Proof is not frozen yet, so settlement could not decide either.

The reason only explains a `not owed` answer. The decision itself is `redThenGreenDuty`, the function settlement uses.

**2. Files.** This part is printed only when the header reads `owes I6`. It shows the same split settlement judges by (`classifyTaskFiles`), with each list in `file_list` order:

```text
test files:
  <file>
implementation files:
  <file>
```

An empty list prints as a single line, `test files: none` or `implementation files: none`. When you see `test files: none`, the Task fails with `no-test-files` (see [Task fails I6](../operations.md#task-fails-i6-red-then-green)).

**3. Live attempt.** This is the I6 judgment over the epoch of the live Claude Code attempt so far, computed by `judgeRedThenGreen` exactly as settlement calls it. It prints one of:

- `live attempt not observable on this harness`: under Pi. The live attempt is never inspected;
- `live attempt: none`: no implementation sidecar names the Task;
- `live attempt: uninspectable — <reason>`: no readable sidecar names the Task, but some implementation attempt sidecars that may name this TaskGraph could not be read, so a live attempt may be missed. A sidecar of another TaskGraph, deleted or not, never causes it;
- `live attempt: unreadable — <reason>`: an attempt is live but cannot be judged. Either several live attempts name the Task, the attempt is rostered without a parseable role, its ledger epoch cannot be read, or the repository root cannot be resolved;
- `live attempt: not judged (no I6 obligation to judge it by)`: an attempt is live, but the header reads `I6 not owed` or `I6 undeterminable`, so there is no obligation to judge it against;
- `live attempt: shown`, followed by the three facts in order:

  ```text
  live attempt: shown
    red #<index> <command>
    first implementation write <path>
    green #<index> <command>
  ```

- `live attempt: proof:red-then-green-unproven:<gap>`, with ` (untrusted runs only)` added when the gap's `untrustedOnly` is true. The gaps are listed in [Task fails I6](../operations.md#task-fails-i6-red-then-green).

Only a `shown` judgment carries ledger references. `#<index> <command>` names a qualifying run: `index` is the run's 0-based position in the epoch's ordered events, and `command` is that run's command. For an unproven judgment the helper prints only the gap. It does not show references for steps met before the gap, because the judge returns none and inferring them would re-derive the judgment.

**4. Stored result.** This is the red-then-green result recorded in the Task's frozen Proof. The Proof holds each obligation's latest evaluation, so a Task pending a retry shows its latest gap. It prints one of:

- `stored: no proof (legacy)`: the Task carries no frozen Proof;
- `stored: no red-then-green obligation`: the frozen Proof owes no I6;
- `stored: pending`;
- `stored: shown`, followed by the same three indented `red`, `first implementation write` and `green` lines as a live `shown`;
- `stored: proof:red-then-green-unproven:<gap>`: the failure kind settlement wrote to the receipt. A Proof failure other than an I6 gap reads `stored: proof:<kind>`.

Problems with the live attempt (an uninspectable sidecar set, several live attempts, an unreadable epoch, an unresolvable repository root) and an undeterminable duty each print as their own line, and the helper still exits 0. It exits 1 only on the [shared refusals](#shared-behaviour).

## Reading an attempt's ledger epoch

Use this when a red-then-green (I6) result, or a `red #3` / `green #5` reference, needs checking against what the agent actually ran and wrote. The script prints one epoch of a session's evidence ledger, or lists the session's epochs. It is a script in the Loom package, not a `helper` operation:

```bash
# List the session's epochs, with each epoch's fact count.
bun --cwd=/ "$LOOM_DIR/scripts/ledger-epoch.ts" --session <session-id>

# Print one attempt's facts, numbered as I6 settlement numbers them.
bun --cwd=/ "$LOOM_DIR/scripts/ledger-epoch.ts" --session <session-id> --agent <agent-id> --type <agent-type>
```

`--agent` and `--type` are given together or not at all. The session id is the Claude Code session that dispatched the Task (`CLAUDE_CODE_SESSION_ID` in the orchestrator's Bash commands).

**Which epoch is the attempt's.** An epoch is `<agentId>:<agentType>`, the same identity settlement builds with `epochOf` when it judges the attempt. The agent id is the `agentId` of the Task's implementation-attempt sidecar (`<session>.<hex agent id>.implementation-attempt.json` in the subagent directory). The agent type is the subagent type the Task was dispatched with, without its plugin namespace: `loom:code-implementer-agent` is `code-implementer-agent`. The settlement line names the Task, not the agent, and cleanup removes the sidecar once the attempt settles. When neither is at hand, run the index form first: it prints each epoch in the order it first appears in the ledger, as `<agentId>:<agentType> — <n> fact(s)`, below a `<n> epoch(s)` header.

**Positions.** The epoch view opens with `epoch <agentId>:<agentType> — <n> fact(s)` and prints one line per fact, `#<N> <Kind> …`. `N` is the fact's 0-based position in the epoch's ordered events, the same array settlement hands the I6 judge, so it is the number I6 evidence cites. If the evidence reads red `#3`, first write `#4`, green `#5`, those are lines `#3`, `#4` and `#5` here. Duplicate deliveries (the same `callId` and event recorded twice) are already dropped, exactly as settlement drops them, so the numbering never counts a fact twice. Records are printed as recorded. Nothing is reordered, escaped or truncated, and no `callId` is shown.

**How each fact reads.**

- `#N FileWrite <path> (via tool)` or `(via shell)`: a write through an edit tool, or one a shell command minted (such as `mv`, `cp` or a redirect).
- `#N FileRead <path>`.
- `#N SandboxRun exit <code>`: the sandbox receipt of a sandboxed Bash command (a security-audit child's observed run).
- `#N ProblemReport <task> <kind> <place>`, followed by its statement on an indented line: what the agent said with `helper report-problem` ([Problem Reports](../verification.md#problem-reports)). The place is the file, with the line or the testcase when the report names one.
- `#N TestRun <command>`, followed by indented detail lines:
  - `exit <code>`, or `exit none recorded` when the ledger holds no exit code for the run;
  - `no structured report` when no runner report was parsed for the run, or `report <source>: total <t>, failed <f>` when one was, followed by:
    - `per-file results not recorded` when the report carries no per-file results;
    - otherwise one line per test file, in report order: `<file>: executed <e>, failed <f>, skipped <s>`, with `, collection error` added when the file failed to collect. A report with an empty result list reads `no per-file results`.

A run that reads `exit none recorded`, `no structured report` or `per-file results not recorded` is never a qualifying run, because a qualifying run needs an exit code and a parsed report with per-file results (see [Task fails I6](../operations.md#task-fails-i6-red-then-green)). Such runs are what a `red-missing` or `green-missing` gap with `untrustedOnly: true` means: tests ran, but no run qualified. The view shows the facts; it does not mark which runs qualify.

**Where the ledger is.** The script reads `$LOOM_SUBAGENT_DIR/<session>.evidence.jsonl`, with `LOOM_SUBAGENT_DIR` defaulting to `/tmp/claude-subagents`, the same file the hooks append to and settlement reads. Set `LOOM_SUBAGENT_DIR` to read a ledger elsewhere. The SessionStart stale sweep deletes old ledgers, so read the epoch while the session's files are still there.

**Outcomes and exit codes.**

- **0**: the view was printed on stdout. An epoch with no facts prints `epoch <agentId>:<agentType> holds no facts`, and an existing ledger with no records prints `ledger holds no epochs`. Both are statements, not refusals: they mean the ledger exists and holds nothing for that query.
- **1**: a ledger refusal on stderr, with empty stdout. `ledger-epoch: no evidence ledger at <path>` names the path it looked for. A missing ledger is refused rather than read as empty, so it never looks like "the agent recorded nothing". An unreadable or corrupt ledger relays the engine's own message, `ledger-epoch: evidence ledger <path> is corrupt; refusing partial evidence: line N: <error>`. `line N` counts non-blank lines, which in practice is the physical line.
- **2**: a usage refusal on stderr, with empty stdout: the reason, then the usage line. It covers a missing `--session`, `--agent` without `--type` or the reverse, an unknown or leftover argument, and an id the engine's identity parsers reject, such as `--session ../x`. No argument can address a file outside the subagent directory.

**What it does not do.** It never judges I6: it does not say whether a run qualifies or whether the Task's red-then-green order holds. For that judgment, run [`helper red-then-green-status`](#where-does-a-task-stand-on-i6). It covers only Claude Code attempt epochs. A Pi implementation child's epoch, recorded under its parent-issued write grant, is not covered, and the script prints no machine-readable output.
