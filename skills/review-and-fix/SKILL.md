---
name: review-and-fix
version: "9.3.0"
description: "Review a PR, adjudicate critical findings, remediate, validate, and install an exact verified Git index."
---

# Review and Fix

Workflow: registered standalone review → engine-owned refutation → plan and
publication of the advisory decisions → remediation → validation → verified
index installation → commit and push → Fix Review of the fix itself.

## Arguments

```text
/review-and-fix [code|errors|tests|types|comments|architecture|simplify|all]
  [--files file1,file2] [--no-push] [--dry-run] [--commit-msg "..."]
```

`all` is the default. Resolve `LOOM_DIR` once from the active plugin package:

```bash
LOOM_DIR="${CLAUDE_PLUGIN_ROOT}"
test -f "$LOOM_DIR/engine/src/cli.ts" || exit 1
```

## Invariants

- The orchestration façade owns scope derivation, reviewer, model and Skill
  selection, request authority, transcript capture, retries, aggregation,
  adjudication, publication, path audit, temporary-index staging, verification
  and installation.
- Execute only the `spawn-batch`, `await-user`, `blocked` or `done` action a
  command returns.
- Never hand-build findings, verdicts, manifests, transcript files, Git
  pathspecs, Run artifacts or protected-state mutations.
- Refuted criticals are reported and never fixed. Every surviving critical ID
  is copied exactly once from the canonical `result.json` into a disposition;
  you never mint a replacement Finding ID.
- Advisory dispositions are your policy: accepted, deferred or dismissed.
  Publish the complete ordered inventory as soon as you have decided, even if
  no fix follows. A correction is a fresh revision; published history is never
  edited. An advisory never goes into a critical repair group.
- What you declare (grouping, root cause, invariant, siblings, Historical RED)
  is `DECLARED`; only the checks the engine runs are observed. Call the outcome
  `repair-checked`, never closed, proven or resolved.
- Validation must pass before remediation installation. Never force-push.
- A freshly installed or updated Pi package needs `/reload` or a restart
  before these commands can mutate anything. Never unset runtime admission
  variables to force a CLI through an older loaded extension.

## Phase 1 — Registered standalone review

Every program below takes a runs root and a fresh run id. The runs root must
exist; the engine never creates it. `start` creates that Run Directory; `--run`
takes the bare run id or the full path of that direct child of the runs root.

<!-- wire-example: standalone-review-start -->
```bash
mkdir -p ".claude/reviews/review-and-fix-runs"
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration start standalone-review \
  --runs-root ".claude/reviews/review-and-fix-runs" \
  --run "<fresh-review-run-id>" <<'JSON'
{"kind":"all","files":null,"dryRun":false}
JSON
```

