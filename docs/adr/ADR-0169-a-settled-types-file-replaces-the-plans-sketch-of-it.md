# ADR-0169: A settled types file replaces the plan's sketch of it

## Status
Accepted (2026-12-24). The plan-drift half of loom#250. Extends
[ADR-0044](ADR-0044-the-acceptance-freeze-is-stamped-by-the-completion-commit.md).

## Context
A plan's `## Contracts` block sketches types before anyone has written them. The contract Task writes the types file,
review changes it, and the contract Wave's gate freezes the bytes that survived. A Contract Revision can change them
again. Nothing rewrites the plan. In one alert-bridge run the operator synced the sketch by hand six times; in another
the next Wave's Tasks were briefed from field names and a record shape that no longer existed.

The outdated text reaches two readers. The implementer gets it as `plan_context` and as the plan file. The Wave's
reviewers and its spec check read both too, and a `code-reviewer`, whose job includes intent drift, reported the
difference as a finding.

## Options Considered
1. **Rewrite the plan at the freeze.** The plan is prose; the engine would have to find and replace every sentence that
   mentions a type. It would also change bytes that plan reviews, bindings and gates have already recorded.
2. **Refuse a Task whose plan text disagrees with the frozen types.** Needs the same reading of prose, and refuses for
   text that only names a type loosely.
3. **Leave it to the operator's notes.** This is what failed: it depends on someone noticing.
4. **Say, from the stamp alone, which file wins (chosen).** The Acceptance Freeze already records it.

## Decision
- **One notice, one owner.** `core/settled-types-notice.ts` lists the types file of every Acceptance Contract that is
  frozen or revised, with the last Contract Revision that changed that file, and says the file is right wherever plan
  text differs. A contract still awaiting red, or without a types file, is not listed.
- **The implementer reads it under the plan context** in the implementation brief, whatever the Task's role in the
  contract: any Task may use the types. With nothing settled the brief is unchanged.
- **Every packet of a schema-2 Wave review carries it** as the `settled-types` section, the spec check's included, so
  code that follows the file is not reported for leaving the plan. Without a settled types file, and for a schema-1
  registration, a packet keeps its bytes.
- **The verifiers of that Wave's Refutation Panel get the same section.** They judge the reviewers' claims, so they must
  not refute or uphold one from text the reviewers were told is outdated. The `/spec-check` command tells its agent to
  read the section before the plan.
- **An acceptance is sealed with it.** The notice is part of what a reviewer is shown, so it is in the Subject Digest
  (ADR-0091) and in the context a re-review is compared by (ADR-0094). When a types file settles or is revised, no
  Task's acceptance is carried and no roster narrows across it, since any Task may use the types. A Contract Revision
  that changes only acceptance tests leaves the notice, and so both, alone. While nothing is settled the digest is what
  it was before this decision.
- **Both harnesses get it.** Claude Code and Pi render the same brief and packets.

## Consequences
- The operator no longer has to sync the sketch or write dispatch notes about it.
- The notice does not say what changed. The reader must open the file.
- It settles types only. Plan text about behaviour still binds, even when a revision made it wrong.
- The section text is stable while a gate collects: a freeze changes when a gate completes or in a Contract Revision,
  which a live gate refuses.
- The other half of loom#250, reviewing a contract's types at its Task's stop, is not part of this decision.
