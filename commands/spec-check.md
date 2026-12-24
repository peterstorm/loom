---
name: spec-check
version: "2.0.0"
description: "This skill should be used when the user asks to 'check spec alignment', 'verify requirements coverage', 'detect drift', 'spec audit', or automatically at wave gates. Verifies implementation aligns with specification - different from code review which checks quality."
argument-hint: "[scope or instructions]"
---

# Spec-Check - Drift Detection

Read-only verification that implementation aligns with specification. Mechanically extracts requirements, forces one verdict per Requirement Completion Claim, and detects coverage gaps and scope creep.

**Arguments:** "$ARGUMENTS"

**Not what this does:** Check code quality, style, security (that's code-reviewer's job).

---

## Process

Every "Run:" below is a command to execute with Bash, Grep or Read. Gather evidence with tool calls; never assess from memory.

### Which path you are on — decide ONCE, here

Two execution paths exist, and every step below depends on which one you are on. Decide now and carry it through; do not re-decide per step.

| | **Projected** | **Unprojected** |
|---|---|---|
| When | `LOOM_CONTEXT_PATH` is set AND the `requirement-coverage` section does **not** say `UNAVAILABLE` | `LOOM_CONTEXT_PATH` is absent (standalone), OR the section says `UNAVAILABLE` |
| Requirement checklist | the projection's rows | grep the spec for the claimed identifiers |
| Requirement text | the projection's `Requirement` column | read it from the spec at `specFile` |
| Acceptance scenarios | claimed `AS-NNN` rows plus the projection's unclaimed-scenario list | grep the spec for `Given … When … Then` |
| Out-of-Scope list | the projection's typed `OOS-NNN` entries | grep the spec's Out of Scope section |
| Glossary | the projection's typed terms | grep the spec's Appendix table |
| Who settles a row | `Decided by: engine` rows are settled | nothing is settled; you assess everything |

