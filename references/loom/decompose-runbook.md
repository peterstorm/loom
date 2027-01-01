# `/loom` Phase 4: Decompose Runbook

Read by the `/loom` orchestrator when it reaches Phase 4, before it spawns the decompose agent. `{LOOM_DIR}` and `{date_slug}` mean what `commands/loom.md` Setup defines. Run every command from the repository root (the worktree root for a worktree orchestration): the plan's relative `**Rule file:**` paths resolve against the process cwd.

## Spawn the decompose agent

Fill `{LOOM_DIR}/commands/templates/phase-decompose.md` with `{feature_description}`, and with `{spec_file_path}` and `{plan_file_path}` as absolute paths (the agent copies them into its output). Replace every occurrence, including those inside examples. Spawn `decompose-agent` with the result. Its reply is a single line of pure JSON: the task graph. Keep it verbatim as `$DECOMPOSE_OUTPUT`.

**The engine admits the reply when the agent stops** ([ADR-0129](../../docs/adr/ADR-0129-a-decomposition-is-admitted-only-when-every-obligation-is-answered.md)). The stop runs one admission over the reply and the repository, and names every defect at once:

- every field of every Task answered (`[]` or `""` for none) and no other field;
- each verification waiver agreeing with its paths' classes;
- the executable-model bindings;
- a reason in `late_contracts` for each contract two or more Waves build toward before a gate can require one of its tests ([ADR-0227](../../docs/adr/ADR-0227-a-contract-built-untested-for-two-waves-needs-a-reason.md));
- one ADR Task per plan `AD-N`, and the pipeline's codegen and node Tasks;
- the test that pins each declared file scheduled with it, or waived as a typed pair.

What happens next depends on the outcome:

- **Admitted:** the TaskGraph records the reply's digest as `decompose_capture`. Only that reply can be populated (4d); a hand-edited or hand-written graph is refused. You need no fix-up step.
- **Refused while the agent can still answer** (Claude Code, before its third attempt): the stop is blocked with a `## Refused decomposition` block and the same agent replies again. Keep its last reply.
- **Refused for good** (a Pi result, a handed-back agent, or the third attempt): the stop reports the block. Re-spawn `decompose-agent` with that block appended to the filled template **verbatim**; the spawn is refused without it while the run's plan is the one the refusal judged. When a defect is the plan's (see 4a's routing), loop back to Phase 3 instead: once the plan changes, the old refusal no longer binds the next spawn.
- **Capture failed** (the run's recorded plan or the repository could not be read, or the stop carried no agent id): nothing is recorded. Fix the cause and re-spawn. When the run records no plan, the payload's `plan_file` must name a readable plan; one that cannot be read is a defect of the reply, refused like any other.

The decompose agent's completion does not advance the phase. `current_phase` stays `decompose` until `populate-task-graph` (4d) installs the Tasks and moves it to `execute` in one write. If the agent returns no usable output, or the user rejects the plan at 4c, re-spawn it. If `/loom --status` reports `execute` with no Tasks, follow the recovery it prints.

## 4a. Check the output (optional)

The stop has already admitted or refused the reply, so this step is needed only to re-check a reply against the run as it is now (after a plan or test edit, say):

```bash
echo "$DECOMPOSE_OUTPUT" | bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper validate-task-graph --decompose-payload -
```

It runs the stop's own admission, read-only, against the run's TaskGraph: the same shape rules, plan bindings, plan obligations and repository observation, under the frozen manifest's test-file suffixes. On admission it prints the digest the stop captures (one line, 64 hex digits) and writes nothing; on refusal it names every defect. `populate-task-graph` (4d) runs the same admission again, so nothing can be skipped. `--fix` is refused with `--decompose-payload`: a decompose payload is never repaired. A plan with contracts also needs `.loom/verification-manifest.json` to carry a project check that writes a JUnit report before population.

**Routing refusals: read the error text.**

- Errors about the *task graph* (an omitted or unknown field, unknown agent, wave ordering, a waiver that disagrees with a path's class, an LC machine file "not in any task's file_list", a plan obligation with no Task, a declared file without its pinning test, or a judged path written in an earlier Wave than its judge) → **re-spawn decompose-agent** with the refusal's `## Refused decomposition` block appended verbatim. Decompose can fix these. A judged-path refusal that the plan's own phase order forces (the plan builds the judged code in one phase and measures it in a later one) is a plan problem: loop back to Phase 3 as below.
- Errors about the *plan or its artifacts* (missing `**Machine file:**` / `**Tier:**` / `**Rule file:**` lines, "Model declaration problem" / near-miss headings, AuthoredDag or rule file missing or malformed, the run's recorded plan unreadable) → decompose can never fix these; re-spawning it just loops. **Loop back to Phase 3** with the same mechanics as the plan-alignment loop-back:
  ```bash
  bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper set-phase --phase architecture --clear-artifact plan-alignment
  rm -f .claude/specs/{date_slug}/plan-alignment.md
  ```
  Re-spawn architecture-agent with the refusal's errors appended as additional context.

## 4b. Confirm Requirement trace ownership

The output declares `spec_trace_version: 2`, and every Task carries both `spec_contributions` (partial traceability) and `spec_anchors` (Requirement Completion Claims). If the decompose agent left out a likely Requirement, ask the helper for suggestions:

```bash
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper suggest-spec-anchors "task description" .claude/specs/{date_slug}/spec.md
```

It prints suggested anchors with confidence scores:

<!-- wire-example: none — abbreviated output of `helper suggest-spec-anchors`, which nothing parses back in -->
```json
[{"anchor":"FR-003","score":0.85,"text":"System MUST validate email format"},...]
```

Assign partial work to `spec_contributions`, and each Requirement to `spec_anchors` only on its culminating Task and Wave. The validator refuses overlap, duplicate entries, more than one completion Wave, a Requirement with no completion owner, and a Contribution after completion.

Once Tasks are populated, correct a wrong Completion Claim or Contribution with `helper amend-spec-trace` (`docs/reference/recovery.md`, "Amending a v2 Requirement trace"), never by re-running `populate-task-graph --force`.

## 4c. User approval

Present the plan summary: spec path, plan path, the task breakdown with agents, the wave schedule, each `late_contracts` entry with its reason, and that a GitHub Issue will be created. Ask: "Proceed with this plan?"

## 4d. Create the artifacts

**Verification manifest first.** Completion authority is the operator's and must be in place before Tasks are populated. If the project needs whole-program commands beyond Loom's reserved full-tier lint, build the schema from `docs/workflows.md` in an unguarded temporary file and install it through the validating helper:

<!-- wire-example: verification-manifest -->
```bash
cat > /tmp/loom-verification-manifest.json <<'JSON'
{
  "schemaVersion": 1,
  "kind": "loom-verification-manifest",
  "checks": []
}
JSON
bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper write-verification-manifest < /tmp/loom-verification-manifest.json
```

- The empty `checks` array configures **no project verification**. It is not a passing test, build or typecheck setup. Replace it with the operator-approved fixed executable and argument arrays. Never copy a model-authored shell string into the manifest.
- Every `required-file` report path must be Git-ignored before install (add `.loom/completion-reports/` to `.gitignore`). The helper refuses otherwise and names the paths: a report the stop checks write during a Task's attempt would be judged as that Task's out-of-scope write.
- Keep an existing operator manifest; do not replace it with this example.
- Direct Bash, Edit and Write access to `.loom/verification-manifest.json` is blocked once the State File is active. The helper is the only way to install it. It installs only while the TaskGraph that `init-state` created is still empty.
- **An affected runner when any Task requires new tests.** Population refuses a roster in which a Task owes red-then-green (new tests required) under a manifest with no schema-2 `affectedRunner`: only engine runs of that runner prove I6. Run `bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper suggest-affected-runner` for the runner the repository's own test setup points to, show it to the user, and include it in the manifest you install. Any runner that writes a JUnit or Vitest/Jest JSON report works.
- An installed manifest that differs only in formatting is accepted unchanged. When the plan needs a different manifest (a schema-2 `affectedRunner` for an owned invariant, say), get the user's approval and re-run the helper with `--replace`; without the flag it refuses and names the flag. Never ask the user to copy a file over the protected path.
- The manifest is immutable once Tasks are populated, `--replace` included ([ADR-0065](../../docs/adr/ADR-0065-manifest-helper-compares-authority-and-replaces-before-population.md)). With no manifest installed, population freezes the engine default, which holds only the reserved checks.

**A. GitHub Issue:**

```bash
gh issue create --title "Plan: {title}" --body "$(cat .claude/plans/{date_slug}.md)"
```

**B. State File:** populate `.claude/state/active_task_graph.json` with the Tasks through the helper:

```bash
echo "$DECOMPOSE_OUTPUT" | bun --cwd=/ {LOOM_DIR}/engine/src/cli.ts helper populate-task-graph --issue ISSUE_NUMBER --repo OWNER/REPO
```

It refuses a payload whose digest is not the admitted `decompose_capture`, refuses `--fix`, runs the stop's admission again, freezes the verification manifest, installs the Tasks and Waves with `github_issue`, `spec_file`, `plan_file` and `current_wave: 1`, and moves `current_phase` from `decompose` to `execute` in the same write. It refuses any phase other than `decompose` (first population) or `execute` (re-population). Relay the Project Verification Coverage it reports: `configured` with its check ids, or `not-configured` (`engine-default` or `empty-operator-manifest`).

Re-population in execute installs only the same captured reply (after a plan edit, say). A different graph needs a new decompose-agent stop, which captures only while the run is in `decompose`.

On first population the helper asks the plan design gate of the plan bytes it read: it refuses while `plan_design_review` is `required` or `accepted` for other bytes, exactly as the decompose spawn does. Re-population in execute is not gated.

The helper leaves the State File read-only (mode 444). Do not run `chmod` yourself; the state guard blocks it.

## 4e. Context checkpoint

Every planning artifact is now on disk, and execution does not need the planning conversation. Suggest:

> "Planning complete. All artifacts on disk. Run `/clear` to shed planning context before execution, or continue in current context."

If the user runs `/clear`, the SessionStart hook restores the execution context; continue from Phase 5. Otherwise go on to Phase 5 directly.
