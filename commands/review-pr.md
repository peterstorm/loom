---
description: "Adjudicated multi-Agent review of an exact repository scope"
argument-hint: "[code|errors|tests|types|comments|architecture|simplify|all] [--files file1,file2] [--dry-run]"
allowed-tools: ["Bash", "Read", "Task", "Agent", "subagent"]
---

# Review PR

Run a registered Standalone Review Program. The engine owns scope derivation,
reviewer, model and Skill selection, Context Packets, request authority,
transcript capture, retries, aggregation, refutation of critical Findings and
publication of the result. You spawn what it returns and report what it
published. This workflow never changes the feature TaskGraph.

**Arguments:** "$ARGUMENTS"

Do not use this command to review one Wave Task. `/wave-gate` owns per-Task
review and Wave-wide adjudication.

## 1. Resolve Loom

```bash
LOOM_DIR="${CLAUDE_PLUGIN_ROOT}"
test -f "$LOOM_DIR/engine/src/cli.ts" || exit 1
```

Claude Code expands the token; Pi receives an absolute rendered path; Loom's Antigravity CLI (`agy`) plugin generator expands it into the installed `SKILL.md` from the checkout path. Never
infer the package from the working directory or another harness installation.

## 2. Parse the arguments

One review kind per run; omit it for `all`:

- `code`, `errors`, `tests`, `types`, `comments`
- `simplify` — the `code-simplifier` reviewer. Under `all` the engine adds it
  when the scope changes source or test files.
- `architecture` — the `architecture-tech-lead` reviewer. Joins for
  `architecture` and `all`, and for any other kind when the scope has >500
  additions, >10 files or new structure.
- `all` (default)

`--files` is a comma-separated explicit scope. Without it the engine freezes
the sorted union of branch-committed, staged, unstaged tracked and untracked
non-ignored paths. That union excludes Loom run and state evidence, and the
Orchestration Records under `.claude/specs`, `.claude/plans` and the retro tree
([ADR-0135](../docs/adr/ADR-0135-a-derived-review-scope-leaves-out-orchestration-records.md)).
To review a spec or plan, name it with `--files`. An empty scope is a hard
stop; when only records changed, the refusal names them. When records are left
out of a scope that still holds code, `start` names them on stderr
(`standalone-review-records-left-out`). `--dry-run` is recorded in the review authority; it does not weaken
review or adjudication.

## 3. Start one fresh run

The runs root must exist; the engine never creates it. `start` creates the Run
Directory itself, so `--run` only has to name a fresh direct child of the runs
root, as a bare run id or a full path. `mktemp -d` is a convenient way to pick
an unused name:

```bash
RUNS_ROOT=".claude/reviews/standalone-review-runs"
mkdir -p "$RUNS_ROOT"
RUN_DIR="$(mktemp -d "$RUNS_ROOT/run.XXXXXXXXXX")"
```

Pass only the parsed arguments:

<!-- wire-example: standalone-review-start -->
```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration start standalone-review \
  --runs-root "$RUNS_ROOT" \
  --run "$RUN_DIR" <<'JSON'
{"kind":"all","files":null,"dryRun":false}
JSON
```

For explicit files, `files` is a non-empty JSON string array. Never hand-build
scope metadata, reviewer rosters, model lookups, transcript slots, findings,
verdict manifests or panel events.

`start` refuses a scope that is too large for a reviewer to read in full,
before any reviewer runs:

- each reviewer packet's frozen source must fit the 16 MiB Context Packet
  bound;
- the scope's frozen diff must fit one reviewer's 240,000-unit read budget.
  Every reviewer is obliged to page the whole frozen diff, and the engine
  refuses and retries a result with unread pages
  ([ADR-0022](../docs/adr/ADR-0022-engine-observed-standalone-read-coverage.md)).

When `start` refuses the branch's change for size, let the engine cut it with
`bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper branch-review`. It prints the start
input of each part, cut to bring files together with those they import
([ADR-0217](../docs/adr/ADR-0217-parts-of-a-split-review-are-cut-along-imports.md)).
Start each in a fresh run of its own, with its `files` unchanged; when the user
asked for one kind of review, put that in `kind`. Choose `files` by hand only for a scope
that is not the branch's change, at most about 230 KB of `git diff` for each run,
and keep files that use each other together.

## 4. Execute returned actions

Execute only the one typed action `start` or `resume` returns:

- `spawn-batch` — spawn every request as given: its Agent
  (`loom:<authority.role>` under Claude Code, the bare `<authority.role>` under
  Pi and Antigravity CLI), its model (under Antigravity CLI, `request.agy.Model`
  or `helper model-profiles agent --agent "<authority.role>"`) and its cwd, with its printed `task` as the whole prompt,
  exactly as printed. This is the one statement of how an
  issued request is spawned; every other protocol document links here.

  Under a Claude Code, Pi, or Antigravity CLI (`agy`) parent a request's `task` is one line naming it:

  <!-- wire-example: review-request-marker -->
  ```text
  LOOM_REVIEW_REQUEST: request:f6e01837ae9a6d0c9314dd9f2b7d5b26d820ad4fcd3d99f78ccae0611e5cbdbf
  ```

  The id is opaque, and its form depends on the program that issued it (a
  standalone reviewer's is `request:<64 hex>`, a Wave reviewer's
  `wave-request:<32 hex>:<attempt>`); pass it as printed. The spawn boundary
  recomposes the issued text (required Skill, Context Packet reference,
  `LOOM_REQUEST_ID` and all) from the run that issued it, before any gate or
  the child reads it.

  `task` is the full issued text instead under any other parent, and under
  Claude Code, Pi, or Antigravity CLI for a retry whose diagnostic the spawn boundary cannot
  re-read: a Wave spec-check retry or a security-verifier retry. Pass that text
  whole, the same way.

  Never retype, rebuild, shorten or add to a request's text, in either form:
  the engine authors it from protected state
  ([ADR-0119](../docs/adr/ADR-0119-an-issued-request-is-spawned-once-and-may-travel-as-its-marker.md)).
  A marker that cannot expand (malformed, issued by no run bound to this
  session, already spawned, or spawned as another Agent) blocks the spawn and
  names why.

  Send the batch as its printed `spawnChunks`: each chunk in one message (one
  native subagent call under Pi, or parallel `invoke_subagent` calls under Antigravity CLI), in order, the next only after every spawn of
  the previous one returned, and resume only after the last. The engine sizes
  each chunk to the parent harness's `spawnWidth`, 20 under Claude Code and 8
  under Pi and Antigravity CLI
  ([ADR-0156](../docs/adr/ADR-0156-an-engine-issued-batch-is-sized-to-its-parent-harness.md)),
  so a chunk never exceeds what the harness runs at once. Never change, drop,
  duplicate or reorder a request.
- `blocked` — stop and report the complete diagnostic. When it has a `restart`,
  a reviewer or verifier used up both attempts, and that command asks those slots
  again in the same run, with any request still unanswered, and no accepted
  answer again
  ([ADR-0204](../docs/adr/ADR-0204-an-exhausted-standalone-review-is-restarted-in-its-own-run.md)).
  Give the user the command and the reasons for the refusals, and run it only
  when they say so.
- `done` — report the result (step 5). When it carries `unansweredFindings`
  (reported by a refused attempt, not matched to its accepted retry), report
  each one the result does not already state in other words as unconfirmed,
  name the transcript to read where `open.kind` is `unread` or
  `open.unreadable` is above zero, and for `kind: "not-read"` say that it
  could not be checked, and why.

Any action may carry `treeChanges`
([ADR-0181](../docs/adr/ADR-0181-what-changed-while-a-batch-was-out-is-named.md)):
files of the repository that changed after the requests in `whileOut` were sent
out. Those agents only read, so look at each file. Undo one that nobody meant to
change, and never commit it; when it may be the user's own work, ask. Tell the
user what you found. With `kind: "not-compared"` the engine cannot tell: report
its reason, and compare `git status` before and after the batch yourself.

After a complete batch:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration resume \
  --runs-root "$RUNS_ROOT" \
  --run "$RUN_DIR"
```

Resume until `done` or `blocked`; resume is idempotent. The harness writes each
reviewer's final bytes into the engine's slot. Never copy Agent output into
files yourself.

Reviewers return one JSON payload; the engine admits or retries it. A
malformed payload is failed evidence, never a Finding. Surviving criticals
block.

This command only reports advisories. If you go on to triage them, publish the
decisions with `standalone-disposition` (see the
[review-and-fix skill, Phase 2](../skills/review-and-fix/SKILL.md#phase-2--plan)).
Do not publish anything just because the review finished.

## 5. Report only canonical results

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration inspect \
  --runs-root "$RUNS_ROOT" --run "$RUN_DIR"
```

Inspection re-proves the run's authority and reads the published `result.json`
at the Run Directory root. Relay its counts and Finding details; never compute
tallies of your own or write a summary artifact. Report:

- the exact frozen scope and the reviewer roster;
- surviving critical Findings;
- advisory Findings;
- refuted critical Findings, with lenses, votes and reasoning;
- evidence and retry diagnostics, if any;
- the Run Directory and the result path.

Do not fold refuted Findings into "fixed" or hide them. A blocked or incomplete
run is not a review result: a missing roster member, malformed attempt-2 output
or a publication failure is blocked evidence, not partial success.

## Successor reviews

A successor review is never automatic, and there is no slash flag for one. If
the user asks for one, follow
[standalone review: explicit successor review](../docs/standalone-review.md#explicit-successor-review).

## Examples

```text
/review-pr
/review-pr code
/review-pr tests
/review-pr architecture
/review-pr comments --files README.md,docs/architecture.md
/review-pr all --dry-run
```
