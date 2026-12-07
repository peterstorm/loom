# ADR-0131: Advisory and spec decisions are typed records that close only on what they name

## Status
Accepted (2026-12-07). Applies loom#336's principle (no free text where a typed reference to a known entity is
possible; an obligation closes only on an admitted answer) to advisory dispositions, spec-check findings and
security-audit deferrals. Closes loom#330 (A1, A6, A7, D7), loom#249 and loom#319. Amends ADR-0090.

## Context
ADR-0090 recorded the operator's decision on each Wave Gate advisory as `{decision, reason, target, anchor}` on the
TaskGraph. The determinism audit (loom#336) and two retros found that most of that record is free text the engine
cannot check:

- **A `fixed` decision closed the obligation by itself (A1).** Approval counted a `fixed` record as a decision, so a
  gate approved while the advisory was still unfixed and still active.
- **A deferral target was prose (loom#249).** `"target":"T28"`, `"Wave 6 codec follow-up"` and `"EventId catalogue
  Task"` were all accepted, phantom Tasks included. Nothing rendered a deferral into the target Task's brief, so
  orchestrators kept the ledger in their own memory and passed each item by hand as `--note`; one run ended with 274
  deferrals surviving only inside the archived graph.
- **A dismissal lapsed whenever its file changed (loom#319).** The anchor was the digest of the advisory's whole file.
  On a contract types file that changed in every fix round, a dismissal never held: the advisory went back to its
  reviewers, came back `still_present`, and new reviewers re-raised the same point under new ids, because no reviewer
  was told it had been decided or why.
- **Spec-check HIGH and MEDIUM findings were stored and never decided (A6).** MEDIUM had no count marker, so a
  dropped MEDIUM line was undetectable, and HIGH findings never reached the advisory decision.
- **A spec-check `CRITICAL:` line could name nothing (A7).** The settled floor matched lines by string; an Agent's own
  CRITICAL line was free text tied to no Requirement.
- **A security-audit deferral's reason was prose only (D7).** When no deferred unit's prose happened to be an upstream
  token, the run's incomplete reason was inferred as `validation_budget_exhausted`, so a fabricated reason could stand.

## Options Considered

1. **A reviewer-protocol bump for decided Findings** (a reviewer answers a decided prior with "decision stands" or
   "defeated because …"). Deferred: loom#336 schedules the protocol bump with A4/A10 (loom#331) as a decision item.
   It is compatible with this ADR: the decided section below is the information that answer would be given.
2. **Validate the free text** (match a target against Task ids, keep whole-file anchors). Rejected: a string that
   happens to name a Task still has no engine meaning, and the anchor would still lapse on any edit.
3. **One typed record, typed references, and closure only on what the record names.** Chosen.

## Decision

### The disposition record, version 2
`advisory_dispositions` gains a version 2 record. Version 1 records still load and keep their exact bytes:

```
{schemaVersion: 2, wave, advisory, decision, reason, target, anchor}
advisory: {kind: "finding", taskId, findingId} | {kind: "spec-check-high", claim}
target:   null | {kind: "task", taskId} | {kind: "after-run"}
anchor:   null | {kind: "lines", file, lineCount, digest} | {kind: "file", file, digest} | {kind: "task", digest}
```

- `fixed` carries neither target nor anchor. `dismissed` carries no target. `deferred` always carries a target.
- A finding advisory that is dismissed or deferred carries an anchor; a spec-check HIGH carries none, because it is
  never reissued to a reviewer.
- One constructor (`advisoryDisposition`) builds a record for the operation and for the State File parser.

### `fixed` closes nothing (A1)
`fixed` records intent. Approval refuses while an advisory is still active with a standing `fixed` decision: a
reviewer must judge it resolved, which removes it from the Task's active Findings (or, for a spec-check HIGH, a later
spec-check must stop reporting it). Otherwise the operator records it `deferred` or `dismissed`. A Task reopened to fix
its `fixed` advisories gets them in its brief, so the fix no longer depends on a hand-written `--note`.

### A deferral names a pending Task of a later Wave, or `after-run` (loom#249)
On the wire, `target` is a Task id (`"T17"`) or the literal `"after-run"`, and it is required for a deferral. The
operation refuses a Task that does not exist, is not `pending`, or is not in a later Wave than the active one. A
target in a later Wave keeps the active Wave's set of inbound deferrals fixed while its gate is live. A legacy
advisory claim (`legacy-advisory-<n>`, a Task that predates stored Findings) can only be deferred `after-run`: it has
no stored Finding, so no Task's brief, reviewers or decision could be routed it.

A deferral then reaches its target three ways:

- **The target Task's brief** lists the advisories deferred to it (source, file and line, claim, reason) under
  `{deferred_advisories}`.
- **The target Task's reviewers** read them in the decided-advisories section below, as advisories to confirm resolved
  or raise again.
- **The target Wave's advisory decision** issues each inbound deferral. Its gate pauses on them, and approval refuses
  until each has a standing decision recorded in that Wave: `dismissed` (naming what resolved it) or `deferred` again.
  `fixed` is refused for an inbound deferral, because its source Task is never reviewed again.

`withdraw-task` refuses a Task that a standing deferral targets until the deferral is decided again. No operation can
currently produce that state (an added Task is never a valid target while its Wave is live, and a target is pending in a
later Wave), so the refusal is the guard for any future path that could.
`complete-orchestration` writes the standing `after-run` deferrals, and any version 1 deferrals, to
`deferred_advisories-<issue>-<stamp>.md` beside the archived graph, grouped by target, before it retires the graph.

### A dismissal holds while the Finding's lines hold (loom#319)
The anchor of a finding advisory is the narrowest region that identifies it:

- `lines`: the Finding's line and two lines either side in its file, located anywhere in that file, so an edit
  elsewhere and a shift of the region keep it. Taken only when that window occurs exactly once in the file: a window
  that recurs (blank or punctuation-only lines, repeated boilerplate) would keep holding after the region itself
  changed;
- `file`: the whole file, when the Finding names a file but no line within it, or its window recurs;
- `task`: the Task's reviewed artifact set, when it names no reviewed file.

A version 1 anchor keeps its version 1 meaning.

The anchor governs reissue, not closure. A standing version 2 `deferred` or `dismissed` decision closes its advisory
for approval whether or not its anchor still holds; when the anchor lapses, the advisory goes back to its reviewers,
and a reviewer who still finds it raises it as a new Finding, which needs its own decision. Closure is the operator's
recorded judgment; the anchor only decides whether reviewers see the point again.

A new advisory Finding of the same Task, with the same file and the same claim as an advisory with a standing
`deferred` or `dismissed` decision, takes that decision: it is suppressed from reissue and counts as decided.

Every Task reviewer packet carries a `decided-advisories` section listing:

- the Task's advisories with a standing deferral or dismissal, with the reason and the instruction not to re-raise one
  without naming what changed that defeats the reason;
- the advisories deferred to this Task.

The section is rendered over the records the Review Run was installed with (`dispositions_seen` on the run), so a
decision recorded while a batch is collecting cannot change an issued packet. It is outside the Subject Digest, so a
disposition never stops a review from carrying (ADR-0091).

### Spec-check HIGH and MEDIUM, and typed CRITICAL lines (A6, A7)
- **MEDIUM count.** `SPEC_CHECK_MEDIUM_COUNT` is required like the CRITICAL and HIGH counts and must equal the
  `MEDIUM:` lines. A missing or disagreeing marker fails evidence capture. The count is reconciled at capture and
  not stored: the captured `medium_findings` already holds the lines it counted.
- **HIGH findings go to the advisory decision.** Each HIGH line of the Wave's captured spec-check is an advisory of
  the Wave, named `spec-check:high-<16 hex of sha256(claim)>`. It is counted, issued and decided like a Task's
  advisory, so the same claim reported again keeps its decision.
- **CRITICAL lines name a Requirement.** A `CRITICAL:` line that is not an engine-settled floor line must begin with a
  Spec Index entry id (`FR-NNN`, `AS-NNN` or `OOS-NNN`) that the batch's Spec Index defines. The ids are recorded on
  the settled floor (`requirementIds`) when the batch is prepared, from the Requirement Coverage Projection, so every
  capture path reads them where it already reads the floor. Otherwise evidence capture fails with cause `transcript`
  and names the line. A count-only (legacy) floor, a floor recorded before the ids were, and a manual override skip
  this check.

### A security deferral has a typed cause (D7)
`security-audit defer` takes `--cause <token>`, one of the closed incomplete-reason tokens, as well as `--reason`. A
deferred unit stores it as `deferral_cause`. The run's incomplete reason is the first deferred unit's cause, in ledger
order. A ledger written before causes existed still loads: a unit whose reason is itself a token reports that token.
One with no cause and no token among its reasons gives the run no incomplete reason. `runStatusOf` then returns no
status at all but the refusal naming those units, so an `incomplete` status always carries its reason: `publish`
refuses and names the units, `start` refuses a wholly settled or deferred seed whose deferred unit names none, and `status` shows the run
incomplete with no reason. Nothing infers `validation_budget_exhausted`. `defer --unit <id> --cause <token>` on such a
unit records its cause; a unit that already has one cannot be deferred again.

## Consequences
- Approval can no longer pass over an unfixed `fixed` advisory, a phantom or prose deferral target, or an undecided
  spec-check HIGH.
- A deferral reaches the Task that takes it with no orchestrator memory involved, and work deferred past the run
  survives in a file an operator can act on.
- Dismissals survive edits away from their lines, and reviewers stop re-arguing decided points without saying what
  changed.
- Every spec-check transcript must now carry `SPEC_CHECK_MEDIUM_COUNT`, and every Agent CRITICAL line must name its
  Requirement.
- State Files with version 1 records load unchanged. A version 1 deferral no longer closes a live Wave's approval; it
  must be re-recorded with a typed target.
