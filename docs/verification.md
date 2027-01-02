# Verification

What Loom runs to check a Task or a Wave, and how an operator configures it: the verification manifest, critical-repair checks, the Change Gate, the five stop checks, implementation attempts and their settlement, Problem Reports, owner verification at the Wave Gate, the distill pass, and Acceptance Contracts with their skeletons. The read-only views of this state are in [Helpers](reference/helpers.md#read-only-helpers).

## The verification manifest

`.loom/verification-manifest.json` is the operator's declaration of the commands Loom may run in a project: the Wave completion checks, the two stop-check runners, the test-file classification, and two switches. Task population reads the file and freezes the result into the TaskGraph. A manifest change reaches only TaskGraphs populated after it, and the digest of a TaskGraph frozen earlier never changes. With no file, the engine default applies: only the engine-reserved checks, whose ids start `loom:`.

This is Loom's own manifest, with explicit values for the three optional settings it leaves out:

<!-- wire-example: verification-manifest -->
```json
{
  "schemaVersion": 2,
  "kind": "loom-verification-manifest",
  "checks": [
    {
      "id": "project:verify",
      "scope": "wave",
      "executable": "npm",
      "args": ["run", "verify"],
      "cwd": ".",
      "timeoutMs": 1800000,
      "report": { "kind": "required-file", "path": ".loom/completion-reports/verify.junit.xml" }
    }
  ],
  "acceptanceRunner": {
    "executable": "npm",
    "args": ["run", "test:acceptance", "--", "{files}"],
    "cwd": "engine",
    "timeoutMs": 120000,
    "report": { "kind": "required-file", "path": ".loom/completion-reports/acceptance.junit.xml" }
  },
  "affectedRunner": {
    "executable": "npm",
    "args": ["run", "test:affected", "--", "{files}"],
    "cwd": "engine",
    "timeoutMs": 200000,
    "report": { "kind": "required-file", "path": ".loom/completion-reports/affected.junit.xml" }
  },
  "testFileSuffixes": [".test.ts", ".spec.ts", ".test.tsx", ".spec.tsx"],
  "testSupportRoots": ["test/fixtures"],
  "distillPass": "on",
  "taskMutationCheck": "on"
}
```

| Key | Schema | Value |
|---|---|---|
| `schemaVersion` | 1, 2 | `1` or `2`. Schema 1 takes only `kind` and `checks` and refuses every optional key below. |
| `kind` | 1, 2 | Exactly `"loom-verification-manifest"`. |
| `checks` | 1, 2 | The project's Wave checks; `[]` is allowed. Each check has exactly `id`, `scope` (`"wave"`), `executable`, `args`, `cwd`, `timeoutMs` (an integer from 1 through 86400000) and `report`; in schema 2 it may also have `unaffectedBy` (next row). Duplicate ids and the reserved `loom:` prefix are refused. `report` is `{"kind":"not-required"}`, or `{"kind":"required-file","path":…}` with the path beneath `.loom/completion-reports/`. Two checks may not name the same path, because the later run would replace the earlier one's report; a TaskGraph frozen with such a pair before the rule still loads. A check that critical remediation may select must use `required-file` ([Enrolling a critical-repair check](#enrolling-a-critical-repair-check)). |
| `checks[].unaffectedBy` | 2 | Optional. A non-empty list of distinct entries naming what cannot affect the check: a repository-relative path (itself and everything beneath it, without a trailing slash) or `*.<suffix>`, for example `["docs", "*.md"]`. The check's last clean pass then answers any later suite of the run's TaskGraph, in whichever Wave Gate run, while the check and every other path are unchanged and its report is still on disk as it was written; the result names the run in `reusedFrom` ([ADR-0194](adr/ADR-0194-a-completion-check-is-not-repeated-for-paths-that-cannot-affect-it.md)). A suite that rejects the check, rejects acceptance on a failure its report can be behind, or finds a class-level error in that report forgets the pass, so the next suite runs it. Declare only what the command never reads: a test suite that checks the documentation is affected by it. The files of an Acceptance Contract always count. The key enters the manifest digest only when declared, so a check without it keeps the digest it always had. |
| `acceptanceRunner` | 2 | Optional. The runner of the [Acceptance Stop Check](#acceptance-stop-check-claimants), and of single changed tests in [the Change Gate](#the-change-gate): exactly `executable`, `args`, `cwd`, `timeoutMs` and `report`. |
| `affectedRunner` | 2 | Optional, same form, but required before any Task may owe red-then-green (see [Population refuses an unprovable roster](#population-refuses-an-unprovable-roster)). The runner of `helper run-tests` (engine-run test evidence), of the [Affected-Test Stop Check](#affected-test-stop-check), of the [Task mutation check](#task-mutation-check) and of [owner verification](#owner-verification-blocks-a-wave-gate)'s mutation runs. |
| `testFileSuffixes` | 2 | Optional. A non-empty list of distinct suffixes, none containing a path separator. Without it, the freeze records the engine default (`.test.ts`, `.spec.ts`, `.test.tsx`, `.spec.tsx`) as `testFiles: { source: "engine-default", … }`. The same classification decides I6's test and implementation files, the Distill Scope and the files the Task mutation check mutates. A suffix ending in `.java` also freezes the Java test source root, so a Java file under src/test/java that no suffix calls a test is a [Test Support File](#test-files-test-support-files-and-implementation-files). |
| `toolchains` | 2 | Optional. A non-empty list of further toolchains, each owning one directory: exactly `directory`, `testFileSuffixes` and `affectedRunner`. See [A repository of several toolchains](#a-repository-of-several-toolchains). |
| `testSupportRoots` | 2 | Optional. A non-empty list of distinct repository-relative directories, each with forward slashes, no leading or trailing slash and no empty, `.` or `..` segment. Every file beneath one that no suffix calls a test is a [Test Support File](#test-files-test-support-files-and-implementation-files) ([ADR-0152](adr/ADR-0152-a-file-under-a-test-root-is-a-test-support-file-not-an-implementation-file.md)). Frozen as `testFiles.supportRoots`, in the digest only when a root applies. |
| `distillPass` | 2 | Optional, `"on"` or `"off"`; absent means on. Switches [the distill pass](#the-distill-pass-distill-task). |
| `taskMutationCheck` | 2 | Optional, `"on"` or `"off"`; absent means on. Switches the [Task mutation check](#task-mutation-check). |
| `attemptWorktrees` | 2 | Optional; absent means off. Exactly `use` (`"on"` or `"off"`) and `ignoredFiles`: whether each Task attempt works in a Git worktree of its own ([ADR-0167](adr/ADR-0167-each-task-attempt-works-in-its-own-worktree.md)). `ignoredFiles` is a list, possibly empty, of distinct repository-relative files and directories that Git ignores and an attempt needs, such as generated code; each is copied into the worktree and never copied back. Loom's own records, Git metadata, `node_modules` (linked already) and a whole harness directory are refused. With `"on"`, each implementation agent starts in its own worktree, on Claude Code and on Pi (`.claude/worktrees/agent-*`, `.pi/worktrees/agent-*`). Its edits outside it are refused, and its declared files reach the main tree only when the Task settles as implemented. If the main tree's version of one changed meanwhile, nothing is installed and the settlement is `infrastructure-blocked` (`attempt-installation-failed`), naming the files. Where bubblewrap (Linux) or Seatbelt (macOS) works, its Bash commands find the main tree and the shared Git directory read-only. Elsewhere, and in a Claude Code session whose start hook could not set its shells up, each spawn says that containment is off. A Pi whose shell does not read `BASH_ENV` — its settings may name another shell, and without bash it falls back to `sh` — is reported the same way. |

Every key is frozen at population and covered by the manifest digest. The switches are in the digest only when declared, so a manifest that does not declare one freezes to the digest it always had. Any other value for a switch is refused.

### A repository of several toolchains

A Java project whose `scripts/` directory is tested with Bun declares Maven as the `affectedRunner` and Bun as a toolchain ([ADR-0207](adr/ADR-0207-each-directory-may-name-its-own-test-runner.md)):

<!-- wire-example: none — two keys of a manifest, not a whole one -->
```json
"testFileSuffixes": ["Test.java"],
"toolchains": [
  {
    "directory": "scripts",
    "testFileSuffixes": [".test.ts"],
    "affectedRunner": {
      "executable": "bun",
      "args": ["test", "--reporter=junit", "--reporter-outfile=.loom/completion-reports/scripts.junit.xml", "{files}"],
      "cwd": ".",
      "timeoutMs": 120000,
      "report": { "kind": "required-file", "path": ".loom/completion-reports/scripts.junit.xml" }
    }
  }
]
```

- **One owner per file.** A toolchain owns every file beneath its `directory`, source included, and there only its own suffixes name a test. The `affectedRunner` owns every other file. A test file whose owner's suffixes do not name it counts as an implementation file, so wherever a test file is required it is refused; add its suffix to that owner's `testFileSuffixes`.
- **Refused:** two directories of which one holds the other, a runner whose `cwd` does not hold its directory, a report path another runner or a Wave check writes, and `toolchains` without an `affectedRunner`.
- **Asked of the owner:** `helper run-tests` with its baseline runs, whether a declared test is collected, the [Task mutation check](#task-mutation-check) and [owner verification](#owner-verification-blocks-a-wave-gate). A mixed Task names all its test files in one `helper run-tests` call. The runners then run one after another, and the one receipt holds every runner's report, so the Task is proven only when each of its files passed. A result a runner reports for a test file another runner owns is removed, and stderr names the runner and the files.
- **Not asked of it yet:**
  - The [Affected-Test Stop Check](#affected-test-stop-check) runs the `affectedRunner` only. When an attempt changed a file another toolchain owns, a passing check is recorded as an [Open Stop Check](#open-stop-checks) that names the file, never as a pass.
  - [The Change Gate](#the-change-gate) leaves its test steps undecided over such files.
  - There is one `acceptanceRunner`, so the tests of an Acceptance Contract must be files it runs.
  - `helper suggest-affected-runner` suggests the `affectedRunner` only.

A manifest without the key freezes to the digest it always had.

### Runner form

Every runner gets the same form checks as a project check:

- `{files}` must be exactly one whole argument. The engine replaces it with the file paths, one argument each, written relative to the runner's `cwd`: with `"cwd": "engine"`, `engine/tests/x.test.ts` is passed as `tests/x.test.ts`.
- The executable and argv follow the project-check rules: the allowlist and no shell. The allowlist and the argv policy are listed under [Command policy](#command-policy). `npx` is not on the allowlist, and `npm` must name a script (`run`, `run-script`, `test`, `check` or `build`), so Loom's `vitest related` goes through the engine's `test:affected` script. A project that calls its runner directly declares, for example, `"executable": "vitest"` with `"args": ["run", "--reporter=junit", "--outputFile=.loom/completion-reports/acceptance.junit.xml", "{files}"]` and `"cwd": "."`.
- `report` is a `required-file` beneath `.loom/completion-reports/`; the affected runner's is a JUnit report. Its path must differ from every Wave check's and from every other runner's.
- `timeoutMs` is at most 240000 for each runner, inside the SubagentStop hook's 300 s timeout. A change set touching a hub module can select thousands of related tests (Loom's own `handler-routes.ts` took 138 s). Because the affected runner launches only when the time left holds its whole timeout, its `timeoutMs` plus the acceptance run's actual duration must fit in 270 s. Loom's own manifest declares 200000, which leaves 70 s for the acceptance run.

### When a report is missing

Just before it runs a command of the manifest, Loom creates the directory of its `report`, when it is not there yet, one component at a time and inside the repository only. You never create it, and it does not count as a change to the workspace. A link on the way is refused, and the command does not run (`path-rejected`).

A command with a `required-file` report that ends without a new file at that path has proved nothing, whatever its exit status. A Wave check is then rejected as `missing-report`, a stop check decides nothing, and `helper run-tests` prints a receipt whose report is null, or a runner crash after a non-zero exit. The message says what is at the path:

| Message | Cause |
|---|---|
| `nothing is at <path>` | The command wrote no report, or wrote it elsewhere. |
| `the file at <path> is from before the run` | The same, and an older report is still there. |
| `what is at <path> is not a regular file` | Usually a directory of that name is in the way. Remove it. |
| `the runner's report <path> is empty` | `helper run-tests` only: the runner opened the file and wrote nothing. |

The rest of the message depends on how the command ended. After exit code 0 it says what the command must do. A command that failed may never have come to its report, so its own output is what explains it: the gate and the stop checks then give the exit code or the signal instead, a stop check with the end of the output, and `helper run-tests` prints the output and counts a runner crash. A Wave check accepts an empty file as its report, unless acceptance tests are judged from it. To correct a command that exits 0:

- Its reporter must write to exactly the path under `report`. That path counts from the repository root, but a relative path in `args` counts from `cwd`: with `"cwd": "engine"`, start it with `../`.
- The runner may need its reporter named as well as the file (`--reporter=junit` for Vitest and Bun).
- Run the command by hand from its `cwd` and look for the file.

A manifest is frozen at population, so a corrected one takes effect with the next TaskGraph.

### Stopping a command

At its time limit a command's whole process group gets `SIGTERM`, a short grace, then `SIGKILL`. The command itself often ends on the first while a process it started does not (a test runner's workers, Maven's forked JVM). The group's number alone could then name another program's group, so the engine lists the group before the first signal. If the command itself has ended by the end of the grace, the second signal is sent only when a process seen then is still in the group, with the same id and start time; otherwise the check says that it could not confirm the end, and why. While the command itself is still running, the second signal is sent regardless.

A command that ends by itself must leave no process behind. A test runner often closes while the workers it stopped are still exiting, so its group gets the same short grace to be gone ([ADR-0225](adr/ADR-0225-a-process-still-exiting-was-not-left-behind.md)). A process that is still there after it makes the check `process-tree-survived`: nothing the command reported counts, because that process could still have written the report. A check with a report is read only once the whole group is gone.

A Wave check stopped this way decided nothing ([ADR-0200](adr/ADR-0200-a-check-that-ran-out-of-time-decided-nothing.md)). The gate blocks and names the check and its limit, whatever its report says. Free the machine of other work, then `resume` the same run: the suite runs again, except for the checks a [recorded pass](adr/ADR-0194-a-completion-check-is-not-repeated-for-paths-that-cannot-affect-it.md) answers. A failure another check decided is given in full in the same message, which is the only place it is kept, and is judged again too. When the stopped check had a report to write, the acceptance tests are not judged, and a check whose report may be behind an acceptance failure is run again as well. A check that never finishes within its limit blocks every resume: when it is stopped again on a free machine, it hangs or its limit is too short. The manifest stays frozen, but the operator can [raise the limit of that check](reference/recovery.md#raising-the-time-limit-of-a-wave-check) for the rest of the run.

### Following a running suite

`helper orchestration start wave-gate`, `resume` and `decide` run the completion suite before they print their action, which can take as long as its checks together. Meanwhile they write one JSON line per event on stderr; stdout holds the action alone.

| `kind` | When | Beside `at`, `runId`, `check` and `position` (`"2 of 4"`) |
|---|---|---|
| `wave-suite-check-started` | a check starts | `timeLimitMs`, for a check of the manifest |
| `wave-suite-check-ended` | it ended | `outcome` and `durationMs`; `note`, when it exited by itself, not by a signal, but took nine tenths of its limit or more |
| `wave-suite-check-reused` | a [recorded pass](adr/ADR-0194-a-completion-check-is-not-repeated-for-paths-that-cannot-affect-it.md) answers it, so it does not run | `reusedFrom`, the run that ran it |

<!-- wire-example: none — progress lines the engine writes for a person to follow; no Loom parser reads them -->
```json
{"kind":"wave-suite-check-started","at":"2026-12-27T03:11:04.000Z","runId":"wave-3","check":"project:tests","position":"2 of 3","timeLimitMs":625000}
{"kind":"wave-suite-check-ended","at":"2026-12-27T03:21:22.000Z","runId":"wave-3","check":"project:tests","position":"2 of 3","outcome":"exit 0","durationMs":618000,"note":"took 618000 ms of its limit of 625000 ms, so a busier machine may stop it: the user can raise the limit for the Waves after this one (raise-time-limit, docs/reference/recovery.md)"}
```

The engine's lint comes first, then the manifest's checks, then owner verification when the Wave has it. `outcome` says how the process ended (`exit 1`, `exit 0, report missing`, `stopped at its time limit`, `ended by SIGKILL`, `undecided: …`), not whether the gate accepts it: a failing acceptance test can be expected, and a passing one can be missing. A check whose recorded report another check replaced runs after all, under the same position. A suite answered from a stored result runs nothing and writes no line. A line that cannot be written is dropped and changes nothing.

A `note` is the time to [raise the limit](reference/recovery.md#raising-the-time-limit-of-a-wave-check), before a busier machine stops the check. Raise it once this Wave's gate is done: while the suite is accepted the command is refused, and a raise during a run makes the suite run again. The duration stands in this line only; Loom records it nowhere.

Under Claude Code a Bash call ends after at most 10 minutes, so run the three with the tool's `run_in_background: true` and send both streams to files outside the repository; [`/wave-gate`](../commands/wave-gate.md) has the command. A file that changes inside the repository during the suite blocks it as a drifted workspace. Pi's bash tool has no time limit unless the call names one.

**One call per run at a time.** Two suites in one tree disturb each other, so while a call works on a run, a second `start`, `resume`, `decide`, `submit`, `restart` or `abandon` of it is refused at once ([ADR-0201](adr/ADR-0201-one-engine-call-works-on-a-run-at-a-time.md)). The message names the call, its process and since when, and nothing changes. The results of agents that finish meanwhile are still captured. To end a call that hangs, `kill` the process the message names: it ends the check it runs too, records nothing of it, and gives the run back once the check is gone.

A call that has ended holds nothing: the next one takes over. There are two exceptions:

- A check of that call still runs, or may still run: the call was killed outright (`kill -9`, a crash), or it could not confirm that the check had ended. The next call is refused, and the message names the check's process group and the command that ends it.
- The engine cannot tell that the call has ended, or cannot read its record. The next call is refused, and the message names the file to remove once you know that no call works on the run.

Two different runs in one tree, such as a remediation beside a Wave Gate, are not kept apart: do not run them at the same time.

### An isolated check for a timing-bound acceptance test

An acceptance test that asserts on elapsed time ("answers within 50 ms") can fail because the rest of the suite loads the machine. The gate then rejects the Wave, and the next gate runs the suite again. Give such a test a check of its own:

1. Put the timing assertions in an acceptance file that holds nothing else.
2. Add a check that runs only that file, with its own report path.
3. Exclude the file from the main check. Otherwise the test still runs under load there, and its failure rejects the Wave whatever the isolated check says.
4. Declare `unaffectedBy` on both checks. Without it no pass is recorded, and the next gate runs both.

When only the timing-bound test fails, the main check keeps its pass. The next gate on the same files (abandon the rejected run, then start a new one) runs only the isolated check and the checks that declare no `unaffectedBy`. A failure that cannot be traced to one report, such as a due test no report holds, still makes every check with a report run again ([ADR-0194](adr/ADR-0194-a-completion-check-is-not-repeated-for-paths-that-cannot-affect-it.md)).

**Vitest:**

<!-- wire-example: verification-manifest -->
```json
{
  "schemaVersion": 2,
  "kind": "loom-verification-manifest",
  "checks": [
    {
      "id": "project:tests",
      "scope": "wave",
      "executable": "vitest",
      "args": ["run", "--exclude", "tests/deadline.acceptance.test.ts", "--reporter=junit", "--outputFile=.loom/completion-reports/tests.junit.xml"],
      "cwd": ".",
      "timeoutMs": 900000,
      "report": { "kind": "required-file", "path": ".loom/completion-reports/tests.junit.xml" },
      "unaffectedBy": ["docs"]
    },
    {
      "id": "project:timing",
      "scope": "wave",
      "executable": "vitest",
      "args": ["run", "tests/deadline.acceptance.test.ts", "--reporter=junit", "--outputFile=.loom/completion-reports/timing.junit.xml"],
      "cwd": ".",
      "timeoutMs": 60000,
      "report": { "kind": "required-file", "path": ".loom/completion-reports/timing.junit.xml" },
      "unaffectedBy": ["docs"]
    }
  ]
}
```

**Bun:** the same two checks with `"executable": "bun"` and these arguments. Bun does not create the report's directory, but Loom does ([When a report is missing](#when-a-report-is-missing)).

<!-- wire-example: none — two argument lists of a check, not a whole manifest -->
```json
["test", "--path-ignore-patterns", "tests/deadline.acceptance.test.ts", "--reporter=junit", "--reporter-outfile=.loom/completion-reports/tests.junit.xml"]
["test", "./tests/deadline.acceptance.test.ts", "--reporter=junit", "--reporter-outfile=.loom/completion-reports/timing.junit.xml"]
```

**Maven:** tag the class with JUnit's `@Tag("timing")`. Surefire has no command-line property for its report directory, so let the `pom.xml` take it from one of your own (here `loom.reports`, with a default under `<properties>`). The second setting writes a test's `@DisplayName` to the report, which is where the requirement id stands:

```xml
<configuration>
  <reportsDirectory>${project.basedir}/.loom/completion-reports/${loom.reports}</reportsDirectory>
  <statelessTestsetReporter implementation="org.apache.maven.plugin.surefire.extensions.junit5.JUnit5Xml30StatelessReporter">
    <usePhrasedTestCaseMethodName>true</usePhrasedTestCaseMethodName>
  </statelessTestsetReporter>
</configuration>
```

Add `-DexcludedGroups=timing` to the arguments of the main check. Surefire writes one report per class, so a main check that merges them into one file keeps doing that. The isolated check has one class, whose own report will do:

<!-- wire-example: none — one check of a manifest, not a whole one -->
```json
{
  "id": "project:timing",
  "scope": "wave",
  "executable": "mvn",
  "args": ["-B", "test", "-Dgroups=timing", "-Dloom.reports=timing"],
  "cwd": ".",
  "timeoutMs": 300000,
  "report": { "kind": "required-file", "path": ".loom/completion-reports/timing/TEST-com.acme.DeadlineAcceptanceTest.xml" },
  "unaffectedBy": ["docs"]
}
```

What this solves: the test no longer competes with the other tests of its own suite, because checks run one after another, and its failure no longer costs the whole suite again. What it does not solve:

- **Other work on the machine.** Another session or build still slows the test down.
- **The checks before it.** Checks run in the order of their ids, so the isolated check often starts on a machine that was busy a moment ago, and a process an earlier check left behind still runs.
- **A defect that shows only in company.** A test that is too slow only while others run beside it now passes. If the limit must hold under load, write a test that makes that load itself.
- **The stop checks.** They can still run the file together with other tests.
- **A limit that is too tight.** A test that also fails alone needs a wider limit or a faster implementation, not another gate.

The manifest is frozen at population, so the split takes effect with the next TaskGraph.

### Memory

A mutant, or a mistake in a test, can turn a loop into one that allocates for ever. When memory runs out the kernel ends whatever it picks, often another program of yours. So while a command of the manifest runs, the engine looks four times a second:

- When less than a tenth of the machine's memory is left and the command's process group holds more than a quarter of all of it, the group is killed at once, without the grace a timeout gives. macOS does not say how much is left, so there the command is killed once it holds more than three quarters; swapped or compressed memory is not counted there. Once the command itself has exited, what it left running is no longer Loom's to signal: the run fails, and names the memory they held.
- A mutant killed for this counts as killed. Everywhere else the run proves nothing: a stop check notes it and lets the stop proceed, `helper run-tests` prints no receipt, and a Wave check does not pass. The message is `the command held 23.0 GB while the machine was running out of memory, so it was stopped`; a mutation or baseline run says that it `was stopped, holding 23.0 GB while the machine ran out of memory`.
- When the memory cannot be read, the command keeps running under its time limit, and stderr says so once.
- On Linux the command, and all it starts, also gets the highest `oom_score_adj`: should memory run out between two looks, the kernel ends the command first.

There is no setting. A command that needs more than a quarter of the machine's memory still runs while enough is left for the rest.

### Command policy

Commands always execute with `shell: false` under an explicit executable/subcommand policy:

- allowed basenames are the bounded build/test/runtime set `biome`, `bun`, `cargo`, `cmake`, `deno`, `dotnet`, `eslint`, `gcc`, `g++`, `go`, `gradle`, `gradlew`, `java`, `javac`, `jest`, `make`, `mvn`, `mvnw`, `ninja`, `node`, `npm`, `perl`, `pnpm`, `pytest`, `python`, `python3`, `python3.10`, `python3.11`, `python3.12`, `python3.13`, `python3.14`, `pypy3`, `ruby`, `rustc`, `tsc`, `vitest`, `yarn`;
- a project-local executable path is accepted only when its basename is in that same set (for example `node_modules/.bin/vitest` or `tools/gradlew`);
- `npm`, `pnpm`, and `yarn` accept only explicit `run`, `run-script`, `test`, `check`, or `build` script forms; `exec`, `dlx`, `x`, implicit binary dispatch, `npx`, and `bunx` are rejected;
- runtimes accept bounded file/test/check/build modes. Inline modes are rejected, including Node `-e`/`-p`/`--eval`/`--print`, Bun `eval`/`-e`/`x`, Deno `eval`, Python `-c`, and Perl/Ruby `-e`/`-E`.

Every project command (Wave checks, stop-check runners, remediation checks) runs under the caller's environment minus the hook-invocation variables `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA` and `CLAUDE_ENV_FILE`. A stop check launches from inside a hook, where the harness sets them; the Wave Gate launches from the operator's shell, where none is set. Dropping them gives a command the same environment from both, so a project test that reads `CLAUDE_PROJECT_DIR` cannot fail at a stop and pass at the gate.

Shells and generic dispatchers are not allowlisted. Traversal, duplicate/reserved ids, and surplus fields are also rejected. Required reports must live beneath `.loom/completion-reports/`; those report bytes are excluded from workspace authority, while tracked and non-ignored untracked implementation bytes remain bound by the Wave workspace digest. Each report path must also be untracked and Git-ignored. `write-verification-manifest` refuses a manifest that names one that is not, or when Git cannot tell. In a repository so do the decompose capture, `validate-task-graph --decompose-payload` and population, because a manifest written by hand never meets the installer. The refusal names the rule to add to `.gitignore`. Once the TaskGraph is populated, changing the source file does not change the frozen command authority.

### Installing the manifest

While a TaskGraph exists, direct writes to `.loom/verification-manifest.json` are blocked. Write the JSON to an unguarded temporary file and pass it through the helper, before Task population:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper write-verification-manifest < /tmp/loom-verification-manifest.json
# replace an installed manifest, still before population:
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper write-verification-manifest --replace < /tmp/loom-verification-manifest.json
```

`helper write-verification-manifest` writes to the project of the governing TaskGraph, whose Task roster must be empty. Where no TaskGraph exists, it writes to the root of the Git repository the command runs in ([ADR-0224](adr/ADR-0224-a-manifest-can-be-installed-where-no-taskgraph-is.md)); a TaskGraph it cannot read is an error, not an absence. It compares authority, not bytes: a manifest that parses to the installed authority is an unchanged replay, however it is formatted. It refuses a different (or invalid) existing manifest unless called with `--replace`, which stages and atomically renames the new manifest into place, and it refuses every change after Task population, with or without the flag ([ADR-0065](adr/ADR-0065-manifest-helper-compares-authority-and-replaces-before-population.md)). It also warns, without refusing, about any check or runner whose executable does not resolve here (a path from its cwd that does not exist, or a bare name not on `PATH`), so a missing dependency or a typo surfaces at install and not when the first Task runs it.

**A project's first manifest.** `helper suggest-verification-manifest [--preset <id>]` prints a whole manifest made from the project's own test runner, found as for [the affected runner](#declaring-the-affected-runner): the whole suite as the check `project:tests`, with a report a critical repair can select, and the `affectedRunner`. Its stdout is the manifest alone, ready for the helper:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper suggest-verification-manifest > /tmp/loom-verification-manifest.json
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper write-verification-manifest < /tmp/loom-verification-manifest.json
```

An undetected runner is an error, never a guess. [`/review-and-fix`](../skills/review-and-fix/SKILL.md) does this when it repairs a critical in a project without a manifest.

### Declaring the affected runner

A runner is data, never Loom code: any runner works that writes a JUnit XML or Vitest/Jest JSON report with per-file results to the declared `report.path`, with `{files}` standing for the test files it is handed. Population refuses a roster in which some Task owes red-then-green under a manifest with no `affectedRunner`, because no engine run could prove it (loom#198, Cause 3). The refusal prints the runner to declare.

`helper suggest-affected-runner` prints the same suggestion on its own. It reads the repository's `package.json` (the `test` script first, then the installed runner packages) and checks for a Bun lockfile, then prints a ready-to-paste `affectedRunner` for the detected preset, or the generic shape when none is detected. `--preset <id>` prints one preset as is. The presets (`core/runner-presets.ts`) are `vitest`, `jest`, `mocha`, `mocha-ts-node`, `bun` and `node-test`; each passes the command policy above. A runner missing from the list is one row there, or the generic shape written by hand.

### Population refuses an unprovable roster

`populate-task-graph` refuses, before any attempt is spent (loom#198, Cause 3):

- a Task that owes red-then-green whose `file_list` holds no file the frozen classification calls a test file, which settlement could only fail with `no-test-files`;
- Tasks that owe red-then-green under a manifest with no `affectedRunner` ([Declaring the affected runner](#declaring-the-affected-runner)). A Test-File Task owes no red-then-green, so it never counts here;
- a completable Requirement (FR or AS) that no Task names in `spec_anchors`, which every Wave Gate's spec-check would report as having no planned completion owner. A contribution does not own a Requirement.

These run inside the Decompose Admission ([ADR-0129](adr/ADR-0129-a-decomposition-is-admitted-only-when-every-obligation-is-answered.md)), which first judges the reply at the decompose agent's stop and judges it again here. It also refuses a declared file whose pinning tests (the test files that reference it) are all out of scope, unless the Task waives the exact pair with a reason (loom#300): the implementer could not change that file without breaking a test it may not touch. A pinning test the scan cannot read, a symlink outside the repository or to nothing, or a test that is not a regular file makes admission unavailable; it is never taken to pin nothing. An `Imports not resolved:` line is a notice, and the decomposition is admitted: the `tsconfig.json` or `jsconfig.json` that governs those files could not be read (often because it extends a package), so an aliased import among them was not counted as a reference. The line names the likeliest aliases first, up to twenty imports, and never a module of the runtime (`fs`, `node:fs`) ([ADR-0143](adr/ADR-0143-a-removal-travels-with-the-files-that-reference-it.md)).

`helper run-tests` likewise refuses a named file the frozen classification does not call a test file.

A pending Task whose list turns out wrong after population is repaired in place with `helper orchestration rescope-task`, which applies the same file-list rules and audits the edit in `wave_plan_edits` ([Re-scoping a pending Task](reference/recovery.md#re-scoping-a-pending-task)). A package manifest and the lockfiles beside it are one coupled file set (ADR-0082): population refuses a payload in which one Task lists part of a set another Task lists, and every plan edit refuses to leave a Task holding part of one. The set owes one change, not one per member: the Task's Proof satisfies an unchanged member when another member of the same set that the Task declares changed, so a Task that only edits `package.json` scripts does not fail on a byte-identical lockfile ([ADR-0137](adr/ADR-0137-a-coupled-file-set-owes-one-change-not-one-per-member.md)).

## Enrolling a critical-repair check

When `.loom/verification-manifest.json` already declares `affectedRunner` (and optionally `acceptanceRunner`), critical remediation does **not** need a new entry in `checks`: pass `{"files": ["tests/repair-regression.test.ts"], "historicalRed": ...}` in the repair group's `checks` array and the engine executes the operator-frozen runner (`acceptanceRunner` when it shares `affectedRunner.cwd`, otherwise `affectedRunner`, or a secondary toolchain's runner under ADR-0207) over those exact test files without adding permanent `scope: "wave"` entries to the manifest.

Only enroll a standalone check in `checks` when the repository has no `affectedRunner` or the check is not a test-file run. Enrolled critical-remediation checks must use `required-file`. For other projects, here is a complete Vitest alternative whose fixed argv names the exact output file:

<!-- wire-example: verification-manifest -->
```json
{
  "schemaVersion": 1,
  "kind": "loom-verification-manifest",
  "checks": [
    {
      "id": "project:repair-regression",
      "scope": "wave",
      "executable": "node_modules/.bin/vitest",
      "args": ["run", "tests/repair-regression.test.ts", "--reporter=json", "--outputFile=.loom/completion-reports/repair-regression.json"],
      "cwd": ".",
      "timeoutMs": 120000,
      "report": { "kind": "required-file", "path": ".loom/completion-reports/repair-regression.json" }
    }
  ]
}
```

A Node JUnit alternative is also parser-valid:

<!-- wire-example: verification-manifest -->
```json
{
  "schemaVersion": 1,
  "kind": "loom-verification-manifest",
  "checks": [
    {
      "id": "project:repair-regression",
      "scope": "wave",
      "executable": "node",
      "args": ["--test", "--test-reporter=junit", "--test-reporter-destination=.loom/completion-reports/repair-regression.xml", "tests/repair-regression.test.mjs"],
      "cwd": ".",
      "timeoutMs": 120000,
      "report": { "kind": "required-file", "path": ".loom/completion-reports/repair-regression.xml" }
    }
  ]
}
```

These are alternatives, not commands Loom adds automatically. The operator must choose a real repository test and ensure the selected fixed command produces the exact configured path. That path must be below `.loom/completion-reports/`, untracked, and Git-ignored; Loom creates its directory ([When a report is missing](#when-a-report-is-missing)), but neither the report nor the ignore rule. `helper write-verification-manifest` refuses a manifest whose report paths are not Git-ignored and names the rule to add, because a report a stop check writes during an attempt would otherwise be judged as that Task's out-of-scope write. Do not add a generic root task runner solely for enrollment.

Critical remediation authorizes checks from the operator-owned `.loom/verification-manifest.json` — either fixed manifest `checkId` entries or explicit test `files` executed through the manifest's frozen `acceptanceRunner`/`affectedRunner` (or secondary toolchain runner). In both cases, the authorized command must itself create a **new** report at the **exact** configured path on every run. The file must be a fresh parseable JUnit XML or Vitest/Jest JSON report beneath `.loom/completion-reports/`, remain untracked, and be Git-ignored. A normal process exit is insufficient: the parsed report must show more than zero executed tests, zero failures, and not an all-skipped run.

Before each selected critical check launches, the engine proves that exact literal report path is Git-ignored and untracked, then removes any old regular file through the anchored parent capability using no-follow: Linux unlinks through the retained parent descriptor; macOS re-proves the parent's whole path (`O_NOFOLLOW_ANY` plus identity) immediately before the unlink and refuses a planted-symlink parent with ELOOP (both reports survive a redirect attempt). Darwin retains the documented proof-to-use gap shared by every anchored leaf mutation. Only ENOENT counts as absence; directories, symlinks, and permission failures fail before launch with `required report reset failed before launch`. Merely touching seeded green bytes cannot pass. A newly written report may have identical bytes to the previous report. Zero-critical remediation launches no check, and Wave report freshness behavior is unchanged.

A report a remediation event stores is capped at **8 MiB (8,388,608 bytes)**. A report that is read once and dropped (an affected or acceptance run, a mutation run, `helper run-tests`, captured test evidence) is read up to **32 MiB (33,554,432 bytes)**, so a wide run is not refused for its size alone. Both are held to an actual XML element depth of **128** (root depth 1, including diagnostic elements). Structural XML parsing rejects malformed documents and DTDs; comments/CDATA do not create tests. Remediation's capture, persistence, and base64 replay enforce the 8 MiB bound before oversized allocation/decoding. V2 remediation additionally caps each encoded event file at **12 MiB**, the aggregate encoded journal at **64 MiB**, and the journal at **1024 records**. These limits apply to retained-event reads, append reconciliation/new appends, and CLI inspection's event-tail read, before oversized file decoding/JSON parsing; enumeration is bounded too. They are not blanket limits on every Run artifact/checkpoint, or a claim that decoded heap usage equals encoded bytes. Legacy/default journal consumers retain their existing policy.

These are fresh structured engine observations, **not semantic proof**: an operator-owned fixed command can still fabricate a syntactically valid new report. Neither process success nor a report digest proves that tests exercised the declared invariant, root cause, sibling completeness, or Historical RED.

Enrolling a check makes it selectable for critical remediation. It does not establish a passing check.

## The Change Gate

The stop checks below belong to a Task. The Change Gate runs the same kind of checks over any diff, with no TaskGraph ([ADR-0162](adr/ADR-0162-the-change-gate-checks-any-diff-without-a-taskgraph.md)):

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper change-check --fix
```

Run it from the repository. A change to a module that most of the project imports affects most of its tests, so run it in the background when it may outlast one Bash call. It judges everything that differs from the base, committed or not. The base is the merge base of HEAD and `--base <ref>`; without the flag, of HEAD and the main branch (main or master, the copy on origin first).

| Step | Passes when | Not owed when |
|---|---|---|
| `lint` | every changed file is clean at the full tier | no changed path is still a regular file |
| `typecheck` | every TypeScript project that compiles a changed file compiles whole, unchanged callers included | no `tsconfig.json` governs a changed file |
| `affected-tests` | the manifest's `affectedRunner` passes over the changed source, tests and test support | no runner is declared, the change leaves nothing to run beneath its `cwd`, or it exits 0 having found no affected test |
| `mutation` | no selected mutant of a changed implementation line survives, under the [Task mutation check](#task-mutation-check)'s rules, with at most 16 mutants for the change | no runner is declared, no implementation source changed beneath its `cwd`, no changed line holds a mutation site, or `taskMutationCheck` is `off` |
| `fix-proof` | a changed test fails once the changed implementation source is taken back to the base | `--fix` is absent, no implementation source changed, or no runner is declared |

- **Exit code.** 0 when every owed step passed or is excepted, 2 when one failed and no exception covers it, 1 when one could not decide or the gate could not run. An undecided step is never a pass. When the mutation step stops, it names what it judged and, first, each unjudged mutant the changed tests asked first let live. A file's affected tests are not run at all once changed tests that pass alone, and quickly, settle every mutant of it.
- **Deleted source.** No runner can say which tests a missing file affected, so when source or test support beneath the runner's `cwd` is deleted, moved or replaced by a symlink, the affected tests are every test file there.
- **Which project compiles a file.** `tsc` is asked, because the nearest `tsconfig.json` may only reference other projects or leave the file out. The gate takes the first project that holds the file: the nearest config, the ones it references, then the same further up the tree, and last the config at the runner's `cwd`. A changed `tsconfig` or a deleted TypeScript file is checked by every project the nearest config leads to.
- **Undecided.** A test run that is still going after 45 minutes, leaves no report, or exits as failed though no reported test failed; mutant runs that together outlast 30 minutes, not counting those of the tests that import a mutated file, or one mutant run that outlasts 5 minutes; a changed file that a `tsconfig.json` sits above and none compiles, a project whose references are not built (TS6305), a compiler that crashes or is still running after 5 minutes, mutants that were all [no evidence either way](#task-mutation-check), or a fix proof whose tests only failed to load, or ran no test, or whose runner exited as failed with no test failing. When the affected tests did not pass, no mutant is judged.
- **Another toolchain's files.** The gate runs only the `affectedRunner`. For files another [toolchain](#a-repository-of-several-toolchains) owns, a step that did not fail is left undecided, naming them after what it did answer. `affected-tests` is, when the change holds that toolchain's source, tests or test support, a deleted file too. `mutation` is only when it holds implementation source of that toolchain that still exists, and never while `taskMutationCheck` is `off`; none of those files is mutated, and none of their tests is asked about a mutant. `fix-proof` still passes on a test the `affectedRunner` runs. Otherwise it is undecided while a changed test is another toolchain's, even when it failed, and then says why the `affectedRunner`'s own tests prove nothing.
- **Isolation.** Tests run in a detached worktree holding the working tree's bytes, so the gate changes nothing in the repository and needs no runner lock.
- **The receipt.** One JSON file per run, in `LOOM_CHANGE_GATE_DIR`: the base, a digest over the base and every changed file's bytes, and each step's verdict and duration. A change edited while the gate ran gets none. Nothing removes them.
- **Mutants meet the quick changed tests first.** The gate tries the changed test files alone, the one with the most changed lines first, and spends at most a sixth of the step's time on these trials together. It runs them with the manifest's `acceptanceRunner`, which runs exactly the file it is given, when one is declared with the same `cwd` as the `affectedRunner`; otherwise with the `affectedRunner`, which may need longer to work out what a file affects than the file takes to run. The two runners must load a test file the same way, with the same configuration and setup, because a mutant that keeps a test from loading under one is taken to do so under the other. A test the `acceptanceRunner` does not collect is left to the full run. During the first half of that time each test gets ten seconds. In the rest, the tests not yet tried get a minute each, and then those that were still running do. It asks those that pass within a minute, as many as fit in the 5 minutes one full run may take, those named after the mutated file first; only a mutant they let live is run against every affected test. One that keeps a quick test from loading, and that none kills, counts as invalid without that run: the same test would fail to load there, so the mutant cannot survive it. Another test might have killed it there, so when every mutant ends as invalid that run is asked about them all. When the step stops before the last mutant, for want of time or an answer, it says how many it judged, names each one, killed or not, and names the changed tests it did not ask first.
- **Then the tests that import the file.** What the changed tests let live meets the unchanged tests that import the mutated file, straight or through re-exports, before the full run ([ADR-0208](adr/ADR-0208-a-mutant-meets-the-tests-that-import-its-file-before-the-whole-affected-run.md)). The gate takes them from the affected-tests step's own report, and adds the changed tests it had no time to ask first. It runs them one at a time with the same runner as the changed tests. It counts on the affected runner to find a test from the mutated file alone by at least its imports and re-exports, as `vitest related` does. A test must first pass alone within a minute. Those named after the file go first, then the fastest in that report. Only a failing test counts: every other mutant, one whose run was stopped at its limit too, still goes to the full run. A file gets at most 24 such tests, and the change 10 minutes for all of them, on top of the 30 the other mutant runs have. The files take turns, and none is refused for the size of its share. When the full run of one file gives no answer, the step is undecided and makes no other full run, but still asks the changed and importing tests of the files after it. When the step passes or cannot decide, the receipt names the test file behind each mutant that one file killed alone, a changed one too, and every reason an importing test was not asked or did not count; when it fails, it lists the survivors only. A kill by the full run is counted and not named. Only TypeScript and JavaScript tests are found, by a report that names a test file from the runner's `cwd` or by its absolute path. A runner that runs exactly the files it is given finds none.
- **Exceptions.** A trailer of the newest commit, `Change-Gate-Exception: <step>: <reason>`, lets an undecided step stand, or a failed `mutation` or `fix-proof`. It covers only the bytes it was committed with: a later commit ends it, and so do uncommitted edits, a commit merged in beside it and a merge that holds edits of its own, such as a resolved conflict. A merge Git makes alone does not. The gate says why an exception does not count. The receipt still records what the step answered.
- **Pull requests.** The CI job `change gate` runs it against the pull request's base branch, and asks for a fix proof when the title's first word is `fix`, `fixes` or `fixed` ([ADR-0165](adr/ADR-0165-every-pull-request-passes-the-change-gate.md)). The receipt is kept as the artifact `change-gate-receipt`.
- **A remediation requires it.** `start remediation` refuses unless a receipt covers exactly what differs from HEAD ([Remediation and Git safety](standalone-review.md#remediation-and-git-safety), [ADR-0163](adr/ADR-0163-a-remediation-installs-only-what-the-change-gate-judged.md)).

## Stop checks

When an implementation agent stops, the engine runs up to five checks before it settles the Task, in this order: the Acceptance Stop Check, the Affected-Test Stop Check, the Task mutation check, the Task owner check and the lint of the changed files. Each can keep the same agent working — on Claude Code through the SubagentStop hook, and on Pi (from Pi 0.87.0) inside the child's own process ([below](#stop-checks-of-a-pi-child)); the parent's re-check on Pi, and runs on older Pi or `claude`/`agy` children, report only. None is completion evidence. The lint is also judged again at settlement, on both harnesses. To see what the first two would run for a Task, print its [Stop-Check Plan](reference/helpers.md#what-will-the-stop-checks-run-at-a-tasks-stop).

### Acceptance Stop Check (claimants)

When an implementation agent that claims a frozen Acceptance Contract's Requirement tries to stop, the engine runs that contract's acceptance files before settling the Task. If a testcase the agent owes is still not passing, the stop is blocked and the same agent keeps working with the failures in front of it. A testcase is owed when it decides one of the agent's claims and all its anchors are due by the Task's Wave.

- **Opt in** by declaring an `acceptanceRunner` in the [verification manifest](#the-verification-manifest). The runner is frozen at population, like the project checks.
- **The command.** The engine replaces `{files}` with the acceptance file paths ([runner form](#runner-form)). An owed file outside the runner's `cwd` cannot be named, so the check notes it and does not decide.
- **Silent when off.** With no runner, or no owed testcase, the check does nothing and says nothing.
- **Fails open.** In each of these cases the stop proceeds, the operator gets a `systemMessage` saying why the check did not decide, and the orchestrating session gets the same note (see [Stop-check notes reach the orchestrator](#stop-check-notes-reach-the-orchestrator)):
  - another claimant's check holds the runner;
  - the runner cannot start or finish, times out, or is killed by a signal (a killed runner's report is partial, so it is not judged);
  - the report is missing or changed;
  - the report has no testcase of the acceptance files;
  - the block counter cannot be read;
  - the agent has reached its 3-block cap;
  - the check itself fails.

  A runner lock that will not release is appended to the note, or turns a pass into a note.
- **One run per working tree at a time.** Every claimant in a tree shares the runner's one report path, and the runner resets that file before each launch. Checks are therefore serialized by a lock per tree, under the subagent directory. Attempts with a worktree of their own do not share a lock, but only two of them run a suite at a time on one machine (see [below](#affected-test-stop-check)). If a claimant stops while a sibling's check is running, its own check does not run, and the Wave Gate judges that claimant. A lock whose holder process has exited, or that is older than the longest permitted run plus 60 s, is reclaimed. Reclaiming renames the lock aside and deletes it only if it still holds the stale bytes. If another stop reclaimed it first and took a fresh lock, the renamed lock is linked back and this stop does not run.
- **Cap.** An agent is blocked at most 3 times; its next stop proceeds with a `systemMessage` naming the cap. The count is kept per spawned agent under the subagent directory, never in the TaskGraph, and is cleared once that agent's stop proceeds.
- **Not completion evidence.** Nothing is recorded as a test result or proof; the Wave Gate's completion suite stays the only authority.
- **On Pi the child is held too**, by its own process ([below](#stop-checks-of-a-pi-child)). The parent runs the check once more after the child has ended. That run is report-only: an operator note, and part of the subagent result the parent model reads.

### Affected-Test Stop Check

Whenever any implementation agent stops, claimant or not, the engine runs the tests affected by the files that agent changed, and the test files its Task declares (I7). It runs them through the operator-declared `affectedRunner`, after the Acceptance Stop Check. If one of them fails, the stop is blocked and the same agent keeps working, with each failing test, its file and the first line of its error in front of it. The [Change Gate](#the-change-gate) and the Task mutation check name a failing test the same way.

- **Opt in** by declaring an `affectedRunner` in the [verification manifest](#the-verification-manifest), and `testFileSuffixes` when the default suffixes do not fit. Both are frozen at population and covered by the manifest digest.
- **Changed files.** The changed files are the attempt epoch's ledger `FileWrite` paths, deduplicated in first-write order. Paths outside the repository are dropped, and so are paths absent at stop time, such as a deleted file. A renamed file appears under its new path, because a literal `mv`, `git mv` or `cp` mints a write for its destination. An attempt renames with plain `mv`: its `git mv` is refused ([ADR-0221](adr/ADR-0221-an-implementation-attempt-writes-no-git-state.md)). Only files beneath the runner's `cwd` are passed. Each is one argument, written relative to the `cwd`. A changed Test Support File (a Java file under src/test/java that the frozen `testFileSuffixes` do not call a test file, such as a fixture or a harness) is never passed: the test files that reach it are, by Java's reach rule (an import, a static import, a same-package or wildcard use, a qualified name), followed through other support files. Only the reaching tests beneath the `cwd` are passed. One no test reaches is not run, and when no other file remains the check is off and the note says so: either no changed support file is reached at all, or those reached are reached only by tests outside the `cwd`, and the note names each file. One whose test source root cannot be read (more than 5000 Java files, a file over 1 MiB, or a file that vanished during the read) is passed as itself. Only a `testFileSuffixes` list with a `.java` suffix names Test Support Files ([ADR-0111](adr/ADR-0111-junit-file-level-entries-and-test-support-files.md)). The [Stop-Check Plan](reference/helpers.md#what-will-the-stop-checks-run-at-a-tasks-stop) lists each one under `test support files:` with what runs for it. A file written with no ledger event, for example by an interpreter or a generator, is not a changed file.
- **Declared tests.** The test files the Task's `file_list` declares, by the frozen `testFileSuffixes`, are passed after the changed files when they exist beneath the `cwd`. A runner that selects by test file and not by import graph (`bun test`, `node --test`, mocha) runs nothing for a changed source file, and the write to a test may have had no ledger event. They run only beside changed files that already give the runner something, so they never turn the check on: an attempt with no changed file beneath the `cwd` is still skipped. The Stop-Check Plan lists those that are not changed files under `declared tests:`.
- **Silent when off.** With no `affectedRunner` frozen, the check does nothing and says nothing.
- **Fails open.** In each of these cases the stop proceeds, and a note names the cause to the operator (`systemMessage`) and to the orchestrating session:
  - no changed files, or none beneath the runner `cwd` (the note lists the files outside it);
  - the `affectedRunner` has nothing to run, and another [toolchain](#a-repository-of-several-toolchains) owns changed files, or tests that reach a changed Test Support File (the note names each);
  - the command cannot be formed for the changed files;
  - the runner cannot start or does not complete;
  - the runner times out or is killed;
  - the runner leaves no readable report;
  - the runner exits as failed though its report names no failing test (it crashed, lost a test before reporting it, or failed a check of its own, such as a coverage threshold); the note gives the exit code and the last 400 characters of its stdout and of its stderr, leaving out a blank one;
  - another stop holds the runner lock;
  - the repository root is unavailable;
  - the block counter is unreadable;
  - the agent has reached its 3-block cap;
  - the check crashes.

  A report with zero testcases passes when the runner exits 0, and the stop notes it. A Zero-Test Entry (a JUnit testcase named after its own class with no failure: Surefire's record of a class with no test) is not a testcase, so a report of only those passes the same way.
- **Partly answered beside another toolchain.** When another toolchain owns only some of the changed files, or of the tests that reach a changed Test Support File, the check runs over the `affectedRunner`'s own. A failure blocks as usual. A pass is recorded as an [Open Stop Check](#open-stop-checks) that names the other files.
- **Expected-RED acceptance failures do not block.** A contract Wave writes acceptance tests that must fail until later Waves implement them, and an affected run can select them. The check excuses the failures the Wave Gate excuses, by the same rule, except those the third rule below blocks: a collected failure in an owed contract's acceptance file during the contract's Wave, or after it while every anchor the testcase names is still pending. When those are the only failures and no acceptance testcase is refused by one of the three rules below, the stop proceeds with a note naming them (`its only failing tests are acceptance tests this Wave expects to fail`), and no block is counted. When other tests also fail, the stop blocks for those alone, and the block message lists the excused acceptance failures under `Not blocking — acceptance tests this Wave expects to fail (the Wave Gate's rule):`. An acceptance file that fails to collect, a due or unanchored acceptance testcase, and a contract whose RED was never observed still block.
- **Unanchored acceptance testcases block at the contract Task's stop** (loom#320). While the Task's Wave Gate records a contract's roster (the contract Wave, or the first gate after a Contract Revision), the affected check classifies every testcase of the same report with the gate's own per-testcase classifier (`classifyReportTestcase`), where an unanchored testcase outranks an expected-RED one and a collection error is never unanchored. A collected testcase of that contract's acceptance file that names none of the file's declared anchors in the [required form](#the-anchor-rule) blocks, whether it passed, failed or was skipped, because that gate would refuse it. It is listed once, never as an excused RED, as `- '<name>' (<file>) — names none of its file's declared anchors (<anchors>): the name must hold one of them immediately followed by a colon, '<ANCHOR>: …' (e.g. '<first anchor>: …')`, followed by one line telling the agent to rename it, or to leave it alone when its Task does not write that file. After the freeze the roster is the authority and the frozen files cannot change, so the stop no longer checks names.
- **Acceptance testcases that do not fail block in the contract Wave** (loom#250). The Wave Gate freezes an acceptance file only when every collected testcase in it fails (`acceptance-not-red`), so a positive control of a test helper kept in that file costs a gate run. The same classifier finds it at the stop: `- '<name>' (<file>) — passed, but must fail in this Wave` (or `was skipped, but …`), followed by one line telling the agent to move it to a test file that is no acceptance file, or to make it decide the missing behaviour. A sibling Task whose affected run selects the file is told to leave it alone. An unanchored testcase is listed as unanchored only. After the contract Wave a testcase may pass before it is due. In the Task mutation check a testcase refused by either rule counts by its outcome: one that passed makes no baseline red and kills no mutant.
- **A RED of the contract Wave says why it failed** (loom#250). A test that breaks before it reaches the missing behaviour (a null helper, a generator that can produce no value, a time limit) is as red as an honest one, and freezing it leaves a test no implementation turns green. Where every file the contract binds is a stub the engine wrote, none of them found modified at a Contract Revision, missing behaviour shows as an assertion or as a stub's `unimplemented: <name>` marker, so a RED that shows neither blocks: `- '<name>' (<file>) — failed, but not by an assertion or a stub's marker: <error>`, followed by one paragraph telling the agent to put the test right, or to say so when missing behaviour does fail that way. The report's whole failure text is read, since a property's cause is only there (`failure-sign.ts`). A failure whose report does not say why it failed does not block, and the stop's note says it was not checked: Bun leaves out a failed property's cause. The Wave Gate never asks, so it can still freeze such a test. The Task mutation check does not ask either.
- **A failing test the Task may not change is marked** ([ADR-0178](adr/ADR-0178-an-agents-problem-report-is-typed-and-answered.md), loom#530). It still blocks. Its line ends with `[outside your file list]`, and one paragraph tells the agent to fix its change when that is wrong, or to send a `scope-need` [Problem Report](#problem-reports) when the test must admit the change. When an unfinished Task of the Wave lists the file, the mark names that Task. The line shows the file's repository path, whatever directory the runner named it from. A name that fits no present file, or several, is shown as reported and marked `could not be placed in the repository`; one that could be a file the Task lists is not marked. The acceptance refusals of the three rules above carry no mark, even beside a failing test of the same file: each has its own guidance. Nothing is marked for a Task without a `file_list` or for a Distill Task.
- **Budget.** Both checks run inside the SubagentStop hook's 300 s timeout, minus a 30 s reserve for settlement. The affected runner launches only if the remaining time holds its whole `timeoutMs`. Otherwise the stop notes that the budget was exhausted. The timeout is never clipped.
- **One lock, one message.** The acceptance check and the affected check run in sequence under one acquisition of the per-tree runner lock described above. An attempt's own worktree also needs one of the two places the machine has for them, so isolated Tasks do not run every suite at once. Each report is read back digest-checked while the lock is held. When both checks fail, the agent gets one block message with an `## Acceptance stop check` section and an `## Affected-test stop check` section. Under the affected heading, each failure reads `- '<name>' (<file>) — failed: <error>`, `- '<name>' (<file>) — failed to collect: <error>`, for an unanchored acceptance testcase `- '<name>' (<file>) — names none of its file's declared anchors (…)` or, for one that is not RED in the contract Wave, `- '<name>' (<file>) — passed, but must fail in this Wave` (or `was skipped, but …`), and a Class-Level Error, which has no name, reads `- <class> failed outside any one test (a class-level error): <exception type>: <first message line>`.
- **Separate caps.** Each check has its own per-agent counter (`*.acceptance-stop-check.json` and `*.affected-stop-check.json`), each capped at 3 blocks. A check's counter increases only when that check contributes failures to a block. Both counters clear when the stop proceeds.
- **Not completion evidence.** No affected-run fact reaches settlement, proof, receipts or Wave Gate evidence. A test proves this by settling the same Task under every affected outcome and finding byte-identical proof and receipts.
- **On Pi the child is held too**, by its own process ([below](#stop-checks-of-a-pi-child)). The parent then runs both checks again over the child's epoch in the parent ledger, and only reports the outcome.
- **A handed-back agent is never blocked.** A Claude Code subagent that ends its turn with a delivered `SubagentHandback` has finished: the harness does not keep it working, so a block would only drop the stop's settlement and leave the Task stranded with live authority. When a check would block such a stop, the dispatcher reads the agent's transcript (`claudeFinalTurnHandedBack`), turns the block into a note (`… cannot be held open: it settles now, and the Wave Gate judges the Task.`) and settles. A handback is delivered once its tool result is in the transcript. Claude Code 2.1.353 and later run the stop before that, while the handback is pending and can still be blocked, so there the block stands. A failed handback, a legacy final text, or a transcript it cannot read keeps the block.

### Task mutation check

While an implementer still holds its context, it can ask the engine which of the lines it changed its tests do not answer ([ADR-0071](adr/ADR-0071-the-task-mutation-check-names-surviving-mutants-before-the-stop.md)). The implementation brief tells it to, with the exact command and the package path filled in:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper mutation-check --task T5
```

The brief asks for one Bash call with a 600000 ms timeout, after the Task's tests pass and before its final verification run.

- **What it does.** For each implementation file the Task declares whose language the engine reads — TypeScript, JavaScript, or Java under a main source root — (not a test file by the frozen `testFileSuffixes`, not a [Test Support File](#test-files-test-support-files-and-implementation-files), not a `.d.ts`, beneath the `cwd` of the runner that owns it: the `affectedRunner`, or its [toolchain](#a-repository-of-several-toolchains)'s, which then runs only the tests it owns), it diffs the file against the Task's `start_sha`, plans mutants on the changed lines, and keeps at most 8 by risk-weighted selection (guards, off-by-one boundaries, error paths, conditions and comparisons before nullish/await/logical/return/boolean logic before boilerplate statement removals, spaced evenly within the saturating tier and restored to file + position order). Per mutated file it opens one isolated worktree outside the repository, runs the frozen runner that owns the file unmutated, then once per mutant, each time over the mutated file followed by the Task's own declared test files which that runner owns and which lie beneath its `cwd`, as the affected stop check hands it a Task's changed files: a runner that resolves related tests (`vitest related`) resolves them from the mutated file, and one that runs exactly the files it is given (mocha) runs the Task's tests. The real workspace is only read.
- **Operators.** The Wave Gate's six, preceded by five Task/Change Gate operators: `guard-removal` (an `if` with no `else` whose body only exits becomes `;`, TypeScript/JavaScript and Java), `boundary-shift` (`<`↔`<=`, `>`↔`>=` in TypeScript/JavaScript and Java; plus TypeScript/JavaScript-only arithmetic `+ 1`↔`- 1` and `.slice(0, n)` → `.slice(0, n - 1)`), and TypeScript/JavaScript-only `nullish-fallback` (`a ?? b` → `a`), `error-path-suppression` (a non-empty `catch` block becomes `{}`), and `await-drop` (`await e` → `e`). The Wave Gate's Owner Verification keeps its six operators, uniform spacing, and mutant ids unchanged.
- **What it prints.** One line per survivor: `- <file>:<line>:<column> <operator>: \`<original>\` → \`<mutant>\``, then `killed by:` and the test that kills a mutant of that operator. A file for which no test ran has every mutant reported as a survivor, marked `(no test ran for this file)`. A mutant whose run only broke test collection, ran no test, or made the runner exit as failed with no test failing (a crash, say), is no evidence either way: it is counted on its own line, never as a kill or a survivor. For the mutants whose tests ran, none of them failing, and whose runner still exited as failed, that line gives each distinct exit and how many mutants had it. A run with no survivor prints `clean` only when the tests killed at least one mutant (`clean — your tests killed all <n> mutant(s) they could judge`), or `clean — no mutants` when no mutation site is on a changed line. The implementer adds the test and runs the check again, or names an equivalent mutant and says why in its final report. There is no waiver syntax.
- **`inconclusive` and `unavailable` never block.** A run whose every mutant was no evidence either way is `inconclusive`: the tests judged none of them, so it is never reported as clean. The report, the stop note and the Change Gate say what to do about each cause among them: check that the tests import the changed file and run (a mutated file that no longer imports is the usual cause), or, when the runner exited as failed with no test failing, find why, from the exits they give. An engine older than those exits cannot read a record that holds them, and its stop proceeds with a note. The run is `unavailable` when the unmutated tests fail (a sibling Task's half-written code is the usual cause), a run leaves no readable report, the runner cannot start, the worktree cannot be made, the Task records no `start_sha`, a file does not parse, the Task's files change while it runs, or its 480 s deadline cannot hold another run. It is also `unavailable` when the unmutated tests ran and none failed, but the runner exited as failed: it crashed, lost a test before reporting it, or failed a check of its own. A runner that always does so, for a coverage threshold say, gets no mutation check until the command of the runner that owns the file leaves that check out; the reason names the exit. A mutant whose run times out, or [takes the machine's memory](#memory), counts as killed.
- **The record.** The result is written to the runtime directory (beside the stop-check block counters) as `task-mutation.<repository hash>.<task id>.json`, the Task id encoded so that no two Tasks share a file (letters, digits and `-` kept; every other byte, `_` included, written as `_` and two hex digits, so `T1` stays `T1` and `T 1` is `T_201`), with a digest of the Task's `start_sha` and the bytes of every file it declares, tests included. Any later edit to one of those files makes the record stale. It is not in the TaskGraph, and nothing reads it but the stop. Like other unsessioned runtime files it is removed by the session-start sweep once it is an hour old, after which the check reads as not run.
- **At the stop.** The third stop check reads the record; it runs no runner. It blocks the stop, at most 2 times per agent, when the record is missing, stale, or names survivors. The block appears under `## Task mutation check`, joined with the other two checks' sections when they also fail, and repeats the command. After 2 blocks the stop proceeds with a note. An agent that ended with a delivered hand-back is never blocked. A `clean` or `no mutants` record passes; an `inconclusive` or `unavailable` record is a note, and so is every fault (unreadable record, unreadable file, unreadable counter, no repository root). On Pi it holds the child in the same way ([below](#stop-checks-of-a-pi-child)).
- **Not completion evidence.** Nothing the check observes reaches Proof, receipts or the Wave Gate. Its runner executions happen inside the helper, in a worktree, so the ledger records the one `helper mutation-check` call as an ordinary command: no test run, no file write. The implementer's own final verification run is still what its Proof reads.
- **Who owes it.** Every implementation Task of a TaskGraph that froze an `affectedRunner` and a test-file classification, except a Contract Task, an ADR Task and a Distill Task, and except a Task with no mutable file. `helper mutation-check` on a Task that owes nothing prints `not owed — <reason>` and exits 0.
- **Turn it off** for a project with `"taskMutationCheck": "off"` in the [verification manifest](#the-verification-manifest).
- **Limits.**
  - The record is a file an implementer's shell could write by hand. The check is advice to an agent that wants its tests to be good, not a control against one that does not.
  - Only TypeScript, JavaScript and Java are mutated; a Java test is never one of them, because a Java file counts only under a main source root. A Task whose implementation files are all in another language owes nothing.
  - "Changed lines" are every line that differs from `start_sha`, so they include lines an earlier attempt or another Task changed in the same file since.
  - Files the Task changed but did not declare are neither mutated nor digested.
  - The 8 mutants are a sample. A clean run does not show that every changed line is tested.
  - The unmutated run may take the `affectedRunner`'s whole `timeoutMs`, or what the deadline leaves. Each mutant may take three times what that run took, at least 30 s and at most `timeoutMs`, as at the Wave Gate ([ADR-0172](adr/ADR-0172-a-mutants-time-limit-is-measured-from-its-unmutated-tests.md)).

### Task owner check

The Wave Gate's [owner verification](#owner-verification-blocks-a-wave-gate) also runs at the stop of a Task that writes an owned family, so a matrix test that misses a sibling or lets a mutant of the owner survive is answered while the implementer still holds its context, not after the gate ([ADR-0092](adr/ADR-0092-owner-verification-runs-at-the-stop-of-a-task-that-writes-the-family.md)). The implementation brief of a Task that owes it carries the command, filled in:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper owner-check --task T5
```

The brief asks for one Bash call with a 600000 ms timeout, after the Task's tests pass and before its final verification run. It is a separate command from `helper mutation-check`, with its own 480 s deadline, because an owner's mutants do not fit beside the Task's own.

- **Who owes it.** An implementation Task (not a Contract, ADR or Distill Task) of a TaskGraph with an `owner_obligations` stamp, for each owned invariant whose owner, a sibling or matrix test it lists, that its Wave owes at the gate, and whose owner and matrix test are both **settled at its stop**: no Task lists the path, a Task of an earlier Wave does, or this Task does. A path only another Task of the same Wave lists is that Task's work in flight, judged by the gate. So a Task owes nothing when its owner or matrix test is a concurrent Task's, and when no owned family is touched. `helper owner-check` on such a Task prints `not owed — <reason>` and exits 0. There is no manifest switch: owner verification is not optional at the gate.
- **What it runs.** The gate's own per-obligation run: sibling coverage over the owner and every sibling settled at the stop (a subset of what the gate requires by the same Wave), then, without an exemption, the gate's mutation plan over the owner's Wave base (at most 24 mutants, six operators, one isolated worktree, the frozen runner that owns the matrix test over it). A run its deadline cannot hold is not launched; that obligation's mutation half is then the infrastructure verdict `spawn-failed` naming the deadline, and its coverage is still judged.
- **What it prints.** One summary line per invariant (coverage, then the gate's mutation counts), then each finding in the gate's own words (`INV-N: matrix test … does not import …`, `INV-N: mutant survived at <owner>:<line>:<column> …`) and how to answer it.
- **Who answers a finding.** Only the matrix test answers a missing path or a survivor (the gate's remedy is to strengthen it). A Task that lists the matrix test is held for them. A Task that does not list it only reports them; a Task cannot write a file it does not declare.
- **The record.** `task-owner-check.<repository hash>.<task id>.json` in the runtime directory, beside the Task mutation record and named by the same rule, with a digest of the Task's `start_sha`, its owed obligations and the bytes of the owner, the settled siblings, the matrix test and every file the Task declares. Any later edit to one of them makes it stale. The helper digests before and after its run; a change in between records `unavailable`.
- **At the stop.** The fourth stop check reads the record; it runs no runner and takes no lock. It blocks, at most 2 times per agent, when the record is missing or stale, or names a missing path or a survivor the Task answers. The block appears under `## Task owner check`, joined with the other checks' sections, and repeats the command. A clean record passes. A red baseline (usually another Task's unfinished work), an infrastructure verdict, an `unavailable` run, a finding the Task does not answer, the cap and every fault are notes that reach the orchestrator, and the stop proceeds. On Pi it holds the child in the same way ([below](#stop-checks-of-a-pi-child)).
- **Not completion evidence**, as for the Task mutation check. The Wave Gate's owner verification is unchanged and stays the control.
- **Limits.** A Task whose owner and matrix test are written by two concurrent Tasks owes nothing at either stop. A barrel or tsconfig the coverage walk reads, and another Task's `start_sha` the Wave base reads, are not digested.

### Lint of the changed files

A Task cannot settle on a file that fails lint ([ADR-0164](adr/ADR-0164-a-task-settles-only-when-its-changed-files-pass-lint.md)). The engine runs the Wave Gate's full-tier lint over the files the Task changed, in every attempt and also when a rescope has since removed one from its declaration, less each one its baselines prove restored. A write below a declared directory lints the whole directory, as it does at the gate. It needs no manifest setting.

- **At the stop.** A finding blocks, at most 3 times per agent. The block appears under `## Lint of the changed files` and lists each finding as `<path>:<line> [<rule>] <text> — <fix>`. The stop knows only the writes the attempt's ledger recorded; the settlement reads the bytes. On Pi it holds the child in the same way ([below](#stop-checks-of-a-pi-child)).
- **At settlement.** The Task's `task-completed` obligation fails with `changed-files-fail-lint`, and the attempt is spent. Attempt 2 receives the findings in its retry context. This holds after the 3 blocks, and on Pi.
- **When it cannot judge.** A rules directory that cannot be read, a file no rule could judge, or changed files that cannot be observed are a note at the stop. The settlement records the environment fault `lint-observation-unavailable`, which spends no attempt.
- **Old debt.** A finding in a changed file holds the Task even when the line is older than it, as at the gate. Some rules have a baseline for accepted debt ([adoption](../lint-rules/README.md)); a finding of any other rule must be fixed, or the rule or path configured off.

### Stop-check notes reach the orchestrator

A stop check that fails open, or reports only, leaves a note naming the cause. The note is shown once, to the orchestrating session as well as the operator. What the stop let through unanswered also stays in status, as [Open Stop Checks](#open-stop-checks).

- **Claude Code.** A SubagentStop `systemMessage` reaches the operator's terminal but never the orchestrating model. So the dispatcher also writes the note to `<LOOM_SUBAGENT_DIR>/<session>.<agent>.stop-check-note.json` before settlement, so a settlement failure cannot lose it, and names it in any settlement or cleanup error. The `surface-stop-check-notes` PostToolUse hook on the orchestrator's `Task`/`Agent` calls takes every note of its session, deletes each one, and adds them to the model's context as `additionalContext`, under the heading "Loom stop checks did not decide, or reported only, for these Tasks". It also shows them to the operator.
  - A foreground spawn's note is waiting when its call returns.
  - A background spawn's PostToolUse fires at launch, before its stop, so its note arrives with the next `Task`/`Agent` result.
  - A claimed sidecar is renamed before it is read, so concurrent hooks never deliver a note twice. An unreadable sidecar is named once and removed. An undelivered note is swept with the other runtime files after the stale-subagent TTL.
  - The shim skips the bun spawn when no note sidecar exists at all.
  - The same hook delivers a phase that did not end because its document was refused ([ADR-0202](adr/ADR-0202-a-phase-ends-only-when-the-later-phases-parser-accepts-its-artifact.md)), under its own heading.
- **Pi.** The parent settles after the child has ended. Each report line goes to the operator through the extension's operator sink: to the UI when there is one, otherwise to stderr as a `[loom]` line. The lines are also appended under the same heading to the subagent tool result the parent model reads. When settlement raises processing errors, the notes follow the error text that replaces the result.

### Open Stop Checks

A stop can proceed although a check did not decide, or although one failed: at its block cap, after a hand-back, or because a Pi child could not be held. Those are the attempt's Open Stop Checks, and `helper orchestration status` lists them for the current Wave until they are answered or the Wave Gate completes the Task ([ADR-0171](adr/ADR-0171-what-a-stop-lets-through-unanswered-stays-visible.md)):

```text
- openStopChecks (never blocking):
  - T5 Task mutation check: undecided, it never ran — nothing later decides it; run bun --cwd=/ …/engine/src/cli.ts helper mutation-check --task 'T5'
  - T6 affected tests: undecided, the affected runner timed out — only the Wave's own checks can still run these tests
  - T6: its stops were held 2 time(s), and what is listed above is still open
```

- **Holds.** How often the attempt's stops were held, on both harnesses. A Task that was held and left nothing open is still named. A block that could not reach its agent is not counted.
- **Standing.** `undecided` with its reason, or `failed`. A check that had nothing to answer is not listed, nor an owner check whose findings another Task answers, nor lint: the settlement lints the same files. `stop checks` stands for all of them when the stop crashed as a whole.
- **Kept per attempt.** Each stop replaces what the attempt's last one left, on Claude Code and on Pi. A new attempt starts with none, and a superseded agent that stops late changes only its own. The record is `<LOOM_SUBAGENT_DIR>/open-stop-checks/<attempt digest>.json`.
- **Answering one.** `helper mutation-check` or `helper owner-check` run after the stop updates its own line, unless attempts are isolated and that attempt was never installed: the helper reads the main tree, which does not hold its files, and the Task's next attempt is checked anew. No later run updates the other lines.
- **Never blocking, and not completion evidence.** Status names them and its next action does not change. Settlement, Proof, receipts and the Wave Gate never read them.
- **`not observed`** means status could not load the TaskGraph. A record that cannot be read is named with its reason.

### Stop checks of a Pi child

A Pi child judges its own stop before it ends, from Pi 0.87.0 ([ADR-0216](adr/ADR-0216-a-pi-child-is-held-open-by-the-same-stop-checks.md)). A failure becomes a message in its session and one more turn, with the text and the caps of Claude Code. The message also asks for a complete final report, because a launcher returns only the last message.

- **Who is held.** An implementation agent by the five stop checks, and a phase agent whose document the later phase refuses. Reviewers, panel agents, the decompose agent and a child without a valid write grant are never held. A child on `claude` is held like a Pi child, through the hook `claude` runs before it ends. A child on `agy` is not: only its parent reports.
- **When it is let go.** At a cap; when a count was lost or cannot be read or written; when another stop holds the runner lock; when the child was told to end; and at any fault of the check. The child's stderr names the cause. A run that was aborted or failed, or that another extension continues, is not judged and leaves no line.
- **What the parent does.** For a phase child, the parent always runs phase settlement (advancing or refusing the phase) without a receipt. For an implementation child whose stop checks decided cleanly on an unchanged workspace, manifest, and ledger, the child attaches an HMAC-SHA256 receipt (keyed from its write-grant token) binding the exact Task, attempt authority, frozen manifest digest, workspace tree digest, child ledger epoch digest, and report line (loom#624). The parent verifies that receipt against its own live workspace, manifest, and ledger digests: when every digest matches, it reuses the receipt and skips re-running the five parent-side stop checks. Whenever the receipt is missing, unreadable, invalid, or any digest drifted — or the child's last check ended as held (before being checked again), undecided, or faulted — the parent re-runs every stop check from scratch and only reports. Nothing here is completion evidence (the grant token is present in the child's prompt, and the Wave Gate still judges every Task). Its note adds how the child's last check ended, for a phase agent only beside a refusal:
  - how often the child was held, when it was;
  - why its last check did not decide, or how it failed;
  - that it ended after a hold before it was checked again;
  - that it left no word, with the possible causes: an older Pi, a child on `agy`, a run that was aborted, failed or ended first, a hook before the end of a `claude` that got no answer from the process that judges the child, or a record that could not be written.

  A child that was judged and never held adds nothing.

### Pi evidence ledger recorder

A Pi implementation child records its own tool calls into the parent session's evidence ledger, under the epoch of its parent-issued write grant. It uses the same minting rule as Claude Code's PostToolUse recorder (`machine/tool-evidence-recorder.ts`), so red-then-green (I6) settlement and the affected-test (I7) stop check on Pi read the same kind of facts as on Claude Code.

- **Ledger address.** The parent puts the ledger address (its session and the spawn item's agent type) into the grant at spawn. The grant MAC binds it.
- **No valid grant, no record.** A child with no grant, a rejected grant, or a binding that survives only as cleanup debt records nothing. It prints one stderr note per reason. Plain Pi sessions and the parent stay quiet.
- **Exit codes.** Pi 0.83 and 0.84 expose no bash exit code. The recorder reads an error result as exit 1 and a clean one as exit 0. A result ending in Pi's abort or timeout status line counts as interrupted.
- **Plan view.** `helper stop-check-plan` cannot resolve a Pi child's epoch from a separate process, so for a Pi run it shows no changed files.
- **No live gate.** The live phase gate is still absent on Pi; only recording was added.

## Implementation attempts and settlement

How one implementation attempt is issued, checked and settled, and how the single retry is derived. The symptoms are in [Task remains `pending`](operations.md#task-remains-pending) and [Task fails I6](operations.md#task-fails-i6-red-then-green); the exit from a terminal escalation is [`remediate`](reference/recovery.md#implementation-escalation-semantic-attempt-2-exhausted).

A Task reaches `implemented` only when its proof obligations are satisfied **and** the Implementation Completion Oracle accepts the engine-observed byte scope of the engine-issued Implementation Attempt. Completion prose settles nothing, and neither does a harness result without engine-issued attempt authority: no Task is guessed from `executing_tasks` (ADR-0098).

Claude binds authority through a session+Agent sidecar published with no-replace semantics at SubagentStart; Pi stores the exact authority on its ReservedSlot. Duplicate delivery is idempotent, and a late result cannot release a newer reservation. Every applied transition appends one immutable settlement receipt and atomically updates lifecycle/evidence, clears only matching attempt fields, invalidates review/spec/Wave authority when required, and recomputes `impl_complete`.

The attempt's byte scope is one engine-observed outcome, never persisted: accepted, out-of-scope writes, or observation unavailable. Its allowed set is the current `attempt_artifact_baseline` (declared plus previously attributed paths captured at registration). Current-attempt bytes compare that baseline; cumulative declared-artifact Proof still compares the first `artifact_baseline`. A transcript path outside the allowed set is semantic failure regardless of ownership. Baseline/path/read/Git uncertainty is infrastructure-blocked, an environment fault that counts toward the Environment Block Cap; a transcript write path outside the repository, malformed or unresolvable, is the agent's own fault (`unsafe-write-path`) and consumes the semantic attempt, while a path the engine could not inspect for a permission or I/O error is `write-path-unprobeable`, an environment fault (ADR-0130). Shared exact settlement derives canonical sibling ownership under the TaskGraph lock from every other current-Wave Task's `file_list` and `files_modified`. Repository changes from the attempt's `repository_baseline` classify as engine-owned when they are the settlement's State File or a leaf its write boundary creates beside it (the `.task_graph` lock, its `.recovery` and `.tomb-` leaves, and the State File's `.tmp-` and `.claim-` staging leaves; `core/engine-runtime-paths.ts`), Task-local when currently allowed, inert/non-attributable when sibling-owned, and semantic out-of-scope otherwise; an unowned changed path invalidates that settlement even when omitted from the transcript. Every exact settlement retires the repository boundary, so a retried or infrastructure-blocked Task re-arms on a fresh boundary and repository movement between attempts is never attributed to it; only an attempt that ends without settlement leaves its boundary for the next registration to reuse. No unresolved-path carry is persisted: a State File whose Task still carries `unresolved_repository_paths` is refused at load (ADR-0098).

`executing_tasks` is parser-bound to the Task roster. An unknown reservation makes the TaskGraph corrupt and blocks readiness/writes until `repair-task-graph` explicitly removes it with a diagnostic. Session `.task_graph` pointers are bound through one Claude/Pi helper that canonicalizes the active graph, refreshes stale pointers atomically without following symlinks, and rolls back only an exact owned binding.

The engine-owned Task Completion Oracle launches **no Task/project subprocesses**. Implementation Agents still run the Task-level regression commands required by their Verification Policy via Bash, producing evidence for settlement. Engine-owned build, typecheck, test commands, package scripts, reports, and full-tier lint execute only in the quiescent Wave suite.

**Regression attribution (ADR-0080).** A trusted failing run counts against the settling Task unless every failing file is declared only by other Tasks of the same Wave that have not settled their implementation (`pending` or `failed`), never by the settling Task itself, and at least one test outside those files ran without failure. Such a run is the settling Task's pass, labelled with each excused file and its owners, and a later `FileWrite` demotes it like any pass. The settlement's Guarded Skill Machine fold judges runs with the same attribution, so an attributed pass satisfies `TestRunPassed`. A failure in a settled Task's or a sealed Wave's test still fails the Task, and a report without per-file results keeps the whole-run verdict. The Wave suite judges every file before the Wave completes.

Bounded retry is derived from immutable settlement history. Unversioned Slice-3 history uses a read-only compatibility projection until the next registration records protocol 2, a strict suffix start, and—when migrating into attempt 2—its predecessor retry receipt. Protocol-2 receipts from that cutover are reduced in wire order: a receipt is legal only for the current semantic attempt, and reordered, contradictory, wrong-attempt, skipped-terminal, or post-escalation history fails closed. A semantic attempt-1 failure emits `retry-required`; canonical status then publishes one exact `LOOM_IMPLEMENTATION_RETRY_CONTEXT` appendix binding the Task, attempt 2, predecessor receipt, and sorted failure kinds. When the predecessor receipt carries `declared-artifact-contract-violated` failures (G2 completion conformance: a bound export `deleted`, `renamed`, `retyped` or `still-unimplemented`, or a frozen ADT `shadows-frozen-adt` or `re-lists-frozen-variants`), the appendix adds a violation section after that authority line. The section is headed "Declared-artifact contract violations (declared-artifact-contract-violated) the previous attempt left; fix every one before completing:" and lists, per violated file, each encoded violation's subject, reason and remedy. When the receipt's failure-kind bound omitted some violations of a file, it ends that file's list with "and N more violations not shown"; the stored Proof keeps them all. A receipt entry that does not parse is shown verbatim, never dropped. Both parts derive from the retry context alone (`renderImplementationRetryContext` in `engine/src/core/implementation-retry.ts`), so status, the spawn gate and the State File load boundary render the same bytes. The shared Claude/Pi spawn gate requires those exact status-issued bytes, freezes its prompt/context digest with the new attempt authority before dispatch, and refuses stale, altered, missing, duplicate, invented, or representation-different retry context. Infrastructure-blocked receipts never consume the semantic budget and remain eligible at the same attempt. Status excludes non-reclaimable Tasks already executing or carrying active attempt authority; policy-expired reservations become dispatchable only under observed-empty roster authority so registration can reclaim them atomically. It emits `await-wave-implementation` when nothing is dispatchable. A semantic attempt-2 failure emits `escalation-required`; status becomes non-retryable and no attempt 3 can be registered. An accepted current-attempt implementation receipt starts a fresh attempt-1 lineage if the non-completed Task is later deliberately reopened for remediation.

A Task carries an explicit `verification_policy`. Historical `new_tests_required` booleans remain read-compatible, but new TaskGraphs persist the explicit policy and reject conflicting dual declarations.

### New tests: what counts as observed

When `new_tests` is required, settlement observes the Task's new tests in three ways, and any one is enough ([ADR-0112](adr/ADR-0112-new-tests-are-observed-from-the-run-first.md), [ADR-0118](adr/ADR-0118-a-modified-test-file-is-decided-by-comparing-its-run-with-its-baseline-run.md)):

- **From the run.** A test file the Task created (absent at its start SHA, or at HEAD when it has none) has no old testcases, so every testcase a trusted run executed from it is new. `runObservedNewTestFiles` (`core/new-test-observation.ts`) reads the attempt epoch's ledger with the test-files-pass rule (`passingTestFilesRun`): the first admitted run after the epoch's last write to that file must collect it, run at least one of its testcases, fail none and exit 0. Any runner whose structured report names the test file in a form `attributeReportedFile` maps to it answers (Surefire and Gradle by JVM class, Vitest, Bun and Mocha by path), whatever declared the tests: a jqwik `@Example`, a `@RepeatedTest`, a project's own meta-annotation, a fast-check `test.prop`.
- **From the run against its baseline run.** A test file that existed at the baseline may hold old testcases, so its run alone cannot tell which are new. When `helper run-tests` passes such a file and the one executing Task declaring it owes new tests and records a `start_sha` (`baselineArmPlan`, `armsTheRunPassed` in `core/baseline-arm.ts`, judged by the same per-file pass rule as test-files-pass, `runPassesTestFiles` in `core/test-files-run-verdict.ts`), the helper runs that file once more at its `start_sha` bytes: the frozen runner that owns it over the one file, at its own timeout, in the isolated worktree the Task mutation check uses (`withMutationWorkspace`), which differs from the workspace in that file only. It does so after releasing the runner lock, skips a file absent at the `start_sha` (a created file) or unchanged since, and records an arm that cannot run as `run-failed`, never as an error, writing why to stderr (it could not run, timed out, was killed, wrote no report, or left one it could not read). The receipt (schema 2) and the `engine-run` TestRun fact carry, per compared file, both arms' testcase identities (`testcases`, `core/testcase-comparison.ts`): a JUnit testcase is its classname (relative to the arm's root when absolute), `#` and its name, a Vitest JSON assertion its `fullName`, at most 1000 per arm, each bounded to 200 characters. A receipt that compared nothing writes `[]` and its fact holds no field; a fact whose ledger line carried a `testcases` field the parse refuses records it as unreadable, never as absent. Settlement credits the identities the current arm ran (passed or failed, never skipped) beyond the baseline arm's, up to how many more testcases ran now than at the baseline, less those of the baseline's own testcases that ran only now (`compareArms`): a renamed or replaced test, a parameter row that shifts every index, a test enabled after the baseline and a skipped test credit nothing beyond that growth. A file a run compared is judged by the run alone, credited or refuted, and its added lines leave the source-text count, so a `@Test` line the runner never executed (disabled, in a class it never collects) counts for nothing. The comparison is read off the first run after the epoch's last write that passes the file (`passingTestFilesRuns`) and carries one, and its revision must be the Task's `start_sha`. Settlement runs nothing; the cost is one more runner execution per compared file, inside the agent's own `helper run-tests` call.
- **From the diff.** A test file no run compared, created or not, has its new tests read from added lines (`core/new-test-source-text.ts`). For a modified file the verdict names why no run compared it (`ModifiedFileFallback`, `core/modified-test-file-decision.ts`): no passing run carried a comparison for it (an agent's own command, or an engine run that planned none), a passing run's comparisons could not be read from the ledger, the Task records no `start_sha`, the arm ran another revision, or an arm yielded no identities (`run-failed`, `identities-unreported`, `not-attributed`, `not-collected`, `over-budget`). A file no trusted run passed at all is not named, since every modified source file is one; a runner whose report does not attribute the file (pytest names a test class by its dotted classname) leaves its test files there. Java counts every JUnit Platform and jqwik test-defining annotation (`@Test`, `@ParameterizedTest`, `@RepeatedTest`, `@TestFactory`, `@TestTemplate`, `@Theory`, `@Property`, `@Example`, Pioneer's `@CartesianTest` and `@RetryingTest`, Jazzer's `@FuzzTest`, ArchUnit's `@ArchTest`, `@Testable`), simple or qualified. When new tests are still unobserved after the built-in rules and an added Java test line applies another annotation, settlement also reads every Java file in the repository that declares an annotation type (`git grep`) and counts each annotation meta-annotated, at any depth, with a test-defining one. A declaration file it does not read (over 1 MiB) is named in the verdict when new tests stay unobserved, and so is every Git-visible Java source `git grep` cannot search, since `git grep` skips those without a word: one that is not a regular file (a symlink) or that the engine may not read (its mode, or a parent directory it may not enter; loom#287). Nothing can tell whether such a file declares an annotation. Leaving one out can keep a test uncounted but never credits a non-test, so it is named in the verdict, like an oversized one, rather than failing the settlement as infrastructure. `decideNewTestEvidence` (`core/new-test-observation.ts`) is the one function that makes this two-pass decision. TypeScript counts `it(`/`test(` with `.each`, `.for`, `.concurrent`, `.sequential`, `.only`, `.fails` or `.prop`; Python `def test_`; Rust `#[test]` and any attribute path ending in `test` (`#[tokio::test]`, `#[async_std::test]`, `#[test_log::test]`), `#[rstest]`, `#[test_case]`, `#[quickcheck]` and `#[wasm_bindgen_test]`; Lua a busted or plenary runner call (`it(`, `test(`, `spec(`, never `pending(`), a mini.test case (`T["name"] = function(`) and a luaunit test function (a global `function test…(` or `function TestSuite:test…(`), but never the declaration of a function named `it`, `test` or `spec`, nor one inside a comment or a string; C# (`core/csharp-test-source.ts`) an xUnit `[Fact]` or `[Theory]` and any attribute named after one (`[SkippableFact]`), FsCheck's `[Property]`, NUnit's `[Test]`, `[TestCase]` and `[TestCaseSource]`, and MSTest's `[TestMethod]` and `[DataTestMethod]`, never one with a `Skip` reason; PowerShell (`core/powershell-test-source.ts`) a Pester `It`, never one with a bare `-Skip` or `-Pending`. A C# test source is a `*Test.cs` or `*Tests.cs` file, any `.cs` in a test project's directory (one whose name ends in .Tests or .Test, as in Acme.Core.Tests), or any `.cs` under a test, tests or spec directory; a PowerShell one is a `*.Tests.ps1` file, or any `.ps1` or `.psm1` under such a directory.

Either way the diff must also add an assertion, or the evidence names the new tests as empty stubs. Java counts any `assert…(`, `verify…(`, `then(` or `fail(` call, a Java `assert` statement, and a jqwik `@Property` or `@Example` method declared to return `boolean`; TypeScript `expect(`, `expectTypeOf(`, `.should` and `assert(`/`assert.x(`; Rust every `assert…!` macro; Lua (a `*_spec.lua` or `*_test.lua` file, or any `.lua` under a test, tests or spec directory) `assert(`, `assert.x(`/`assert_x(` (luassert, luaunit), `expect.x(` (mini.test) and the Neovim-ecosystem helpers `eq(`, `neq(` and `truthy(`, never inside a `--` comment, a `--[[ ]]` long comment, a long or short string, or the declaration of a function so named; C# `Assert.X(` and every `…Assert.X(` except a skip (`Assert.Skip`, `Ignore`, `Inconclusive`, `Pass`), FluentAssertions and Shouldly `.Should…(`, Moq's `.Verify(x => …)`, `.VerifyAll(` and `.VerifyNoOtherCalls(`, NSubstitute's `.Received(` and `.DidNotReceive(`, FsCheck's `…ThrowOnFailure(`, and a `[Property]` method that returns `bool` or `Property`; PowerShell Pester's `Should` in every version's form and any `Assert-…` command. Neither language counts text in a comment or a string, multi-line forms included. Stored-evidence reconciliation reads no ledger, and an unreadable ledger observes no run, so both fall back to the diff alone. A failure to list the annotation declarations is an infrastructure settlement, never `new-tests-not-observed`.

### Red-then-green (I6): what a run must be

Who owes I6, the three steps and what each gap means are in [Task fails I6](operations.md#task-fails-i6-red-then-green); the limits of a proof over logged facts are in [Guarded Skill Machines](../machines/README.md#known-residual-limits). The rules below complete that entry.

- <a id="test-files-test-support-files-and-implementation-files"></a>**Test files, Test Support Files and implementation files.** `core/test-file-classification.ts` (INV-2) splits the Task's `file_list` three ways ([ADR-0152](adr/ADR-0152-a-file-under-a-test-root-is-a-test-support-file-not-an-implementation-file.md)). A test file ends with a frozen suffix: the manifest's `testFileSuffixes`, or the engine default `.test.ts`, `.spec.ts`, `.test.tsx` and `.spec.tsx`; beneath a [toolchain](#a-repository-of-several-toolchains)'s directory, only that toolchain's suffixes. A Test Support File ends with none but sits under a frozen test support root: the Java test source root (src/test/java, at any module depth) when a suffix ends in `.java`, and each directory of the manifest's `testSupportRoots`. A fixture, builder or harness there is test work: no run must execute it, and a write to it is never the first implementation write. Every other entry is an implementation file, helpers and types files included. A graph populated before ADR-0152 froze no root, so its fixtures stay implementation files until it is repopulated.
- **What a run must be.** Only a *qualifying* run counts: a ledger `TestRun` with a real exit code and a parsed structured report that lists the results of at least one file. The file is a JUnit testcase's `file` attribute when it writes one (Bun), else its `classname` (Vitest, Surefire), or the Vitest JSON `testResults[].name`. A reported file maps to a declared test file only through `attributeReportedFile` (INV-5), which also handles absolute paths and JVM class names. A JVM class may be qualified (com.acme.FooTest, what JUnit Jupiter reports) or simple (FooTest, what Surefire writes for a jqwik class); a simple name matches only a declared `.java`, `.kt`, `.groovy` or `.scala` file of that name, and only when exactly one does (loom#242). In a JUnit report, a suite's `tests` attribute is metadata when the report lists testcases: Surefire counts containers and test methods there while jqwik writes one testcase per generated invocation, so the testcase elements are the executed facts. A suite that claims more failures or errors than its testcases show is still refused; a summary-only suite keeps its attribute counts.
- **Absolute report paths.** Mocha's xunit reporter writes each testcase's `file` as an absolute path. Every engine-run report (the Wave completion suite, the acceptance and affected stop checks, Owner Verification and the Task mutation check) is parsed through `parseJunitTestcasesUnder` (`core/report-run-root.ts`) with the root its runner ran in: the repository, or the isolated worktree of a mutation run. An absolute file inside that root becomes root-relative before attribution; one outside it is left as reported and stays unattributed, so attribution still fails closed. The root is a `RunRoot` (a canonical repository root is one by construction), and the project lint rule `.claude/linter/rules/inv-9-one-rooted-report-parse.json` refuses any other engine call of the raw `reportTestcases` projection.
- **Well-formed XML.** A JUnit report must be well-formed XML 1.0. One that is not is refused as malformed XML (`malformed-xml`, `XmlWellFormednessDefect` in `core/xml-well-formedness.ts`) by every reader, never as a counts problem, and the refusal names the first defect and where it stands: a code point outside the XML 1.0 Char production (`core/xml-characters.ts`: a C0 control other than TAB, LF and CR, a lone surrogate, U+FFFE or U+FFFF), as in "U+FFFF at line 815, column 9 is not an XML 1.0 character", or a grammar error as saxes words it. Lines and columns are 1-based, and a column counts Unicode characters. A document nested past the depth limit stops its parse early, and only the text read by then is judged: a defect further on could follow a grammar error the parser never reached, so such a document is refused as unusable (over depth) unless a defect stands in what was read. The affected, acceptance and mutation stop checks and Owner Verification carry the refusal's words into their "report could not be read" reason, and `helper run-tests` writes it to stderr ("run-tests: the runner's report is not well-formed XML: …") before its summary line, where the run counts as a runner crash on a non-zero exit and as having no readable report on exit 0. Loom never strips such a character: a runner that copies raw process output into `<system-out>` must sanitize it itself.
- **Green.** A later qualifying run that exits 0. In that run every Task test file must be attributed, run at least one testcase (a skipped, pending, todo or disabled testcase did not run), and have no failure or collection error. A run over only some of the test files never greens the Task.
- **Judgment.** `judgeRedThenGreen` in `core/red-then-green.ts` is a pure, total function over the epoch's ordered facts. It is the verdict of one fold, `readRedThenGreen`, which says where the epoch stands (`RedThenGreenProgress`); the in-flight refusal and notice read the same fold (ADR-0124). It is evaluated at completion, and its judgment is never stored. An unmet obligation is the proof failure `proof:red-then-green-unproven:<gap>`. The gaps take this precedence: `no-test-files`, then `implementation-write-missing`, then `red-missing` or `red-after-first-implementation-write`, then `green-missing`. `red-missing` and `green-missing` carry `untrustedOnly` in one case: no qualifying run meets the step, but the epoch holds a non-qualifying run or the test result is Pi-structured. A satisfied obligation records the red run, the implementation file and the green run as `red-then-green` evidence.
- **Engine-run test evidence (loom#198).** A TaskGraph whose frozen manifest declares an `affectedRunner` freezes `test_evidence: { kind: "engine-run", manifestDigest, adoptedBy: "population" }` at population; a graph populated before it existed can adopt it with `helper orchestration adopt-engine-run-tests --reason <text>` (`adoptedBy: "operator"`, the reason recorded). In such a graph only an *engine run* is admitted, by the one rule in `core/test-evidence-policy.ts` that the I6 judge, the test verdict (`resolveTestEvidence`) and `red-then-green-status` all read: a `TestRun` minted from the receipt `helper run-tests --files <path>...` prints, bound to this graph's canonical repository root and to exactly its frozen manifest digest. The helper runs the frozen `affectedRunner`, or each file's own [toolchain](#a-repository-of-several-toolchains)'s runner, over the named files under the stop checks' runner lock, prints the runner's output to stderr, and prints its receipt (`LOOM_TEST_RUN_RECEIPT {json}`, `core/engine-test-run.ts`) as the last output line. The recorder mints the engine-run fact only from a sole, bare `bun <this package's cli.ts> helper run-tests` call (no environment prefix, chain, pipe, redirect, substitution, comment or second line; the CLI matched by real path), so neither a look-alike script nor a test printing a forged receipt line mints one. When Claude Code spills a long output to a file (its `tool_response.stdout` then holds only the first 30 000 characters, beside `persistedOutputPath` and `persistedOutputSize`), the recorder reads the whole output back from that file before minting, so the receipt on its last line still counts; it does so only when the file is exactly the reported size and begins with the head the harness kept, and otherwise mints nothing and says so on stderr (loom#241). A runner that exits non-zero without a readable report yields a `runner-crash` report: each named file is one collection error, which can show red (for a Task that creates its implementation file) and never green. An agent's own test commands still reach the ledger as `agent-command` facts, for the record, and are never admitted: in the judge they count as untrusted runs, and in the test verdict they are labelled `not admitted`. The field is separate from the manifest, so adopting it never changes the manifest digest the completion receipts carry.
- **A run is evidence only for the bytes it ran over** ([ADR-0127](adr/ADR-0127-a-test-run-is-evidence-only-for-the-bytes-it-ran-over.md), loom#323). `helper run-tests` snapshots every live attempt's scope (`attemptScope`: its declared files, the files its earlier attempts modified and its attempt-baseline artifacts) while it holds the runner lock, just before the runner starts and just after it exits. The receipt (schema 3) and the engine-run origin of the `TestRun` carry the resulting **Run Scope** (`core/run-scope.ts`):
  - `steady`, when the two snapshots agree;
  - `moved`, naming the artifacts that changed during the run, and holding every other one at its bytes;
  - `unobserved`, with why: a snapshot failed, a schema 1 or 2 receipt, or a ledger line recorded before Run Scopes.

  A run shows an artifact's bytes only when that artifact held still. A parallel sibling's write to its own file during the run therefore voids nothing of this Task's. An unobserved scope shows nothing, and `helper run-tests` names its reason on stderr. Three rules apply (`core/attempt-bytes.ts`):
  - an attesting attempt admits only a run that shows every artifact of its attempt baseline at its baseline bytes. When a run does not, `helper run-tests` names the Task and the files on stderr;
  - the qualifying I6 red, the first red before the first implementation write, counts only when the run shows each implementation file at its attempt-baseline bytes or its proof-baseline bytes (what the I6 repair restores). With only reds over unobserved implementation bytes before the write, the gap reads `red-missing` with `untrustedOnly`. A red after the write is not bound: it reads as `red-after-first-implementation-write`;
  - **the bytes witness the first implementation write** ([ADR-0154](adr/ADR-0154-the-first-implementation-write-is-witnessed-by-the-bytes-too.md), loom#397). An admitted run that shows an implementation file at bytes neither baseline holds ran after that file was written, however the write was made: a script, `sed -i`, a formatter, an `nvim -l` program. The first implementation write is the earlier of this witness and the first ledger `FileWrite`, and the witnessing run itself counts as after it. So a red over rewritten implementation bytes is a red after the first write, and an implementation made outside Edit/Write and followed by an engine green is shown. An unobserved scope, a file that moved during the run, an unbound attempt or a run another manifest made witnesses nothing. An `agent-command` graph has no Run Scope, so only its ledger writes count.

  Greens are not bound; the stop checks and the Wave Gate re-run the tests over settled bytes. A change made and undone while the runner runs is not seen.
- **Trust model.** I6 fails closed. It is judged at settlement from the attempt epoch's ledger facts, on both harnesses: Claude Code folds its session ledger, and Pi reads the child's epoch back from the parent ledger. An unreadable ledger settles as infrastructure-blocked (`evidence-ledger-unreadable`), not as a semantic failure, so it does not use up the retry; three consecutive blocks escalate at the Environment Block Cap (ADR-0130). Transcript evidence and Pi-structured tool results never satisfy a step. Stored-evidence reconciliation reads no ledger. It carries forward a `red-then-green` result that an earlier settlement satisfied, and otherwise evaluates as `ledger-unavailable`.
- **A tests-only reopening owes no I6** ([ADR-0093](adr/ADR-0093-a-reopen-names-what-the-finding-needs.md)). A Task reopened with `reopen-task --needs tests` adds tests to code that already settled, so it has no implementation write to order after a red. Its Proof replaces `new-tests`, `red-then-green` and the per-artifact `declared-artifact-changed` obligations with `test-files-changed` (a test file under the classification above differs from the bytes its first attempt after the reopening registered with) and `implementation-files-unchanged` (no implementation file does; one that differs when the attempt finishes fails as `implementation-files-changed`, naming the files). Regression is still owed. Reconcile leaves such a Task to its attempt, as it does a Distill Task. The [recovery reference](reference/recovery.md#a-finding-that-needs-only-tests) has the operator procedure.
- **A comments-only reopening owes no I6** ([ADR-0149](adr/ADR-0149-a-comments-only-reopening-owes-comment-only-implementation-changes.md)). A Task reopened with `reopen-task --needs comments` fixes a comment, which changes no behaviour, so no red can precede it. Its Proof is `task-completed`, the policy's passing-tests proof (`regression-test-pass`, or `test-files-pass` under a regression waiver), and `implementation-changes-comment-only`: every implementation file may differ from the Task's Review Basis, the bytes the Wave Gate reviewed, only in comments, by the classifier the re-review's roster narrowing uses (ADR-0094; TypeScript, JavaScript, Java and Lua comments; a documentation file may change freely; any other file must stay byte-identical). One whose change is code fails as `implementation-changes-beyond-comments`, naming the files. With no `red-then-green` obligation the red-then-green guard owes the Task nothing. A Task reopened in full for a comment fix is re-scoped to this Proof with `rescope-reopening`. Reconcile leaves such a Task to its attempt. The [recovery reference](reference/recovery.md#a-finding-that-needs-only-a-comment-fix) has the operator procedure.
- **A refactor reopening owes a green baseline, not I6** ([ADR-0151](adr/ADR-0151-a-refactor-reopening-owes-a-green-baseline-not-a-red.md)). A Task reopened with `reopen-task --needs refactor` makes a behaviour-preserving change, so no honest run is red before it. Its Proof is `task-completed`, the policy's passing-tests proof (`regression-test-pass`, or `test-files-pass` under a regression waiver), `implementation-changed` (an implementation file differs from the reopen baseline) and `green-before-implementation-write`: the epoch's first write to a scope implementation file must follow a trusted green of the scope's test files (I6's `isGreenRun`) that ran each implementation file at its attempt-baseline or proof-baseline bytes, the ADR-0127 binding I6's red has. A red before the write is no baseline: a change that turns red tests green changed behaviour. A gap fails the attempt as `proof:green-baseline-unproven:<gap>` (`implementation-write-missing`, `green-missing`, or `ledger-unavailable` when no judgment reached the Proof). The in-flight guard refuses the write that would come before the green, and a write it could not judge is noticed. A Task reopened in full for such a Finding is re-scoped with `rescope-reopening --needs refactor`. Reconcile leaves such a Task to its attempt. The [recovery reference](reference/recovery.md#a-finding-that-needs-a-behaviour-preserving-change) has the operator procedure.
- **A Test-File Task owes no I6** ([ADR-0144](adr/ADR-0144-a-task-that-declares-only-test-files-owes-the-tests-only-proof.md)). A Task every declared file of which is a test file under the classification above owns no implementation file, so I6's implementation write could never happen in its attempt. This holds however the Task joined: decompose populated it, `add-task` added it, or `rescope-task` left it only test files. One rule decides it (`testFileTaskFiles` in `core/proof-obligations.ts`), and the duty rule asks the same rule: its exemption is `test-file-task`. A Distill Task or an attesting Task over test files only is no Test-File Task; it keeps its own expectation's Proof. Its Proof is the tests-only one a reopening owes, measured from the Task's first baseline: `task-completed`, then `regression-test-pass` (or, under a regression waiver, `test-files-pass` over its test files, as for [ADR-0106](adr/ADR-0106-a-tests-only-reopening-under-a-waived-regression-owes-a-passing-run-of-its-test-files.md)), then `test-file-task-changed`, its own kind, which names no reopening. It owes no `new-tests`, no `red-then-green` and no per-artifact `declared-artifact-changed`, so changing one of its test files is enough. It owes no `implementation-files-unchanged`, because it declares no implementation file. A write outside its `file_list` fails the attempt as `task-byte-scope-violation`. A Task that also declares an implementation file, or deletes one, still owes I6. So does an Acceptance Contract writer, because its tests must stay red. A Test-File Task's Proof frozen before this rule (I6 included) still loads and is judged as frozen. It moves to the new Proof only when a re-scope, revalidation or escalation re-derives it. Reconcile leaves a Test-File Task whose Proof owes `test-files-pass` to its attempt, because it reads no ledger, and prints `left to its attempt:` and the reason beside it.

### Problem Reports

An implementation agent often finds something it may not repair. It states it with a command, because the engine does not read its final message ([ADR-0178](adr/ADR-0178-an-agents-problem-report-is-typed-and-answered.md)). The implementation brief prints the command with the Task's id:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper report-problem --task T5 --kind bug \
  --file src/orders/total.ts --line 42 --statement 'the discount is applied twice; apply it once'
```

| Kind | What it states | Extra flag |
|---|---|---|
| `bug` | behaviour that looks wrong and that this Task may not fix | `--line <n>` |
| `scope-need` | a file outside the Task's list that must change, and which change | none |
| `contract-wrong` | a frozen acceptance test that asserts the wrong thing | `--testcase <name>` |

- **Input.** The file is a repository-relative path. The statement is one line of at most 1000 characters. The helper refuses bad input and says what to fix; a refused command reports nothing.
- **What counts.** The recorder reads the receipt on the last output line, and only from the command alone: no chain, pipe, redirect, environment prefix, comment, second line or substitution. The subagent Bash guard refuses any other form before it runs, on both harnesses, and says how to write it: alone, with the statement in single quotes. An apostrophe in the statement is written `'\''`. An attesting attempt may run it too.
- **A helper call that was not recorded.** When `helper report-problem` or `helper run-tests` succeeded but the recorder cannot read its receipt or store the fact, or when Claude Code ran it in the background, the call recorded nothing. The agent is told in the call's result, on every harness: which helper, why, and what helps. That is to run the same command again, to name fewer test files when Claude Code cut the output short, or to run it in the foreground ([ADR-0178](adr/ADR-0178-an-agents-problem-report-is-typed-and-answered.md)).
- **At settlement.** Every settlement that read the attempt's ledger copies its reports into the State File, on Claude Code and on Pi: implemented, retry, escalation and infrastructure-blocked alike. The settlement message names each new one. It also says when the attempt's reports could not be read and why, and names a report made for another Task or attempt, which is not recorded. A retry that says the same again adds nothing while the report is open, dismissed or filed. After `fixed` it opens the problem again, because the fix did not hold.
- **Failing tests outside the file list.** When an attempt fails for its regression tests, the settlement message also names the failing test files the Task may not change, whether or not the agent reported them, with the command that gets each one changed: through the Task of the Wave that lists it, or with `rescope-task`. It needs per-file results from the deciding run. A name that fits no present file, or several, is counted and listed as one that could not be placed, with no command for it. For more than ten files, those included, it gives no command at all.
- **Never evidence.** A report changes no Proof and no outcome.
- **At the Wave Gate.** The gate does not start, and does not complete, while an open report holds its Wave. `helper orchestration status` lists every open report with its recovery and its answer command.
- **Handing on.** The operator can hand an open report to a pending Task that lists its file, with [`hand-report`](reference/recovery.md#answering-a-problem-report). It then holds that Task's Wave instead of its own, and the Task's brief and its reviewers' packets carry it ([ADR-0193](adr/ADR-0193-a-problem-report-is-handed-to-the-task-that-repairs-it.md)).
- **Answering.** Only the operator closes one, with [`answer-report`](reference/recovery.md#answering-a-problem-report).
- **Not a report.** An opportunity the agent skipped, a remark on style, a refactor it would like, and the red baseline of a [distill pass](#the-distill-pass-distill-task), which the engine sees itself.
- **Limits.** A problem named only in prose reaches no gate. An attempt that ends with no settlement that read its ledger loses its reports.

## Owner verification blocks a Wave Gate

A plan's owned invariants (`**Owner module:**` a path) are Wave Gate obligations. Population stamps each one into the TaskGraph as an Owner Obligation (`owner_obligations`, written on every population, `[]` included). Whenever that stamp is present, the Wave completion suite carries the engine-reserved check `loom:owner-verification`. A graph populated before owner enforcement existed has no stamp, owes nothing, and its suite roster and digest are unchanged.

**What the check does, in order:**

1. **Plan integrity, every Wave.** It re-reads the plan the graph names (`plan_file`) and re-derives the obligations. It blocks, as infrastructure, on a missing `plan_file` or an unreadable plan (`plan-unreadable`), on strays or malformed ownership (`plan-malformed`), and on any difference from the stamp (`plan-drift`). This runs even when the Wave owes nothing; then the check records `verified` with no verdicts.
2. **Scope.** It owes coverage and mutation only for the owned invariants the Wave owes: the owner is due (see step 3), and some Wave Task other than a contract Task has the owner or a sibling in its `file_list`. A contract Task writes at most a compiling stub, so its change owes nothing; verification starts with the first Wave whose implementation Task changes the family. A Wave that touched only the matrix test owes nothing; unowned invariants are never checked.
3. **Sibling coverage**, per owed invariant, read the way the family's language is read. A TypeScript matrix test's direct imports, followed through `export … from` re-exports and resolved through relative paths and the matrix test's tsconfig `paths`, must include every family path due by the Wave. A Java matrix test reaches a path by naming it: a class import (a nested class counts for its file), a static import of one of its members, a wildcard import whose package it belongs to together with a use of its simple name, the same package with its simple name used, or its fully qualified name. Java has no re-exports, so an imported name is always reached. A family that mixes languages, or that names a path no reader reads (Kotlin, a TypeScript declaration file, a Java file outside a source root), blocks as `unsupported-language`, never as a parse failure. A path is due when no Task lists it (it exists already) or a Task of this Wave or an earlier one does; a sibling only a later Wave lists is not yet required. A due path the imports do not reach still blocks. Type-only edges (`import type`, `export type … from`, and imports or re-exports whose every specifier is `type`) are erased at runtime and never count.
4. **Mutation verification**, per owed invariant without a mutation exemption:
   - the Wave base is the `start_sha` of the Wave's implementation Tasks listing the owner, never a contract Task's (their octopus merge-base when several); the owner's lines changed since then are the only mutation sites, so lines a contract Task's stub wrote are part of the base;
   - the owner is parsed with the script kind its extension names (`.tsx`/`.jsx` with JSX), or as Java text through the one Java grammar seam, the same rule the coverage reader uses; an owner with syntax errors blocks as `owner-unparseable` instead of being mutated from a recovered tree;
   - six fixed operators (condition negation, comparison flip, logical swap, boolean-literal flip, return-value replacement, expression-statement removal) generate a deterministic set of at most 24 mutants, evenly spaced over the candidates; the rest are reported as unmutated. A Java owner offers the same six with Java's own spellings: the flipped operators are Java's, a `return` replacement follows the declared type (`!(e)`, `0` or `null`, and nothing for `void`), a declaration is never removed as a statement, and every site javac is known to reject is withheld: a condition that declares a pattern variable offers no negation (and no guard removal or `&&`/`||` swap), because each would put the variable out of scope; a plain assignment in a constructor or initializer, or to a local declared without an initializer, is never removed, because it may be a final field's or the local's one definite assignment; and nothing inside a `try` block whose handlers catch, or on a loop condition that is the constant `true`, is mutated. A Java package or import name keeps every segment, contextual keywords such as `record` or `module` included;
   - one detached git worktree per invariant holds HEAD plus every changed, untracked and deleted path of the real workspace, with `node_modules` shared by one symlink per package: the root's, the runner cwd's and that of each directory Git lists an ignored entry under, such as a workspace package (one inside a wholly ignored parent directory is not shared); it is removed afterwards whatever happened;
   - the matrix test runs first unmutated (the baseline), then once per mutant, through the frozen runner that owns the matrix test (the `affectedRunner`, or its [toolchain](#a-repository-of-several-toolchains)'s), with the matrix test as its only file; the baseline is limited by the runner's own `timeoutMs`, and each mutant by three times what the baseline took, at least 30 s and at most `timeoutMs`;
   - the runner's JUnit report decides: a failing testcase kills, a run stopped at its time limit or for [taking the machine's memory](#memory) kills (both are counted as `timed out`), collection or import errors only make the mutant invalid, an all-passing report with exit 0 means it survived. A run whose every generated mutant is invalid carries no mutation evidence and blocks as `no-valid-mutants`.
5. **Isolation proof.** The real workspace's digest is taken before and after; any difference blocks (`real-workspace-changed`).

The reported time bound is Σ over owed, non-exempt invariants of (1 baseline + selected mutants) × the runner's `timeoutMs`, the longest any run may take; a mutant's measured limit is usually far shorter.

**Prerequisite.** Mutation runs through the operator's frozen `affectedRunner` (see [the verification manifest](#the-verification-manifest)); its report must be JUnit. Population refuses a plan with a non-exempt owned invariant and no `affectedRunner` (`owner-verification-runner-missing`). An exempt invariant needs no runner. Population refuses a plan whose matrix test first lands after the first Wave that owes its family (the gate would have no matrix test to run there). Population also refuses an owned invariant whose path plays two roles (the owner listed as a sibling, the matrix test as the owner or a sibling, a sibling listed twice) or an invariant owned twice (`invalid-owner-obligations`); the State File parser refuses such a stamp too.

**Reading the result.** `helper orchestration status` (human and `--json`, one status document) reports, per owned invariant of the latest completion result:

- coverage: pass, or the missing paths, or the infrastructure failure;
- mutation: the counts generated, killed, timed out, invalid, survived and unmutated; or `unproven` (see the limits below); or the declared exemption and its reason; or the infrastructure failure;
- the time bound.

In `--json`, `ownerVerification` is the persisted observation itself: `{ "kind": "verified", "obligationsDigest", "boundMs", "verdicts": [ { "invariant", "title", "owner", "matrixTest", "coverage": { "kind": "covered" | "missing" | "infrastructure", … }, "mutation": { "kind": "verified" | "exempt" | "red-baseline" | "unproven" | "infrastructure", … } } ] }`, or `{ "kind": "unavailable", "failure" }`. A verified mutation half carries `survivors`; the survived count is their number. An unproven half is `{ "kind": "unproven", "reason": "no-mutable-construct" }`.

With no owner verification to report, status says `not observed` and why (`--json`: `{ "kind": "not-observed", "reason": … }`), with exactly one of these reasons: `no persisted completion result`, `the persisted completion result carries no owner verification`, or `the persisted completion result is unavailable: …`.

When the suite rejected the Wave and the owner check contributed findings, the next action names each invariant and its remedy. The rejection itself carries those lines (`ownerVerificationRemedies` on the completion-suite readiness fact), and the gate's own diagnostic prints the same lines, so the two always match.

**Remedies:**

| Finding | Meaning | Remedy |
|---|---|---|
| missing siblings | the matrix test's imports do not reach the named owner/sibling paths, each due by this Wave | strengthen the matrix test to import each named path (directly, or through a re-export barrel); importing a module that itself imports the owner does not count. Siblings only a later Wave lists are never named |
| red baseline | the matrix test fails against the unmutated workspace, so no mutant ran | fix the failing testcases the diagnostic names |
| survivor | a mutant at `<owner>:<line>:<column>` (`<operator>`, original and mutated text shown) was not killed | strengthen the matrix test to kill it, or declare a mutation exemption with a reason on the invariant |
| `plan-unreadable`, `plan-malformed` | the named plan cannot be re-read, or it has strays or malformed ownership, or an owned invariant names a path in two roles | restore the plan file; fix the named declaration |
| `plan-drift` | the plan's owned invariants differ from the stamp, or a named owner is not a file in the workspace (the stamp names a path the Wave no longer has, so the stamp, not the filesystem, is what is out of date) | restore the plan's owned invariants (or the owner file), or re-populate the TaskGraph from the plan |
| `alias-config-unresolvable` | the matrix test's import graph cannot be resolved because the tsconfig that governs it does not parse, or has a malformed `extends`, `baseUrl` or `paths`; the plan itself is fine | fix the tsconfig/path alias configuration the detail names (the nearest `tsconfig.json` above the matrix test and its `extends` chain); re-run the gate |
| `runner-missing` | the frozen manifest has no `affectedRunner`, or the runner that owns the matrix test cannot run it | install the runner and re-populate, or exempt the invariant |
| `missing-wave-base` | a Wave Task listing the owner records no `start_sha`, or the base or the owner at it cannot be read, or the owner at the base is not a regular-file blob (a symlink, a gitlink or a directory: its bytes are not the owner's text, so the changed lines cannot be trusted) | make the recorded base commit reachable (fetch full history); a Task with no `start_sha` gets one when its implementation is dispatched; for an owner that was not a regular file at the base, name the real module as the owner, or declare a mutation exemption with a reason |
| `spawn-failed`, `report-missing`, `report-unreadable`, `matrix-test-not-collected`, `exit-unexplained-by-report`, `baseline-timed-out` | the runner could not give a trustworthy JUnit verdict for the matrix test; for `matrix-test-not-collected`, also a matrix test whose only entries are Class-Level Errors (its class failed outside any one test), each named with its exception | fix the runner (it must write a fresh JUnit report naming the matrix test's file, and exit 0 when it passes) or the matrix test's runtime; raise the runner timeout for a slow baseline; for a Class-Level Error, fix what its exception names (a container, a context) |
| `worktree-failed` | the isolated copy could not be set up or removed, or failed during a run (the detail names a leftover worktree when a failed run also could not clean up) | check disk space, `git worktree list`, and stale worktrees (`git worktree prune` runs on each removal); remove a named leftover directory; re-run the gate |
| `coverage-bound-exceeded` | the matrix test's import walk read more than 512 files | import the entry points more directly |
| `owner-unparseable` | the owner module has syntax errors, so its mutation sites cannot be trusted (a TypeScript owner's detail lists them as `line:column message`; a Java owner's names the grammar's position and the token it found). A Java matrix test the grammar refuses is reported the same way on the coverage half, since the paths it reaches cannot be read | fix the syntax errors in the owner or the matrix test; a `.tsx`/`.jsx` owner must carry that extension to be parsed with JSX; a Java file must use the Java 21 grammar and spell identifiers without `\uXXXX` escapes |
| `unsupported-language` | the owner, the matrix test or a due sibling is in a language no reader reads (Kotlin or Scala, a TypeScript declaration file, a `.java` file outside a src/main/java or src/test/java root), or the family mixes TypeScript and Java; the detail names the path and the reason | write the whole family in one language: TypeScript or JavaScript sources, or Java under a src/main/java or src/test/java root; or declare a mutation exemption with a reason, which still leaves coverage to decide |
| `no-valid-mutants` | mutants were generated, but every one only failed to collect (a collection or import error), so the matrix test gave no mutation evidence | fix what makes the mutated owner fail to load in the matrix test (an import-time side effect, a module-level throw), or declare a mutation exemption with a reason |
| `repository-file-unreadable` | a file the check must read (a matrix test, an import it reaches, a tsconfig, the owner) exists but the filesystem refused it: `EACCES`, a symlink loop (`ELOOP`), `EIO`, `EMFILE`, `ENAMETOOLONG`; the detail names the path and the error. It is never reported as a missing sibling | fix the named path's permissions or link, free file descriptors, or shorten the path; re-run the gate |
| `real-workspace-changed` | the real workspace digest differs after the run, or could not be observed (the observer failed or threw) | find what changed the workspace during the gate (a parallel writer) and re-run |
| `unexpected-error` | a step built to return its failure as data threw anyway (an engine defect or an unanticipated exception), or an injected owner runner threw; the detail names the step and the error. The workspace digest is still compared, so a changed workspace reports `real-workspace-changed` instead | re-run the gate; if it repeats, report it with the detail, which names the throwing step |

Every infrastructure failure blocks and never counts as a kill. A rejection whose only infrastructure failures are the owner check's, with no semantic failure, is published as an attempt record beside the result slot (`completion-suites/<suite>/<workspace>.owner-infrastructure/<sha256>.json`), so the evidence persists and a retry at the same workspace runs the check again. There is no automatic retry: re-run the Wave Gate. A rejection that also carries a semantic failure is published in the result slot and replays as rejected.

**Declaring a mutation exemption after population is plan drift.** The exemption is part of the stamped obligation, so adding `**Mutation exemption:** <reason>` to the plan mid-flight makes the next gate block with `plan-drift` until the TaskGraph is re-populated, which resets every Task to `pending`. Prefer strengthening the matrix test; decide exemptions in the architecture phase.

**Limits, stated honestly:**

- A runtime import is proof of load, not of exercise. A matrix test that imports a sibling but never drives the rule through it passes coverage. A type-only import is erased at runtime and is not even proof of load, so it never counts.
- Mutation covers the owner's lines changed in the Wave only: never siblings, never unchanged lines, never other files. A Wave that changed only a sibling runs the baseline and zero mutants (`owner unchanged in Wave`). An owner that changed, but whose changed lines hold no construct the six operators rewrite, is `unproven`, never `verified` ([ADR-0139](adr/ADR-0139-a-changed-owner-with-no-mutation-site-is-unproven-not-verified.md)). Examples are a module of constants (`24 * 60 * 60` is not mutated) or functions with concise arrow bodies (`=> before(now, X)` is not a `return` statement). The baseline still ran, and a red one still blocks. Unproven blocks nothing, because the matrix test has no mutant to kill, but status, the Task owner check and the gate evidence name it, so nobody reads it as mutation evidence. A result an earlier engine recorded as `verified` with zero mutants for a changed owner still reads as recorded.
- Invalid mutants are neither killed nor survived; status and the verdict show the invalid count. A run whose every generated mutant is invalid blocks as `no-valid-mutants` (infrastructure, never a pass or a kill).
- A matrix-test-only change does not trigger coverage or mutation.
- Reviewers get the owner map and second-copy rule only in Wave review packets of the code-reviewer and architecture-tech-lead for Tasks touching an owned family. Such a Task is issued architecture-tech-lead in addition to its roster (six, or five when its files are all documents): architecture-tech-lead (profile `focused-review`, Skill `deepen`) is appended last, and the Wave does not complete until it settles too (ADR-0047). A Contract Task whose contract declares a types file is issued architecture-tech-lead for its own reason (see [The Contract Task's review judges the contract surface](#the-contract-tasks-review-judges-the-contract-surface)); every other Task keeps the base five, less `pr-test-analyzer` when all its files are documents (ADR-0114). An identical second copy is advisory; whether a copy diverges is the reviewer's judgment, checked by the Refutation Panel. Standalone reviews carry no owner map.

## The distill pass (Distill Task)

Population adds one engine-owned Distill Task to every Wave that has implementation files ([ADR-0068](adr/ADR-0068-the-distill-pass-is-an-engine-added-task-per-wave.md)). A fresh `distill-agent` runs the `distill` skill in apply mode over the files the Wave's other Tasks implemented, before the Wave Gate reviews them. A decompose payload cannot author one: `validate-task-graph --decompose-payload` and `populate-task-graph` both refuse a Task whose agent is `distill-agent`.

**What you see.**

- `populate-task-graph` names what it added: `Task graph populated: 5 tasks (2 engine-added distill pass: T4, T5), waves: 1, 2`. Each Distill Task is numbered after the highest authored Task id, has no dependencies and no Requirement trace, and its `file_list` is its Distill Scope: the Wave's implementation files, never a test file and never an Acceptance Contract's frozen path.
- `helper orchestration status` lists the Distill Task among its Wave's pending Tasks from the start, but does not offer its dispatch while any other Task of the Wave is not yet `implemented` or `completed`, or still holds a reservation. One predicate (`distillDispatchBlockers`) decides that for status and for registration. Once they have all settled, it is the one dispatch status offers. Dispatch it from status like any other dispatch (`helper orchestration brief`); the Wave Gate cannot start before it settles.
- A spawn attempted early is refused at registration, on both harnesses: `T9 is its Wave's distill pass and runs after every other Task of the Wave is implemented; still outstanding: T1`.
- Its brief carries a `LOOM_DISTILL_PASS: 1` appendix that lists its files and replaces the implementation workflow. The spawn gate compares the appendix line for line with the Task's protected file list.
- At the Wave Gate it is registered with its Wave and issued no reviewer. Its review status reads `not required (exempt from Wave review: distill-task)`; the other Tasks' Review Packets read the distilled bytes. `helper store-review-findings --task <its id>` is refused for the same reason.

**A red baseline fails the pass.** The engine first asks whether the code the pass started from was red ([ADR-0177](adr/ADR-0177-a-distill-pass-fails-over-a-red-baseline.md)). It reads the attempt's own test runs from the ledger.

- A baseline run is one the TaskGraph's test-evidence policy admits, with recorded per-file results, made before the pass's first write to its files and over the bytes it started from. A run after a write is none, even when the write was reverted.
- A test file another Task of the Wave declares is red until a later baseline run passes it. A narrower run that leaves it out does not clear it.
- Any other test file is red only when the last baseline run reports it failing. To drop an unrelated failure, the pass runs the covering tests alone.
- The acceptance files of a contract whose red window the pass runs in never count. Neither does a file its Task declares as deleted, unless the last baseline run still reports it failing.
- A run that exits non-zero and reports no file (a compile error, a crashed runner, a filter that matched no test file) refuses the baseline until a later baseline run records some. A run with an unknown exit code, or one the policy does not admit, decides nothing.
- A pass with no baseline run is not failed for that. The one exception is a retry of a pass that failed on a red baseline or on such a failed run. It must make at least one baseline run. Each red file the receipt names that a Task of the Wave still declares must also be in a baseline run that executes its tests. A run of other files does not do. A red file no Task of the Wave declares may be left out.

The failure is `distill-baseline-unproven`, and its receipt failure kind names the gap:

| Failure kind | Meaning |
|---|---|
| `proof:distill-baseline-unproven:baseline-red {…}` | The baseline runs showed these test files failing. The entry holds the files, and counts those that did not fit. |
| `proof:distill-baseline-unproven:baseline-run-failed` | The last baseline run exited non-zero and reported no file. The stored Proof holds its command and exit code. |
| `proof:distill-baseline-unproven:baseline-not-rerun` | The attempt before was refused for its starting code, and this one made no baseline run, or left out a red file a Task of the Wave declares. The stored Proof names the files left out. |
| `proof:distill-baseline-unproven:ledger-unavailable` | No judgment reached the Proof. It fails closed. An unreadable ledger settles as an environment fault instead. |

It fails the pass whether or not it changed a file. Changed files are still written back. It is an ordinary semantic failure: one retry, whose appendix lists the red files, then escalation. The settlement tells you that the Wave's own code is red, which files fail and which Tasks of the Wave declare them. The pass may not fix that code, so:

1. Reopen the Task whose code is wrong: `helper orchestration reopen-task --wave <n> --task <id> --reason "<which test fails and why>"`. It need not be the Task that declares the failing test. This is allowed while the pass has failed or is escalated.
2. When the pass escalated, remediate it with the command the settlement prints.
3. Once the reopened Task is implemented, status offers the pass again.

**How it settles otherwise.** Its Proof holds two obligations, `task-completed` and `behaviour-preserved`. The evidence of the second records which basis held:

| Basis | Meaning |
|---|---|
| `unchanged` | The pass left every file as it found it. No test run is owed, but one that showed the code red fails the pass. |
| `tests-passed` | The pass changed files, a trusted passing run follows its last edit, and no changed file breaks a frozen signature. |
| `restored` | The pass changed files and could not prove it preserved behaviour, so the engine wrote every file back. `after` lists the failure kinds that caused it, for example `"after": ["proof:regression-tests-failed"]`. |

- A restored pass whose baseline was not red settles `implemented`: its edits are gone, the Wave loses nothing, and no retry is dispatched. Read `after` to see what the pass could not prove.
- A write outside its file list is not restored, because the engine holds no bytes for it. It fails the attempt as it does for any Task: one retry, then escalation.
- A restore that fails, or that leaves a file differing from what the attempt started with, settles `infrastructure-blocked` (`distill-restore-failed`, an environment fault). The message names the Git tree that still holds the attempt's starting bytes, `refs/loom/distill/<authority digest>`.

**Reopening.**

- `reopen-task` on any other Task of the Wave also returns the Wave's `implemented` Distill Task to revalidation, so the re-implemented code is distilled again. The command says so (`The engine reopened T9 with them: …`), and the audit lists T9 among `reopenedTaskIds` and again under `sweptDistillTaskIds`. Naming the Distill Task alone reopens only it. Naming it together with a sibling records no sweep. A `--needs tests` reopening sweeps it the same way (the new tests are code it distills), and the swept Distill Task takes no tests-only scope; naming a Distill Task with `--needs tests` is refused ([ADR-0093](adr/ADR-0093-a-reopen-names-what-the-finding-needs.md)).
- A Contract Revision returns it with the current Wave's implemented claimants.
- `reopen-completed-wave` derives a Task set that includes the Wave's Distill Task whenever it includes a sibling, and your exact payload must name it too (`reopening taskIds must exactly equal engine-derived …`). The audit marks it under `sweptDistillTaskIds`: it returned with a sibling and was never itself proven drifted.

**Requirement trace rosters.** The exact-roster JSON for `amend-spec-trace` covers every Task of the graph, Distill Tasks included, each as `{"id":"T9","spec_anchors":[],"spec_contributions":[]}`. A roster that leaves one out is refused as `roster is stale or partial; missing existing Tasks: T9`. A Distill Task never carries a trace: the State File refuses to load one that does.

**Claude Code and Pi.**

- On Claude Code, `machines/distill-agent.machine.json` denies Edit, Write and MultiEdit until one test run has passed with a parsed report: the skill's "green baseline first" rule. After that, edits and test runs are free.
- A Pi child runs without the live phase gate, so on Pi that rule is prose in the brief and the agent definition only.
- Settlement is the authority on both: it compares the files with the attempt's starting bytes and reads the test evidence from the ledger.
- Pi needs the rendered `distill-agent` definition before a Wave with a Distill Task can be dispatched: run `scripts/sync-pi-agents.sh`, then `/reload`.

**Turning it off.**

- Opt out for a project with `"distillPass": "off"` in the [verification manifest](#the-verification-manifest).
  - It reaches only TaskGraphs populated after it. To drop the Distill Tasks of a graph that has not started, set the key and re-run `populate-task-graph`: every population replaces the whole roster.
- Some Waves get no Distill Task whatever the key says:
  - A Wave whose Tasks list no implementation file. Test files (by the frozen `testFileSuffixes`), [Test Support Files](#test-files-test-support-files-and-implementation-files) and an Acceptance Contract's frozen paths are never in a Distill Scope.
  - A Wave that holds only ADR Tasks or Tasks that write an Acceptance Contract. Their files are not distilled.
  - Every Wave of a TaskGraph whose verification manifest froze no test-file classification: a graph frozen before the classification existed, or one with no manifest. `populate-task-graph` says so in one line: `No distill pass: the verification manifest froze no test-file classification, so no Distill Scope can be derived and no Wave gets a Distill Task.`

## Acceptance Contracts

### The anchor rule

A testcase of an acceptance file decides a Requirement only through its name. The name must hold one of **its own file's declared anchors** (the `FR-n, AS-n` list on that file's `**Acceptance tests:**` line) **immediately followed by a colon**: `<ANCHOR>: …`, anywhere in the name (`payload > AS-003: one call wins`). The engine matches `/\b((?:FR|AS)-\d+):/` and keeps only the file's declared ids. So these anchor nothing:

- an id outside the coverable grammar: `SC-010: …`, `NFR-024: …`;
- an id not directly followed by its colon: `FR-052, SC-010: …` names nothing for `FR-052`, and `AS-003 : …` nothing at all;
- a real Requirement that another file, or no file, declares: `FR-046: …` in a file that declares `AS-003, AS-004`.

The rule lives in one module (`engine/src/core/acceptance-contract/anchor-rule.ts`), and three places read it there:

- **The contract Task's brief** states it, with the pattern and, for each acceptance file, its exact declared anchors.
- **The contract Task's stop**, when an `affectedRunner` is declared, blocks for every testcase that breaks it (see [Affected-Test Stop Check](#affected-test-stop-check)).
- **The Wave Gate** refuses such a testcase as `acceptance-testcase-unanchored`, and never counts its failure as expected RED, so it does not excuse the check's exit either. The diagnostic names the file's declared anchors and the required form: `CT-1: testcase '<name>' in <file> names none of its file's declared anchors (AS-003, AS-004): the name must hold one of them immediately followed by a colon, '<ANCHOR>: …' (e.g. 'AS-003: …')`.

### Runtime seams: when the engine checks them

A contract's `**Runtime seams:**` name production symbols that every acceptance file, read with its Acceptance Support Modules, must name in code (ADR-0088, ADR-0109; the plan grammar is in [executable models](../references/executable-models.md)). The engine checks them at these points, with one judgement (`judgeGateRuntimeSeams`), so they cannot disagree about the same bytes:

- **The Wave Gate start.** Before it claims a Run Directory, `start wave-gate` observes every contract's acceptance files and support modules and refuses when the gate's completion would refuse: `wave N's Wave Gate would refuse its completion for runtime seams, so it cannot start: CT-n: acceptance tests must run through the production path; '<file>' … do not reference runtime seam <symbol> (<source>)`, followed by the remedy. A deferral the completion would record is printed as one `wave-gate-start-runtime-seams-deferred` JSON line on stderr. The completion judges again at its commit, because the bytes may change in between.
- **The contract Wave's RED freeze.** A gap is refused with ADR-0109's sentence unless the file has an existing support module that a Task of a later Wave, not yet `completed`, lists in its file_list. Then the gap is deferred, and the contract records `runtimeSeamDeferral` with each file's seams and those owner Tasks (ADR-0140). Use this when the world that reaches the seams is written later: import a support module that exists now, such as a typed stub that throws until implemented, by a relative path inside the acceptance file's own directory. A static import of a module that does not exist yet is a collection error, which the RED freeze refuses.
- **The first GREEN judgement.** At the completion of the first Wave Gate where a covered Requirement of a contract that owes a deferral is due, the engine checks every seam strictly and refuses that completion while one is missing: `CT-n: its deferred runtime-seam check is due at this first GREEN judgement (ADR-0140); acceptance tests must run through the production path; …`. When none is missing, it drops the deferral.
- **A Contract Revision and the re-stamp after it.** Both are strict, except for a contract that still owes a deferral before its first GREEN judgement, which may defer again to a Task of a later Wave.

A contract frozen with every seam named is never read again by the engine; spec-check judges its harness at every Wave Gate. `helper contract-status` lists any deferral a contract owes.

### The Contract Task's review judges the contract surface

A Contract Task's Wave review is the last review before any dependent Task implements against the contract's types file. When the contract declares a types file (not `**Types file:** none`) and the Wave Gate runs the current reviewer protocol (schema 2), that review changes in two ways (ADR-0069):

- **Six reviewers, not five.** `architecture-tech-lead` (profile `focused-review`, Skill `deepen`) is appended after the base five, exactly as for a Task touching an owned family. The Wave does not complete until it settles. A Task that is both is issued six, not seven.
- **One more packet section.** The `type-design-analyzer` and `architecture-tech-lead` packets of that Task carry a `contract-surface` section: each contract's id, title, statement, types file, `<plan file>#CT-n` and bound exports, then what to judge (states the types can represent that the statement forbids, primitive obsession, module shape and seams, duplicate policy across the bound exports) and that a defect is cheapest before the freeze. The Task's other four packets, every other Task's packets and the spec-check packet are byte-identical to a graph without the contract.

Nothing else moves: slot and request ids of the base five are unchanged, findings follow the existing severity rules and the Refutation Panel, and a critical finding on the types file blocks the contract Wave like any other. Fixing it there is an ordinary Task Reopening; after the freeze it is a Contract Revision (next section).

**A run in flight across an engine upgrade.** A Review Run that was installed with five reviewers on such a Task, before the engine issued the sixth, keeps its five and its issued packets and settles as issued. The limits:

- A Contract Task whose review already finished (no Review Run left) inside a Wave Gate that is still open derives six reviewers on the next resume, because a finished review records no roster. The five-reviewer batch on disk no longer matches that roster. If the gate then blocks or re-issues requests for that Task, abandon the run and start a fresh Wave Gate; the Contract Task is then reviewed by all six.
- A Contract Task that also touches an owned family already had six reviewers, so its installed roster does not say whether its packets carried the section. Its in-flight run continues on the packets it was issued. A batch that has to be re-derived (a crash part-way through publication) is re-derived with the section and differs from the issued one. Recover the same way.

### A frozen acceptance test or contract types file is wrong

An Acceptance Contract's frozen paths (its types file and acceptance tests) change only through an operator Contract Revision. The decision is the operator's: an orchestrator hands over the exact patch and the command below, and runs neither itself. A subagent is refused: the [subagent authority guard](security-audit.md#the-subagent-authority-guard) blocks its `helper revise-contract` on Claude Code and on Pi. For the parent session it is an instruction, not a guard: the engine cannot tell the parent session from the operator, so do not take a recorded revision as proof that an operator decided it. `helper contract-status` counts each contract's revisions, and the State File keeps the reason and both digests of each. A Wave Gate that finds them changed blocks with `frozen acceptance drifted: CT-n '<path>' changed`; a claimant that finds a frozen test wrong sends a `contract-wrong` [Problem Report](#problem-reports) and stops.

Leave the frozen files as they are and give the helper a patch ([ADR-0215](adr/ADR-0215-a-contract-revision-can-apply-the-patch-it-records.md)). During a run the edit guard refuses the parent session every edit in the repository, so do not script around it. Copy the frozen file to a directory outside the repository, change the copy there, and make the patch:

```bash
diff -u --label a/tests/ledger.test.ts --label b/tests/ledger.test.ts \
  tests/ledger.test.ts /tmp/fix/ledger.test.ts > /tmp/fix/ct-1.patch
```

A patch of several files is their diffs one after the other. `git diff` output works too. Read the patch, then apply and record it:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper revise-contract \
  --contract CT-1 --reason "AS-003 asserted the wrong error variant" --apply /tmp/fix/ct-1.patch
```

The helper checks the patched bytes before it writes any of them. Under the TaskGraph lock it then judges the revision once more, writes the files, refreshes the skeletons and commits. The revision records the sha256 of the patch file. It refuses a patch, without writing, when:

- it changes a path the contract does not freeze, or creates, deletes, renames or copies a file, changes a mode, or is binary;
- it is not a unified diff whose headers name paths from the repository root, with Git's prefixes as in the example, or it changes one file twice;
- a hunk does not fit at the line it names. The helper does not search for another place: make the patch from the files as they are. Use plain `diff -u` or `git diff`: a hunk without context lines (`-U0`), or with fewer on one side (`git diff -W`), is taken to lie at that end of the file;
- a frozen file already reads as the patch leaves it. Either the patch was applied before, or the lines around the change repeat; in that case make it again with more context, for example `diff -U 10`;
- a frozen file of the contract holds neither its frozen bytes nor what this patch makes of them. Restore the frozen bytes first.

**Running the same command again** after it recorded the revision writes nothing. It answers `already recorded as revision N` and succeeds. That holds for the contract's latest revision while its files hold what it froze. The patch of an earlier revision is a new revision: a patch, its reverse and the patch again are three.

**When a step fails**, the helper puts back every file it wrote, skeletons included, and says so. A file someone changed in the meantime is left alone and named. So is a file that an earlier run had already patched, and a prepared file that could not be removed. When the revision turns out to be recorded all the same, nothing is put back.

**When the process dies** between the first write and the commit, the frozen files hold patched bytes and no revision is recorded. The next Wave Gate reports that as drift. Run the same command with the same patch again: it recognises the files that are already patched, writes the rest and records the revision. To give the revision up instead, restore the frozen bytes of each file that was already patched (from Git, or with `patch -R -p1` when every file of the patch was), and delete an untouched skeleton the run had already refreshed: the next spawn writes it again. A file named `.<name>.loom-skeleton-…` beside a frozen file is a leftover of that run: delete it.

**The plan needs no such edit.** Once the types file is frozen it replaces the plan's sketch of it, in every brief and every review ([ADR-0169](adr/ADR-0169-a-settled-types-file-replaces-the-plans-sketch-of-it.md)). An edit of the plan file makes the next Wave Gate review every Task again, so leave the plan as it is.

You can still edit the frozen files yourself, outside the harness, and run the command without `--apply`. The helper then stamps the files as they are. The checks below run after your edit in that case, so a refused revision leaves your changed files as drift.

With or without a patch, the helper refuses, without writing, when:

- the arguments are not `--contract CT-<n>`, a non-blank `--reason` of at most 512 characters and at most one `--apply <patch file>`;
- the contract is not in the TaskGraph, or the graph is not in the execute Phase;
- any Task is executing or a subagent is active;
- a Wave Gate is live — abandon it with `helper orchestration abandon` first; an abandoned tombstone is accepted and retired;
- the contract is still `awaiting-red`: its contract Task owns the files until its Wave Gate observes them red;
- the contract Wave has not completed;
- the last Wave has completed (`no-open-wave`): no gate is left to judge the new bytes, so correct the contract in a new run;
- a frozen path is missing or unreadable (the refusal names the read error, e.g. a symlink the no-follow read refuses), or the bytes did not change;
- a file the revision changes does not parse (`does-not-parse`), with the line and what the parser met. TypeScript, JavaScript and Java files are read; another language is not checked. A JavaScript file with type annotations passes, since Flow projects write them. The Java grammar can refuse what `javac` accepts (`import module`, a raw line separator in a string, a `\u` escape in a name); write that place another way;
- the revised acceptance files, read with their support modules, do not name every declared runtime seam (`runtime-seam-bypassed`). A contract that still owes a deferred seam check may defer again ([Runtime seams](#runtime-seams-when-the-engine-checks-them));
- the revised acceptance tests do not load, even over the stubs their types describe. The helper runs the `acceptanceRunner` over them in an isolated copy, first over the repository as it is, then with the engine's stubs of the revised types in place of the claimants' files, so a test may use what its claimants have yet to write. The refusal gives the runner's own words. When Loom cannot tell, for example because the project declares no `acceptanceRunner`, the revision is recorded with a notice: run the tests yourself. A type error that the runner strips away is not seen ([ADR-0185](adr/ADR-0185-a-contract-revision-records-only-tests-that-load.md));
- a frozen file changed while its tests were tried — run it again;
- the contracts changed between the helper's observation and its lock, so it never read a path the locked contract freezes (`observation-stale`) — retry.

On success, one locked write:

- sets the freeze to `revised` with the new digests and appends a numbered revision (reason, previous and new digests, revalidated Task ids, and `patchSha256` when a patch was applied) — the old bytes stay auditable;
- returns the current Wave's `implemented` claimants to `pending` with `revalidation_required`, keeping their proof and incrementing their review generation, exactly as a reopened Wave does — re-spawn them before starting the Wave Gate;
- retires the current Wave's review and suite authority (`active_wave_completion_suite`, review runs, the Wave's spec-check) and resets its `tests_passed` and `reviews_complete` — and its `impl_complete` too when any claimant was returned to revalidation.

The next Wave Gate judges the contract green against the new bytes and re-records its roster, which freezes it again.

**Claimants in completed Waves.** Those Waves stay closed, and their Tasks stay `completed`. What they settled is judged by the new bytes instead ([ADR-0197](adr/ADR-0197-a-revised-contract-judges-what-completed-waves-settled.md)):

- their acceptance tests are due, so the next gate runs them. A failure names each completed Task that claimed the test and the command that changes each of its files;
- the production files of each completed Task that claims the contract, or lists a file bound to it, must conform to the new types file, by the rules a settlement uses. While one does not, `start wave-gate` and the completion suite refuse with `code of completed Waves breaks a contract revised since`. The revision prints the same lines as soon as it is recorded.

Repair each named file in the current Wave with the printed command, usually `helper orchestration add-task --sealed-file '<path>' …`. The refusal ends when the file conforms; there is nothing to mark as done. Add that Task before you dispatch the Wave's other Tasks: until the code is repaired, the project's tests may fail for all of them.

**Types that hold a lifecycle's states.** Types can each be sound and still lose what a later transition needs. When a revision changed the types file and the plan declares an `LC-N`, the revision's output ends with the input of a contract review, and `helper orchestration status` repeats it under `contract-review-owed` ([ADR-0222](adr/ADR-0222-a-contract-review-compares-the-types-with-the-plans-lifecycles.md)). Pipe that input to `helper orchestration start standalone-review` before the next Wave Gate:

- the reviewers get the revised files and the plan's lifecycle blocks, as the plan's file stands when the review starts. The packet names the plan's digest, and says so when that is not the plan its design review accepted. Blocks longer than 40,000 characters together are named instead of shown, and read from the plan;
- a finding is repaired by a further revision, which owes a review of its own. A later revision of the tests alone neither owes one nor cancels one already owed;
- it blocks nothing. When the plan or the review records cannot be read, the line says that Loom cannot tell, with the reason. A heading that may hide a lifecycle, such as `## Lifecycle`, makes the plan unread, and the reason names it. The revision is recorded, and the input still starts a review;
- a review settles the revision only when it put the plan's lifecycles to its reviewers. One started while the plan was unread says so on stderr (`contract-review-lifecycles-unread`) and settles nothing: repair the plan and start another.

Under the revision's lock, before it records the revision, the helper also settles the contract's engine-written **Skeletons** (below). It re-resolves the contract's **Export Bindings** against the revised types file, then, for each recorded skeleton of the contract:

- an untouched one (its bytes still equal the digest the engine wrote, or the canonical bytes) is refreshed in place to the revised signatures, through the writer's digest-guarded replace, and re-recorded with origin `revision` — printed as `skeleton refreshed <path> from the revised types`;
- a modified one is left exactly as it is and flagged stale — printed as `skeleton <path>: stale against revised contract (modified, left as it is)`. Status and the brief show the flag; completion still enforces the revised aliases on it, so the implementer adapts it;
- a binding the revised types no longer resolve is printed as `skeleton binding problem: …; the next spawn's stage two blocks on it`.
- a write that could not remove its prepared file is printed as `skeleton note: <path>: the prepared name <.name> beside it could not be removed (…); delete it` — the settlement stands, delete the dot-file.

If the commit then fails, a revision with a patch puts the skeletons back with the frozen files. Without a patch the refreshed bytes stay, and the next spawn adopts them by content.

### Skeletons and contract stubs

A plan's `## File Structure` can bind each new implementation file to the exports it provides, as `**Export bindings:**` lines (`` - `path` — CT-n: name: Alias, … ``, one contract per file, and on a TypeScript binding no export name equal to an alias on its line — the `name-collides-with-alias` refusal (a Java binding may reuse an alias as a name, but no alias may be the file's own class name — `alias-collides-with-class`); see `references/executable-models.md`). Population stamps them into the TaskGraph (`export_bindings`), and the engine then writes, records and checks the files itself. Nothing here needs an operator action unless something is refused.

**Contract stubs at the contract Task's stop.** When the contract Task's agent stops, before the stop checks and before settlement, both stop shells (Claude Code's SubagentStop and Pi's) read the contract's not-yet-frozen types file and write a stub at every bound file of that contract, so the acceptance tests compile and fail by assertion. The contract Task never writes them, and validation refuses a bound path in its `file_list`. A binding that does not resolve writes no stub; it is reported as a stop note (`[loom] …`), never a block, and the contract Wave Gate then sees an uncollected acceptance file, which is no behavioral RED — fix the types file through the contract Task. Stubs are not frozen paths; in the Wave that owns their file they are ordinary skeletons with origin `contract-stub`.

**Skeletons at spawn.** When the spawn gate admits an implementation Task (Claude Code's `validate-task-execution`, Pi's spawn lifecycle — the same `registerTaskExecutionBatch`), it runs one step before any attempt baseline is captured:

1. **Stage two.** Every binding of the registering Tasks is resolved against its contract's types file, whose bytes must equal the freeze stamp. A missing alias, a non-function or generic alias, a Java holder of the wrong shape, an unfrozen contract or drifted bytes refuses the whole registration, every problem named, before a byte is written. Status reports the same problems as `skeleton-bindings-unresolved` in place of `spawn-wave-implementation`. When status itself cannot read a skeleton path or types file, it blocks nothing (registration reads them again and is the authority) but names the gap under the `skeletons-unobserved` reason beside the owed spawn.
2. **Write.** Registration writes each missing bound skeleton of the Task before the attempt starts, may refresh a skeleton that is still the engine's untouched bytes (one generated from an older types surface), and never modifies a file anyone has changed. Every write goes through the one no-clobber writer: repo-relative only, never a frozen path, no symlinked ancestor; a create never replaces an existing file, and a refresh replaces a file only while its bytes still equal the expected engine digest. Canonical bytes already on disk with no record (for example after a refused registration) are adopted as they are. This covers the first attempt, a retry whose skeleton was deleted and an infrastructure respawn alike.
3. **Record.** The engine-written digest (`engineSha256`) and the types digest are committed with the reservation (`skeletons`), with each path's outcome (`task.skeleton_outcomes`).

Because the bytes exist before the baselines, engine bytes are never the implementer's write. A file whose bytes equal the recorded engine digest never satisfies "changed", and never counts as an out-of-scope change of the contract Task.

**Canonical bytes follow the acceptance tests' quotes.** A TypeScript skeleton spells its import specifier the way the frozen acceptance tests import the types file (with or without `.js`), and delimits every string literal it writes (the specifier and each `unimplemented: <name>` message) with the quote that import uses, escaping as needed. A project formatted with single quotes therefore gets single-quoted skeletons, and its formatter check passes on them in the Wave completion suite. With no acceptance import of the types file the skeleton keeps double quotes. Java string literals are always double-quoted ([ADR-0138](adr/ADR-0138-a-typescript-skeleton-quotes-its-strings-as-the-acceptance-tests-do.md)).

**Canonical bytes follow the project formatter.** When a Biome configuration (`biome.json`, `biome.jsonc`) or a Prettier JSON configuration (`package.json`'s `prettier` key, `.prettierrc`, `.prettierrc.json`, `.prettierrc.json5`) sits at the repository root, a TypeScript skeleton is printed the way that formatter prints it. It takes the configured quote, which replaces the acceptance tests' quote. Indentation, semicolons, trailing commas and bracket spacing follow the configuration too. An import of several aliases that is wider than the line width gets one alias per line, and a declaration or throw that does not fit is broken where the formatter breaks it. The formatter check in the Wave completion suite therefore accepts untouched skeletons. Loom never runs the formatter: it reads the configuration and prints the bytes itself. A configuration it cannot reproduce exactly is declined, and the skeleton keeps the bytes above: an `extends`, an override that sets formatting, a YAML, TOML or code configuration, or an `.editorconfig` that supplies a width or indent option the configuration leaves unset ([ADR-0153](adr/ADR-0153-a-typescript-skeleton-is-laid-out-as-the-project-formatter-prints-it.md)).

**Bringing old skeletons to new canonical bytes.** When an engine update or a change to the formatter configuration changes the canonical bytes, skeletons an earlier engine wrote keep the old bytes until a Task that holds them registers. To rewrite them at once, run `helper orchestration refresh-skeletons` after `adopt-engine-revision`. It rewrites every recorded skeleton whose bytes still equal its record, when its types file is unchanged, and re-stamps the record with its origin kept. It never touches an edited skeleton. It holds a skeleton whose types file changed (a Contract Revision handles that one), and it holds a skeleton that is gone or whose binding no longer resolves. It refuses while a subagent is active, and while a Wave Gate run is live: abandon the run, refresh, then start a fresh gate. The [recovery reference](reference/recovery.md#rewriting-skeletons-after-an-engine-update) has the procedure.

**Skeleton outcomes.** Every non-test `file_list` path has exactly one outcome, the same in status and in the brief (`core/skeleton/outcomes.ts`):

| Outcome | Meaning |
|---|---|
| `skeleton written` | the engine wrote it (origin `spawn`, `contract-stub` or `revision`) and it is still untouched, or it is about to at spawn |
| `exists, not skeletonized` | the file already exists and is not an untouched engine skeleton; it is never modified |
| `contract has no types file, no skeletons` | the Task claims a `**Types file:** none` contract and the path is unbound |
| `no bound exports, no skeleton` | no binding names the path |
| `unsupported language, no skeleton` | bound, but neither TypeScript nor Java under a `src/main/java/` root |
| `absent, no skeleton owed` | a Distill Task's scope path that is bound and missing: a sibling deleted the file, and the engine writes no skeleton for a Distill Task |

**Status.** `helper orchestration status` (and `--json`, field `skeletons`) lists, per current-Wave Task and path, the outcome marked recorded (written at that Task's spawn) or projected (not spawned yet), every skeleton flagged `stale against revised contract`, and every stage-two problem.

**A file_list entry that is not a path.** Decompose and population refuse a glob or directory entry ([ADR-0142](adr/ADR-0142-a-file-list-entry-is-a-repository-path-never-a-glob.md)), but a TaskGraph populated earlier may hold one, and its Distill Task inherited it. A stored glob using a brace, star or question shape has no skeleton outcome and is never read from disk: registration, the declared-artifact snapshot (it snapshots as `missing`) and the distill snapshot skip it. Status lists it under `notPaths` (`--json`) and as `  - T159 scripts/*: not a repository path (a glob: star), not observed`; the brief's Frozen Signatures section lists it the same way. Neither blocks the dispatch. A new Distill Scope never takes one. A stored directory (trailing `/`) or bracket-class entry is still read literally, as it always was: lstat reads it as the directory or file it spells. An authored Task's `declared-artifact-changed` obligation still owes a stored glob a change it can never show, so remove it with `rescope-task --remove-file '<entry>'` before that Task settles.

**Completion.** For a Task binding or claiming a frozen contract, the `declared-artifact-changed` obligation fails `declared-artifact-contract-violated`, listing every violation, when a bound export is:

- `deleted` — not exported, or the file is missing;
- `renamed` — missing while another export carries its alias;
- `retyped` — not `export const name: Alias` (TypeScript) or `static final Alias name` (Java) with the alias imported from the types file;
- `still unimplemented` — its initializer still holds the exact string `unimplemented: <name>` (any other throw is fine);

or when a production file in the types file's language `shadows frozen ADT` (declares a type named like a **Frozen ADT** or one of its variants; in Java only at the frozen type's own place or as a top-level type, so a variant of the same name nested in another sealed parent is a different type, ADR-0136) or `re-lists frozen variants` (a local union or sealed hierarchy re-declaring two or more of them; the diagnostic names the `Extract<…>` remedy). The violations go into the semantic retry appendix. A read failure while judging is an `implementation-observation-unavailable` infrastructure failure: it never consumes a semantic attempt and never passes. Attested Tasks, test files, and Tasks waiving regression as `documentation-only` or `generated-artifact` owe nothing. Graphs populated before skeleton generation existed carry no bindings and run unchanged: their Tasks owe no conformance (`pre-g2-graph`).

**Stray prepared files.** Each skeleton write first writes a dot-file `.<file>.loom-skeleton-…` beside the target and removes it afterwards. When that removal fails, nothing is blocked: registration prints `[loom] skeleton note: …` on stderr and the contract stop adds a `note:` line to its stop note, both naming the dot-file. Delete it.

**Recovering.** A stage-two refusal means the plan and the frozen types disagree: add the missing signature to the types file through a Contract Revision (above), or correct the plan's bindings and re-populate. Never write or delete a skeleton by hand to get past it — a deleted skeleton is simply rewritten at the next spawn.

A binding the design cannot implement is a different case: the types resolve, but completion fails `declared-artifact-contract-violated` on the same export every attempt. An example is a `static final` constant bound for state built per instance. Re-population would reset every Task. Instead, correct that one binding of a pending Task in place with [`helper orchestration amend-export-binding`](reference/recovery.md#correcting-a-tasks-export-binding) (ADR-0105). `--drop` removes the export and `--rebind <newName>` renames it, keeping its frozen alias. The change is audited in `wave_plan_edits`.
- A dropped export owes no conformance.
- Dropping a binding's last export unbinds the file: its skeleton record and recorded outcomes go, and the engine's bytes stay as the Task's own code to replace (`exists, not skeletonized`).
- The brief's plan-agreement check replays the audit, so the brief still renders.
- The retry appendix lists the withdrawn violation as no longer owed instead of demanding it.