For `--files`, `files` is a non-empty JSON string array. When `start` refuses the
branch's change for size, ask `helper branch-review` for its parts and review each in its own run, as
[`/review-pr` step 3](../../commands/review-pr.md#3-start-one-fresh-run)
describes. Never treat a part you did not review as covered.

Spawn the exact returned batch as
[`/review-pr` step 4](../../commands/review-pr.md#4-execute-returned-actions)
says: each request's printed `task` is its whole prompt, passed exactly as
printed and never retyped. Send one entry of its `spawnChunks` per message
(one subagent call on Pi), in order, each after the previous one returned.

Claude Code, Pi, and Antigravity CLI (`agy`) capture each reviewer's final
bytes themselves. On another harness, hand them to the engine with
`helper orchestration submit`
([standalone review: read coverage](../../docs/standalone-review.md#read-coverage)).
Then resume until `done`:

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration resume \
  --runs-root ".claude/reviews/review-and-fix-runs" \
  --run "<same-review-run-id>"
```

Reviewers return one JSON payload; the engine admits or retries it. A
malformed payload is failed evidence, never a Finding. Surviving criticals
block. The engine routes any critical through its Refutation Panel and
publishes `result.json`. Read remediation inputs only from that result:

- `surviving_critical_findings` — every one must be accounted for
- `advisory_findings` — yours to triage
- `refuted_critical_findings` — report, never fix

The `done` action may also carry `unansweredFindings`: what a refused attempt
reported and the engine could not match to that attempt's accepted retry. One may
be a Finding of the result in other words, so compare them first; the rest are
in no count and no panel judged them. Check each of those against the code
yourself, reading the named transcript under the Run Directory where
`open.kind` is `unread` or `unreadable` is above zero. With `kind: "not-read"`,
report its reason and read the refused attempts' transcripts. Tell the user what
you found, and never call the review clean while one is unchecked.
One that holds is fixed like any defect you find: name it in the plan's text,
not as a Finding of the result.

An action may also carry `treeChanges`: files that changed while its reviewers
were out. Settle each one as `/review-pr` step 4 says before you edit or stage
anything, so that a file a reviewer left never enters the fix.

Take counts and Finding details from the engine's inspection, never from
arithmetic of your own:

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration inspect \
  --runs-root ".claude/reviews/review-and-fix-runs" \
  --run "<same-review-run-id>"
```

A successor review is never automatic. If the user asks for one, follow
[standalone review: explicit successor review](../../docs/standalone-review.md#explicit-successor-review).

### Later Fix Rounds: convergence

Each run of this workflow on a branch is one Fix Round. When the branch already
has a completed review from an earlier round, read the engine's convergence
report before triage. Name every round's review run, oldest first and this one
last; each earlier round's plan records its review Run Directory:

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration inspect \
  --runs-root ".claude/reviews/review-and-fix-runs" --convergence \
  --round "<first-review-run-id>" --round "<earlier-review-run-id>" ... --round "<this-review-run-id>"
```

Name Fix Reviews among the rounds too. Relay its `summary`. Its `advisoryDefault`
sets this round's advisory policy (Phase 2). When the
`criticalAttribution.selfInflicted` of this round, the last row, is not zero, say
that the fixes wrote those lines, and look at them before repairing again. When `recommendation.kind`
is `stop-noise-floor`, say so with its numbers and do not start another round
unless the user asks for one. `stop-fix-reviewed` means the last fix was read and
no critical survives
([standalone review: Fix Round convergence](../../docs/standalone-review.md#fix-round-convergence)).

The previous round's policy publication, recorded in its plan, is what this
round's disposition names in `round.previous` (Phase 2). The engine then
records the whole chain and the same report in the published disposition, and
enforces its advisory default there.

## Phase 2 — Plan

Every surviving critical Finding is mandatory to account for. Copy it exactly
once using its canonical `result.json` ID unchanged:

- `repaired` names one separately identified Declared Repair Group;
- `unresolved` gives a non-empty reason and blocks installation;
- `out-of-scope` gives a non-empty reason and blocks installation.

A repair group has a unique group ID, a non-empty set of those original Finding
IDs, one `DECLARED` root cause, one `DECLARED` invariant, mandatory sibling
accounting, and at least one selected fixed check. It does not merge or replace
Findings. Repeated sibling paths within one group are invalid. Distinct groups
may reuse one sibling path when the statuses are compatible; reasons remain
group-local declarations. Any unresolved/out-of-scope sibling blocks.

Independently disposition every advisory as `accepted`, `deferred`, or
`dismissed`. By default, make this choice autonomously from the evidence,
correctness impact, risk, and reviewed scope; do not ask the operator to choose advisory IDs. Accept an advisory when its claim is sound and a complete
in-scope fix is practical. Defer or dismiss only with a concrete evidence-based
reason. An explicit user instruction about a specific advisory overrides this
default. Never add an advisory or refuted critical to `defectFamily`.

In every later Fix Round the convergence report gives `advisoryDefault:
"deferred"`, also while a critical survives: repair the critical and nothing
else. There, every advisory is `deferred` by default, its reason citing the report. Accept one only when the user explicitly says to; the evidence alone no
longer suffices. Quote the user's words in that entry's `instruction`. The
engine refuses to publish an accepted advisory with a `null` instruction in
such a round, and it cannot see the conversation, so never write an instruction
the user did not give. List the deferred advisories in the plan, or in the report
when no fix follows and no plan is written, and offer to file them as one
issue. A first round keeps the default above (`triage-on-merit`).

### A repair needs an enrolled check or runner

A `repaired` critical verifies its fix using `.loom/verification-manifest.json`.
When the manifest declares `affectedRunner` (and optionally `acceptanceRunner`),
prefer targeting the repair's regression test files directly with
`{"files": ["tests/repair-regression.test.ts"], "historicalRed": ...}` in
`defectFamily.groups[].checks`: the engine runs the operator-frozen runner over
those test files without editing `.loom/verification-manifest.json` or adding
permanent `scope: "wave"` checks. You can also select a fixed manifest `checkId`
(such as `project:verify` or `project:tests`).

Look for `.loom/verification-manifest.json` as soon as one critical is `repaired`,
not in Phase 4. When the repository has none, install one made from its own test
runner, as part of this fix:

```bash
git check-ignore -q .loom/completion-reports/tests.xml || printf '\n.loom/completion-reports/\n' >> .gitignore
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper suggest-verification-manifest > /tmp/loom-verification-manifest.json &&
  bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper write-verification-manifest < /tmp/loom-verification-manifest.json
```

- It enrols the whole suite as `project:tests` and the `affectedRunner` used
  both for targeted `files` repair checks and by the Change Gate: without
  `affectedRunner`, the gate runs no test, no mutant and no fix proof.
- Name `.loom/verification-manifest.json`, and `.gitignore` when you changed
  it, in `supportPaths` and in the plan. Tell the user in the report that their
  project has one from now on, and which command it runs.
- When no runner is detected, or the suite needs other arguments, write the
  manifest by hand and install it with the same helper
  ([verification: enrolling a critical-repair check](../../docs/verification.md#enrolling-a-critical-repair-check)).
  Keep a manifest that exists; adding a check to it needs `--replace` and the
  user's approval.
- A missing manifest is never a reason to skip Phase 4. Only when the project
  has no automated test to enrol, stop and ask the user whether to commit the
  repair without the registered remediation.

### Publish the advisory decisions

Before stopping or implementing, get the engine's exact source and complete
ordered advisory inventory:

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration inspect \
  --runs-root ".claude/reviews/review-and-fix-runs" \
  --run "<same-review-run-id>" --lineage
```

Copy `source` unchanged into both source fields. Copy every
`advisoryInventory[].origin` in order, including retired and resolved
advisories, into `record.entries` with your decision and reason. Do not use
bare Finding IDs, compute origin hashes or infer an entry from prose.

Every entry carries `instruction`: the user's own words when the decision
carries out an explicit user instruction about that advisory, quoted, otherwise
`null`. `round` is `{"kind":"first"}` in the first Fix Round on the branch. The
engine refuses that when it has an earlier round on record, and names it. In a
later round it is
`{"kind":"later","previous":<publication>}`, where
`<publication>` is the previous round's `outcome.publication` (`locator`,
`runId`, `dispositionDigest`) from its plan. Run that `start` from the
repository root: the engine reads the earlier rounds with Git there. Never
declare `convergence`; the engine adds it.

<!-- wire-example: standalone-disposition-start -->
```json
{
  "source": {"locator":"/absolute/review-root/run.review","runId":"run.review","resultDigest":"<exact-result-sha256>"},
  "record": {
    "schemaVersion": 2,
    "source": {"locator":"/absolute/review-root/run.review","runId":"run.review","resultDigest":"<exact-result-sha256>"},
    "provenance": "DECLARED",
    "revision": {"kind":"initial"},
    "round": {"kind":"first"},
    "entries": [{"origin":"<exact-inspection-origin>","decision":"accepted","reason":"Concrete evidence-based reason.","instruction":null}]
  },
  "previous": null
}
```

`entries` covers the whole inventory; `[]` is legal only for an empty one.

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration start standalone-disposition \
  --runs-root ".claude/reviews/review-and-fix-runs" \
  --run "<fresh-policy-run-id>" < /path/to/declared-policy.json
```

Read `done.outcome.kind: standalone-disposition-published`, `publication`,
`record` and `receipt`. `record.convergence` holds the rounds and the report the
engine recorded. The engine publishes `artifacts/disposition.json`;
never write it yourself. The program spawns no Agents and asks no question. An
exact repeat is idempotent, and if it is interrupted, `resume` finishes it
without re-triage. A record with no receipt is not published. To correct a
published decision, or to import one recorded before this program existed, use
the revision shapes in
[standalone review: immediate advisory publication](../../docs/standalone-review.md#immediate-advisory-publication).

If no code or documentation fix remains, report the published decisions and
stop. Zero surviving criticals need no remediation check, but a remediation
start still requires `defectFamily: {"kind":"not-required"}`.

Write `.claude/plans/YYYY-MM-DD-pr-remediation.md` containing the branch, exact
scope, review Run Directory, every surviving-critical disposition, every
Declared Repair Group with its sibling dispositions, selected check ID and
Historical RED declaration, every advisory disposition and reason, the accepted
advisory fixes, the refuted-finding audit, the policy publication reference and
the validation commands. Keep what you declare distinct from what the engine
will observe. `--dry-run` stops here: the review, adjudication and publication
happen, but nothing is implemented, installed or committed.

## Phase 3 — Implement and validate

Read `rules/architecture.md` and the relevant language rules. Apply only
criticals dispositioned `repaired` and accepted advisories; never repair a
refuted Finding. Run typecheck, build and the relevant tests, and iterate to a
real fix. These runs are yours, not remediation evidence: the registered
remediation freshly runs each selected check itself. Stop without staging or
committing if validation cannot pass.

Then run the Change Gate over the fix, from the repository, after the last edit
(the plan included). Add `--fix` when a critical is `repaired`: a changed test
must then fail without the repair.

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper change-check --base HEAD
```

It can outlast one Bash call, so run it in the background. Exit 0 passed, 2
failed, 1 could not decide. Phase 4 refuses to start without its receipt for
exactly these bytes, so any later edit needs another run. Fix what it names: a
surviving mutant wants a test that kills it. Only when a step cannot be settled,
except it in Phase 4
([the Change Gate receipt](../../docs/standalone-review.md#remediation-and-git-safety)).

## Phase 4 — Registered remediation

Name a fresh remediation run id. The source review run remains immutable
authority, and `sourceRun` names it the same way `--run` does — bare run id or a
full path resolved against `sourceRunsRoot`. The start input contains exactly
`sourceRunsRoot`, `sourceRun`, `supportPaths`, and `defectFamily`, and
optionally `changeGateExceptions`: `[{"step":"mutation","reason":"…"}]`. An
exception covers a Change Gate step that was undecided, or a failed `mutation`
or `fix-proof`, never a failed lint, typecheck or affected test. Naming a step
that passed or was not owed is refused, so add one only after the gate ran. Give
the concrete reason, and list every exception in the plan and the report.

For a source with zero surviving criticals:

<!-- wire-example: remediation-start -->
```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration start remediation \
  --runs-root ".claude/reviews/review-and-fix-runs" \
  --run "<fresh-remediation-run-id>" <<'JSON'
{
  "sourceRunsRoot": ".claude/reviews/review-and-fix-runs",
  "sourceRun": "<review-run-id>",
  "supportPaths": ["<plan-or-accepted-advisory-path-not-in-reviewed-scope>"],
  "defectFamily": { "kind": "not-required" }
}
JSON
```

For critical repairs, copy real Finding IDs and target regression test files
through the manifest's operator-frozen runner (`files`) — no manifest edit
needed — or select a manifest `checkId` (do not reuse these placeholders
literally):

<!-- wire-example: remediation-start -->
```json
{
  "sourceRunsRoot": ".claude/reviews/review-and-fix-runs",
  "sourceRun": "run.source-review",
  "supportPaths": ["tests/repair-regression.test.ts"],
  "defectFamily": {
    "kind": "declared-defect-family-accounting",
    "provenance": "DECLARED",
    "dispositions": [
      {
        "findingId": "code-reviewer-1",
        "status": "repaired",
        "repairGroupId": "group.repair-predicate"
      }
    ],
    "groups": [
      {
        "kind": "declared-repair-group",
        "provenance": "DECLARED",
        "repairGroupId": "group.repair-predicate",
        "findingIds": ["code-reviewer-1"],
        "rootCause": {
          "provenance": "DECLARED",
          "statement": "The predicate returned the vulnerable constant."
        },
        "invariant": {
          "provenance": "DECLARED",
          "statement": "The repaired predicate returns the intended value."
        },
        "siblings": {
          "kind": "none-declared",
          "provenance": "DECLARED",
          "reason": "No sibling implementation paths were identified."
        },
        "checks": [
          {
            "files": ["tests/repair-regression.test.ts"],
            "historicalRed": {
              "kind": "historical-red",
              "provenance": "DECLARED",
              "statement": "The assertion fails against the reviewed vulnerable behavior.",
              "reference": null
            }
          }
        ]
      }
    ]
  }
}
```

Every path the remediation touches that is NOT inside the frozen review scope —
the plan file or a regression pin added for a fix — must be named in
`supportPaths` **at start**. The registered input is immutable, so a run cannot
authorize a path its own start input never named. If one was omitted, start a
**fresh** remediation run whose start input adds the path to `supportPaths`.

`start` checks the source, the accounting, the selected checks and the
candidate **before** creating the Run Directory. An invalid source, input,
declaration, manifest or check configuration is a start error and creates no
run. Once registration exists, a returned `blocked` action is durable run
evidence. Never delete it to retry. Recovery depends on the cause:

- **unrelated staged/dirty work** — remove it, then start a **fresh** run;
  removal changes the registered candidate, so the old run cannot be reused;
- **unauthorized remediation path** — start a **fresh** run whose input includes
  that `supportPath`. The blocked run stays in place as evidence.
- **failed/missing/malformed/zero-test check or candidate drift after
  registration** — correct the cause and start a fresh run; a failed check or
  changed candidate cannot reuse prior evidence;
- **unfinished schema-v1 remediation run** — start a fresh schema-v2 run. Completed v1 runs
  remain read-only with `historical-unknown` assessment, returning the old
  receipt without reinstalling or minting current installation authority.
- **missing/malformed completed-v2 checkpoint audit arrays** — retain the
  explicit `remediation checkpoint audit paths are missing or malformed`
  diagnostic; do not replace missing facts with empty arrays or edit evidence.
- **index installed but checkpoint recording failed** — preserve the actual
  installation receipt and installed-index diagnostic. Do not claim rollback,
  nothing-installed, or hand-repair/reinstall from the interrupted checkpoint.

All-unresolved accounting is represented without fake groups or checks:

<!-- wire-example: defect-family-accounting -->
```json
{
  "kind": "declared-defect-family-accounting",
  "provenance": "DECLARED",
  "dispositions": [
    {
      "findingId": "code-reviewer-1",
      "status": "unresolved",
      "reason": "The repair has not been implemented."
    }
  ],
  "groups": []
}
```

For a source whose exact critical set is represented above, this is valid
accounting and intentionally blocked during preflight, so no remediation Run
Directory is created. Do not convert the unresolved Finding into a fake repaired
group merely to pass preflight.

When a fresh run supersedes a blocked one, say so in the retired run rather
than only in this session, so the next operator reading the runs root can tell
which of the two is live:

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration abandon \
  --runs-root ".claude/reviews/review-and-fix-runs" \
  --run "<blocked-run-id>" --superseded-by "<fresh-run-id>" \
  --reason "<why it was replaced>"
```

`helper orchestration inspect --runs-root <root> --run <run-id>` reads any
run's program, state, per-slot capture, and rejection diagnostics in one
command — use it instead of hand-reading `checkpoint.json` and `events/`.

Resume until `done`. For a critical repair, every authorized check — whether an
enrolled manifest `checkId` (which must declare `report.kind = "required-file"`)
or an operator-frozen runner invoked over declared `files` — must itself write
its report anew on every run; the engine deletes the old report before launch,
so touching an existing file cannot pass. This reset works on Linux and macOS.
A report path it cannot reset safely fails before launch with
`required report reset failed before launch`. The engine then requires a normal
exit, more than zero executed tests, zero failures, and an unchanged candidate.
Several groups may select the same check ID, or declare `files` owned by the
same runner; each runs once (with declared `files` unioned per owning runner).
Enrollment, runner-over-files checks, and the report limits are in
[verification: enrolling a critical-repair check](../../docs/verification.md#enrolling-a-critical-repair-check).

The engine audits the dirty paths, stages them in a temporary index and
installs the verified index. Do not stage anything yourself, and never pass
command authority, process outcomes, report bytes, events or receipts through
the remediation input.

Read success from the returned action's `outcome.installation` (the actual Git
receipt) and `outcome.defectFamilyAssessment` (`repair-checked` or
`not-required`). Commit the installed index and push unless `--no-push`. A push
failure leaves the valid local commit intact; report it with its SHA.

## Phase 5 — Review the fix

A fix is new code that nobody has read. After the commit, ask the engine whether
the branch is reviewed as it stands:

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper branch-review
```

- **Exit 0**: every changed file was read as it is now, and no critical is left
  unanswered. Go on to the report.
- **Exit 2, a Fix Review is owed**: the answer prints the whole start input, with
  `kind: "fix"` and the reviews it answers in `since`. Start it unchanged, in a
  fresh run, and drive it to `done` as in Phase 1:

  ```bash
  bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration start standalone-review \
    --runs-root ".claude/reviews/review-and-fix-runs" \
    --run "<fresh-fix-review-run-id>" <<'JSON'
  <the printed input>
  JSON
  ```

  It reads what changed since the reviewed head and the files the answered
  criticals are in, with two reviewers, and asks for criticals alone. Then ask
  again.
- **Exit 2, a full review is owed**: no earlier review can vouch for the rest of
  the change, or a Fix Review cannot start, and the answer says why. Run Phase 1 again with the
  printed input. When the answer prints several, the change is too large for one
  review: start each unchanged, in a fresh run of its own.
- **Exit 2, no review can read a file**: make the change to it smaller or take it
  out of the branch. Otherwise the branch stays unreviewed: tell the user which
  file and why, and leave the decision to merge to them.
- **Exit 2, criticals stand**: repair them. A critical a Fix Review found starts
  the next Fix Round, from Phase 2: its `round` is `later`, naming the previous
  policy publication.
- **Exit 1**: the engine could not tell. Report its message; never read it as
  reviewed.

Repeat until exit 0. Do not report the pull request as done, and do not merge
it, before that. When a second Fix Review in a row still finds a critical, stop
and tell the user: the repairs are breaking things, and the approach needs a
decision. Uncommitted work counts as changed, so ask after the commit. With
`--no-push` this phase still runs.

If a review ends with `branch-review-not-recorded` on stderr, the ledger could
not keep it. Remove the cause and `resume` that run: it records the review then
([standalone review: the Fix Review](../../docs/standalone-review.md#the-fix-review)).

## Phase 6 — Report

Relay the inspection's counts; never count inherited history as newly emitted.
Report every original critical Finding ID with its disposition, the Declared
Repair Groups, any blockers, every advisory disposition and reason with its
publication reference, the Change Gate's answer per step with every declared
exception, every refuted Finding with the panel's reasoning, the
review, policy and remediation Run Directories, the plan, changed files,
validation evidence, the last `helper branch-review` answer with each Fix Review
run and what it found, the Defect-Family Assessment, the installation receipt,
the commit SHA, branch and push status. In a later Fix Round, include the
convergence `summary` and its recommendation. Say `repair-checked`, not closed,
proven or resolved.
