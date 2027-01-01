---
description: "Run a coverage-accounted, evidence-backed security audit over a repository"
argument-hint: "[--out ../audit-run-1] [--repo .] [--profile quick|standard|deep] [--budget N] [--resume <run-dir>]"
allowed-tools: ["Bash", "Glob", "Grep", "Read", "Write", "Edit", "Task", "Agent"]
---

# Security Audit

**Arguments:** "$ARGUMENTS"

Read `${CLAUDE_PLUGIN_ROOT}/skills/security-audit/SKILL.md` completely, then
`${CLAUDE_PLUGIN_ROOT}/docs/security-audit.md` (Operations: the one operations
table, with every refusal). Run the audit through the registered
`security-audit` program in the order the skill gives. Every operation takes
`--out <run-dir>`; the run directory is the whole record.

`LOOM_DIR="${CLAUDE_PLUGIN_ROOT}"`, and an operation is
`bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper security-audit <operation> --out <run-dir> …`.
The commands the engine prints for the next step already name that CLI by its
absolute path: run them as printed.

This file adds only what the parent session does around the operations. It names
Agents as Claude Code does (`loom:<agent>`); under Pi, spawn the bare `<agent>`.

## Briefing a hunter

One hunter, one coverage unit. Never run more hunters at once than the parent
harness's Spawn Width: 20 under Claude Code, 8 under Pi
([ADR-0156](../docs/adr/ADR-0156-an-engine-issued-batch-is-sized-to-its-parent-harness.md)).
After `assign`, spawn `loom:security-hunter-agent` with a brief that carries:

- the unit as `ledger.json` records it: coverage id, the four refs, starting
  paths, the ordinary attack-class block, and the companion and excluded blocks;
- the owner id and wave `assign` printed, the absolute run directory, and the
  repository path;
- the absolute path of each lens file the unit names, as `start` printed it:
  `ATTACK-CLASSES.md` and the lens of each companion block. On `--resume`,
  `lenses.json` holds the same list under `rendered`;
- for a bounded local run, the unchanged output of
  `bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper security-audit nonce --out <run-dir> --artifact agents/<owner-id>/artifacts/<file>`
  (`assign` prints this line for the owner it minted). It names the sandbox
  script by absolute path, so the hunter runs it from the audited repository.
  Skip this on a host without `unshare`: the hunter then files leads only.

`submit` the hunter's final message unchanged.

## Running the coverage critic

When every hunter of the wave is submitted and before verification, spawn one
`loom:security-critic-agent`. Its brief is the unchanged output of
`critic-brief --out <run-dir>`, printed just before the spawn. It names the run
directory, the hunts to judge and an id the answer must state; the critic reads
`ledger.json`, `findings.json` and `run.json` itself. `merge-critic` refuses the
answer when a hunt was submitted or sent back after the brief was printed, so
submit nothing while the critic runs.

Pipe its JSON to `merge-critic`. If it lists `reassignIds` or
`resolvedPriorLeads`, wrap it with `reassignmentReasons` and `priorLeadOwners`
(doc, "Critic merge"). The critic's document has no field for a reassignment
reason, so write each one from the unit's ledger record. A `not_applicable` unit
it reassigns was never hunted, so its reason is optional; one you give is kept on
the unit beside the seeder's. Leave out an entry you have no reason for: a blank
one is refused.

`publish` needs the critic's answer about the coverage as it stands, so run the
critic even when every unit is settled. Never write that answer yourself.

- `stop: true`: go on to verification.
- `stop: false`: the merge plans each unit the critic sent back, and each cell it
  proposed that the ledger does not hold yet. If the budget still holds a
  hunter and another critic pass, assign them as the next wave and run the
  critic again after it: a hunt that settles makes the last answer outdated. If
  not, `defer` them, and the run publishes as `incomplete`. `quick` reserves a
  single critic, so its first pass is its last. A proposed cell the ledger already
  holds adds no `planned` unit. Unless that unit is `planned` or `deferred`, there is
  nothing to hunt or defer: only a new critic's answer or `waive-critic` clears it.
- A refused answer: print `critic-brief` again and spawn a fresh critic with it and
  the refusal. If only the ledger could not be written, the refusal says so: run
  the same `merge-critic` again with the same answer.
- No budget for a critic the run still needs: `waive-critic --cause <token>
  --reason <text>`. The run then publishes as `incomplete`, and its report prints
  the waiver, with the units named by the answer it replaced.

## Verifying

Run `status` and follow the doc's Verification steps: start the run it prints,
spawn each `loom:security-verifier-agent` request as
[`/review-pr` step 4](review-pr.md#4-execute-returned-actions) says (its
printed `task` passed whole, never retyped; a verifier retry is printed in full
even under Claude Code or Pi), `resume` until `done`, then `verify --from`. The
harness captures each verifier's answer; you do not submit it.

## Before stopping

- `defer` every unit the budget could not reach, with a reason. A deferred unit
  is a disclosed gap; a silent one is a coverage claim the run cannot support.
  A `blocked` unit blocks `publish` and cannot be deferred until a critic
  reassignment returns it to `planned`. A `not_applicable` unit no critic
  confirmed blocks it too: run the critic, or `defer --unit` it when the budget
  has no critic left.
- Run `status`. It lists what still blocks `publish`; a gap in the critic's answer
  needs a new answer or `waive-critic`. `runStatus` `incomplete` means the run
  disclosed what it did not cover. Report that, never "no critical findings".
- The audit never patches. `disposition` prints the `standalone-disposition`
  command; hand confirmed findings to `/review-and-fix` from there.