**On the Unprojected path you MUST say so in the summary**, and state why (no registered packet, or the projection's stated `UNAVAILABLE` reason). An unprojected run is an absence of structural evidence, never a pass: registered settlement fails closed until projection authority is restored. A separately authorized manual `store-spec-check` override remains available and must carry its explicit override reason.

### Step 1: Load artifacts and freeze scope authority

**Registered Wave Gate (your task carries `LOOM_CONTEXT_SECTION_COMMAND`): Run this decoder.** It reads the immutable packet only, through the engine's digest-verifying section reader. On this path the packet is the only scope authority: do not read `active_task_graph.json` or the packet file itself. Substitute the exact `LOOM_CONTEXT_SECTION_COMMAND` value from your task for `<LOOM_CONTEXT_SECTION_COMMAND>`.

```bash
<LOOM_CONTEXT_SECTION_COMMAND> --section wave-review-authority | bun -e '
const authority = JSON.parse(await Bun.stdin.text());
if (authority.subject?.role !== "spec-check-invoker" || !Array.isArray(authority.specCheckScope)) {
  throw new Error("immutable packet lacks registered spec-check scope authority");
}
console.log(JSON.stringify({specFile: authority.specFile, wave: authority.wave, tasks: authority.specCheckScope}, null, 2));
'
```

Save the exact `specFile`, `wave`, and `tasks` values. Each Task contains `completionAnchors`, `contributions`, `declaredFiles`, and `modifiedFiles`. This roster is immutable authority even if the live graph changes later. `contributions` are traceability only and never enter completion scope.

**Then read the Requirement Coverage Projection from the same packet.** The engine has already joined the Spec Index against this exact roster; Steps 2, 4, 5, 6 and 7 consume that projection instead of re-deriving it.

```bash
<LOOM_CONTEXT_SECTION_COMMAND> --section requirement-coverage
```

A non-zero exit (missing section, unreadable packet, digest mismatch) means the projection is unavailable: take the Unprojected path above.

The projection is engine-derived authority, not advice, and it states its own rules in its header — those rules win over anything restated here. Two facts travel per row and must not be confused:

- **`Decided by`** — `engine` means the row is settled (the rule for settled rows is below). `agent` means an assessment is still owed **regardless of severity**.
- **`Severity`** — how bad the structural fact is. A `MEDIUM` (drifted) or `CRITICAL` (altered hash) row can still be `Decided by: agent`; severity never excuses you from reading the code.

This is the one rule for settled rows, and every later step relies on it: copy them verbatim and never overturn or soften one. The projection decided them from structure, so reading files cannot change them. If you believe a settled row is wrong, the defect is in the engine's join or in the graph; say so as a note in the summary.

Copy every line from the projection's “Required settled CRITICAL footer lines” section verbatim into your footer, and do not fall below the count its last line states. Capture enforces Finding identity as well as the count floor; findings of your own may be added.

If it renders `UNAVAILABLE` you are on the **Unprojected** path: nothing is settled, and the projection carries no Requirement text, no scenario roster, no exclusion list and no glossary.

**Then read which types files have replaced the plan's text.**

```bash
<LOOM_CONTEXT_SECTION_COMMAND> --section settled-types
```

The section names files that are right wherever the plan describes a type, field, variant or signature differently. Read such a file instead of the plan's sketch, and never report code for following it. A packet without the section means no types file has settled yet; that is not an error.

**Standalone `/spec-check` only (`LOOM_CONTEXT_PATH` is absent): Run the live-graph fallback ONCE:**

```bash
GRAPH_SNAPSHOT=$(mktemp) && trap 'rm -f "$GRAPH_SNAPSHOT"' EXIT &&
cp .claude/state/active_task_graph.json "$GRAPH_SNAPSHOT" &&
SPEC=$(jq -r '.spec_file | select(type == "string" and length > 0) // empty' "$GRAPH_SNAPSHOT") &&
LEGACY_SPEC_FALLBACK=false &&
if [ -z "$SPEC" ]; then
  SPEC=$(ls -t .claude/specs/*/spec.md | head -1)
  LEGACY_SPEC_FALLBACK=true
fi &&
jq --arg specFile "$SPEC" --argjson legacySpecFallback "$LEGACY_SPEC_FALLBACK" '
  .current_wave as $wave |
  {
    specFile: $specFile,
    legacySpecFallback: $legacySpecFallback,
    wave: $wave,
    tasks: [.tasks[] | select(.wave == $wave) | {
      id,
      description,
      completionAnchors: (.spec_anchors // []),
      contributions: (.spec_contributions // []),
      declaredFiles: (.file_list // []),
      modifiedFiles: (.files_modified // [])
    }]
  }
' "$GRAPH_SNAPSHOT"
```

Save the exact `specFile`, `wave`, and `tasks` from this one output. The TaskGraph's `spec_file` is authoritative; the newest-Spec mtime heuristic is used only when legacy state records no usable path, and `legacySpecFallback: true` must be disclosed in the summary. **The standalone path has no engine-derived projection**—there is no registered packet to carry one—so it performs the model-read assessment for every claim. Say so rather than implying structural verdicts were available.

### Step 2: Take the Requirement checklist

**Projected:** the projection's rows are the checklist — one row per Requirement Completion Claim in the frozen roster, already joined against the Spec Index. Do not grep the spec for identifiers and do not re-count: the row set is engine-derived and complete by construction.

Carry each row forward with both of its facts:

```
<task> | <anchor> | <decided by> | <severity> | SETTLED-or-PENDING
```

`Decided by: engine` → **SETTLED**, goes straight to Step 4's output. `Decided by: agent` → **PENDING** your assessment, whatever its severity.

**Unprojected:** build the checklist by grepping the spec for every identifier named by `completionAnchors`. A Completion Claim absent from the spec is a critical trace-contract failure, not an item to skip. Every row is PENDING.

### Step 3: Get changed files (deterministic)

**Registered Wave Gate:** the changed files are the union of every frozen Task's `modifiedFiles` and `declaredFiles` from Step 1, and each Task's `declaredFiles` assigns files to Tasks. Do not run Git or query mutable task fields: the packet already froze this list.

**Standalone `/spec-check`: Run:**
```bash
git diff --name-only origin/main...HEAD
```

`declaredFiles` was normalized from the live graph in Step 1.

### Step 4: Coverage check — per-Requirement verdicts

**SETTLED rows (`Decided by: engine`).** Emit each as its projected detail dictates:

| Projected detail | Emit | Severity |
|---|---|---|
| names no entry in the Spec Index | `<anchor>: FAIL — names no entry in the Spec Index` | CRITICAL |
| claims completion of an excluded item | `<anchor>: FAIL — claims completion of an explicitly excluded item` | CRITICAL |
| the Task declared no artifacts | `<anchor>: FAIL — the Task declared no artifacts` | CRITICAL |
| the Task modified no files | `<anchor>: FAIL — the Task modified no files` | CRITICAL |

**PENDING rows (`Decided by: agent`) — assess.** This includes rows already carrying a severity: a `MEDIUM` drifted row and a `CRITICAL` altered-hash row are both still yours to assess, and the drifted one most of all, because its Requirement text moved after the claim was made.

1. **Read the Requirement text.** On the Projected path the row's `Requirement` column carries it. On the Unprojected path, read it from the spec at `specFile`.
2. **Read the relevant source file(s)** — use the changed files list and the Task's `declaredFiles`/`modifiedFiles`. Use Read tool.
3. **Assess**: Does the code satisfy the Requirement as written *now*?
4. **Emit verdict**: `<anchor>: PASS` or `<anchor>: FAIL — <specific reason>`, and for a drifted or altered-hash row also emit the projection's severity line beside it.

**Rules:**
- Emit exactly one verdict line per checklist row, settled and pending together. The projection's row count is the expected total.
- "Soft compliance" is not PASS. If the spec says "MUST do X" and the code does not do X, it is FAIL.
- An unimplemented MUST/SHALL requirement is CRITICAL, SHOULD is HIGH, MAY is MEDIUM.

**Then emit both unclaimed lists from the projection** — Functional Requirements and Acceptance Scenarios — each entry as CRITICAL: a Requirement or Scenario whose completion has no planned owner at any Wave. Requirement Contributions are deliberately not completion ownership; if a listed item has contributing work planned, say so beside the finding rather than dropping it.

**If the projection carries "Requirements completed in earlier Waves whose text changed since they passed", report each entry as a MEDIUM finding, verbatim.** An earlier Wave verified that Requirement, but since then its text changed, it stopped being completable, or the hash recording what was verified was altered (corrupt authority, not a rewrite). The section is advisory and never blocks the current Wave: the current Wave did not do that work, and the finding is never a CRITICAL footer line. The section is absent when nothing drifted.

### Step 5: Acceptance scenario coverage

Acceptance Scenarios are canonical `AS-NNN` entries in the Spec Index—a Task claims one exactly as it claims an `FR-NNN`. Step 4 decides implementation satisfaction; this step independently proves test linkage for **both** claimed and unclaimed scenarios.

**Projected — build the scenario roster from every `AS-NNN` claim row plus the projection's "Acceptance Scenarios whose completion no Task claims" section.** Preserve which source each identifier came from, then grep the changed test files for every identifier:

```bash
grep -rn "AS-001" --include=*.test.ts --include=*.spec.ts --include=*Test.java .
```

The convention is `it('AS-001: …')`, or `@DisplayName("AS-001: …")` in JUnit. An identifier in a test name is a structural link, not prose matching. The implementation brief lists the names each Task owes for the scenarios it claims, so a missing name is a real gap, not an unknown convention.

1. **Emit verdict**: `AS-NNN: COVERED — <test file>` or `AS-NNN: NOT COVERED — <reason>`.
2. When the grep finds a name, **Read the test** to confirm it exercises the scenario rather than merely naming it.
3. For a claimed scenario with no real test link, emit the HIGH/MEDIUM/LOW finding defined below. Claimed means implemented in Step 4; it never means tested.

If the unclaimed section says every scenario is claimed, Step 5 still checks every claimed `AS-NNN` row. It is empty only when the projection contains neither claimed AS rows nor unclaimed scenarios.

Every identifier in the unclaimed-scenario roster already has its settled `CRITICAL:` line from Step 4. Coverage is an additional fact reported beside it.

**Production path.** The plan says which seams a contract declares; for the types behind them, a file named in `settled-types` (Step 1) replaces the plan's text. When the plan declares `**Runtime seams:**` for a contract, Read its acceptance tests, the support modules they import from their own test directory (a shared world builder, ADR-0109), and any benchmark of the same route, and confirm each drives the route through those seams, not around them (a test that calls the DAG or handler directly while production wraps it in a host). A harness whose path differs from the declared production path is a HIGH finding naming the route, the seam and the harness, even when its tests pass: the fugue-dags handoff that failed every live request passed a test that skipped the host's checkpoint encoding (ADR-0088). A contract whose seam check was deferred to a later Wave's world (ADR-0140; `helper contract-status` lists the seams and owner Tasks) may drive a stub world until that Wave. That is not a finding before the owner's Wave. From the owner's Wave on, judge the world as you would any harness.

**Unprojected:** grep the spec for `Given .* When .* Then` lines and assess each, as before.

**Severity for a scenario that IS claimed by a Task but has no test** (these carry no Step 4 CRITICAL, so this is their only severity):
- Happy path not tested = HIGH
- Error path not tested = MEDIUM
- Edge case not tested = LOW

### Step 6: Terminology check

**Projected:** the projection carries the typed glossary — term and definition, parsed, not grepped. Do not re-extract the table.

**Unprojected:** grep the spec for the Glossary/Appendix table and extract the terms yourself. The projection carries no glossary on this path, and skipping the step because it "should have" is exactly how the terminology check goes dark.

**Run (both paths):** extract from the spec's Dependencies section — note specific technology names (e.g., "Voyage AI", "Haiku", "FTS5"). This section is not part of the Spec Index, so it always needs a read.

For each glossary term and technology name, grep the changed source files for that term AND common variants. Flag mismatches where the spec uses one name but the code uses another.

Severity: MEDIUM for terminology drift.

### Step 7: Scope creep check

**Projected:** the projection carries the typed exclusion list as canonical `OOS-NNN` entries. Do not grep for the section.

**Unprojected:** grep the spec's "Out of Scope" section and extract the exclusion list yourself. Where the section has no canonical identifiers, quote the exclusion text instead of naming an id you do not have.

Review the changed files list from step 3. For each new exported function/class/command not traceable to an in-scope Completion Claim:
- If it matches an `OOS-NNN` entry = CRITICAL, and **name the identifier** (`OOS-003`), not a paraphrase of the section text
- If it's a helper/utility supporting an in-scope Requirement = OK (not scope creep)
- If it's a new feature with no Spec requirement = HIGH

A Task that *claimed* an `OOS-NNN` as completed was already settled CRITICAL in Step 4; this step is about code that drifted into an exclusion without claiming it.

---

## Output Format

### Per-Requirement Verdicts (MANDATORY)

`Decided by` is the projection's own column, so a reader can tell a structural refutation from an assessment without re-running anything.

```
## Requirement Coverage — Wave {N}

| Anchor | Description | Task | Decided by | Verdict |
|----|-------------|------|--------|---------|
| FR-001 | System MUST extract memories... | T15 | agent | PASS |
| FR-004 | System MUST track cursor... | T15 | agent | PASS |
| FR-039 | System MUST prefix query... | T17 | agent | FAIL — buildQueryEmbeddingText returns raw query |
| FR-041 | System MUST retry on 429... | T17 | agent | PASS — MEDIUM: spec text drifted since the claim; reassessed against the current wording |
| FR-042 | System MUST rotate keys... | T18 | engine | FAIL — the Task modified no files |
| OOS-002 | Symbol-level indexing | T19 | engine | FAIL — claims completion of an explicitly excluded item |
| FR-050 | System MUST cap batches... | — | engine | FAIL — no Task in the graph claims its completion |
| AS-004 | Given a stale cursor, When... | — | engine | FAIL — no Task in the graph claims its completion |
...

Total: {X}/{Y} PASS ({Z} FAIL) — {S} settled by the engine, {A} assessed.
Settled CRITICAL floor: {F}. Reported CRITICAL: {R}.
```

On the Unprojected path every row reads `agent`, and the summary says why no structural verdicts were available.

### Per-Scenario Verdicts

```
## Acceptance Scenarios — Wave {N}

| Scenario | Verdict |
|----------|---------|
| AS-001: Given session with decisions, When ends, Then extracted | COVERED — engine/tests/extract.test.ts |
| AS-003: Given indexed function, When search prose, Then code returned | NOT COVERED |
...
```

### Findings Summary

```
## Findings

### CRITICAL ({count})
1. **Coverage Gap:** FR-039 — query embedding metadata prefix not implemented
   - Spec: "System MUST prefix query embeddings with metadata"
   - Code: buildQueryEmbeddingText returns raw query
   - Task: T17

### HIGH ({count})
...

### MEDIUM ({count})
...

### Summary

| Severity | Count |
|----------|-------|
| CRITICAL | N |
| HIGH | N |
| MEDIUM | N |
| LOW | N |

**Verdict:** PASSED | BLOCKED
```

### Machine-readable footer (required; parsed by hooks)

The SubagentStop hook parses these exact patterns from the transcript. Emit them exactly as shown, with no markdown formatting, indentation or code fence around them.

```
SPEC_CHECK_WAVE: {N}

CRITICAL: {Requirement id} {one-line description of critical finding}
CRITICAL: {Requirement id} {another critical finding}
HIGH: {one-line description of high finding}
MEDIUM: {one-line description of medium finding}

SPEC_CHECK_CRITICAL_COUNT: {N}
SPEC_CHECK_HIGH_COUNT: {N}
SPEC_CHECK_MEDIUM_COUNT: {N}
SPEC_CHECK_VERDICT: PASSED | BLOCKED
```

- Each `CRITICAL:`, `HIGH:` and `MEDIUM:` line starts at column 0 and holds one finding with no line break.
- Every `CRITICAL:` line names the Requirement it is about first: `CRITICAL: FR-039 query embeddings lack the metadata prefix`. Emit each engine-settled line exactly as the projection gives it. A `CRITICAL:` line you add yourself must begin with an `FR-`, `AS-` or `OOS-` id of the Spec Index; one that names no Requirement fails evidence capture (ADR-0131). A blocking concern you cannot tie to a Requirement is a HIGH.
- `SPEC_CHECK_CRITICAL_COUNT`, `SPEC_CHECK_HIGH_COUNT` and `SPEC_CHECK_MEDIUM_COUNT` equal the number of `CRITICAL:`, `HIGH:` and `MEDIUM:` lines.
- `SPEC_CHECK_CRITICAL_COUNT`, `SPEC_CHECK_HIGH_COUNT`, `SPEC_CHECK_MEDIUM_COUNT` and `SPEC_CHECK_VERDICT` are all required, also when the counts are zero. A missing marker fails evidence capture; it is never read as zero.
- Each `HIGH:` line reaches the operator at the Wave Gate's advisory pause as its own advisory, which the operator decides (deferred to a later Task, dismissed, or fixed until a later spec-check stops reporting it) before the Wave can be approved. Write it so it can be decided on its own.
- The footer comes after the human-readable report, as the last output.

---

## Severity Definitions

| Severity | Meaning | Blocks Wave? |
|----------|---------|--------------|
| CRITICAL | MUST requirement unimplemented, explicit out-of-scope violation | Yes |
| HIGH | SHOULD requirement gap, happy-path scenario untested | No (advisory) |
| MEDIUM | Terminology drift, MAY gaps, error-path untested | No (advisory) |
| LOW | Minor inconsistencies, edge-case untested | No (informational) |

---

## Constraints

- Read-only: never modify code or the spec. Report issues; do not fix them.
- The spec is the source of truth: code aligns to the spec, not the reverse.
- A CRITICAL blocks the Wave.
