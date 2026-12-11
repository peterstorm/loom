# ADR-0135: A derived review scope leaves out Orchestration Records

## Status
Accepted (2026-12-07). Amends how a standalone review derives its scope when no `--files` are given. The read
obligation of [ADR-0022](ADR-0022-engine-observed-standalone-read-coverage.md) is unchanged. Narrows the term
Orchestration Record that [ADR-0143](ADR-0143-a-removal-travels-with-the-files-that-reference-it.md) used for
everything that describes a run: here it names only the spec, plan and retro trees, and the engine-owned paths
ADR-0143 also skips are named as such.

## Context
A standalone review started without `--files` reviews the union of every changed path since the merge base with
origin/main. The derivation (`deriveChangedPaths`) already left out Loom's engine evidence: run directories,
harness state and Git metadata (`isEngineEvidencePath`). It kept every other path.

A Loom run also writes documents into the project for itself: the spec tree (`.claude/specs`), the plan tree
(`.claude/plans`) and retros (.claude/retros). On a feature branch these documents are large and change
constantly. alert-bridge's stateless-noc branch had a frozen diff of 4.72M UTF-16 units. About 1.2M of them were
these documents: 758 KB of plans, 234 KB of specs, and the rest retros, backlog and lint rules. A `review-and-fix`
pass over that branch had to leave out `.claude/` by hand when it chose its `--files` slices. Every reviewer that
reads a plan spends read-coverage budget (ADR-0022) on prose about the run instead of the code the run produced.

These documents are not engine evidence. Git tracks them, remediation stages them (a remediation plan is a
`supportPath`), and the workspace digest hashes them. Making them an `engineOwnedPathClass` would change all three.

## Options Considered
1. **Keep the union, and have operators pass `--files`.** The engine stays general, but every branch that ran
   through Loom has to repeat the same hand filter. It is easy to get wrong in both directions.
2. **Add the roots to `ENGINE_EVIDENCE_POLICY`.** One table, but it says the wrong thing. Remediation would refuse to
   stage a plan, the workspace digest would stop seeing plan edits, and the recorded exclusion-policy digest of
   every remediation would change.
3. **Leave every `.claude/` path out of the derived scope.** Simple, but it hides project content that does belong in
   a code review: the project's lint rules (`.claude/linter/rules`), settings, commands and agents.
4. **Name the documents Loom writes for itself as Orchestration Records, and leave them out of the derived scope
   only (chosen).**

## Decision
- **An Orchestration Record** is a path under one of the roots in `core/orchestration-records.ts`:
  `.claude/specs`, `.claude/plans` and .claude/retros. That module is the one definition of the roots. The phase
  write grants (`artifact-write-scope.ts`, whose path-token pattern is built from the roots), the phase-artifact paths
  (`phase-artifact-paths.ts`), the retro record (`retro-record.ts`), the derived scope and the Removal read
  (`removals.ts`) all import them from it.
- **`deriveChangedPaths` leaves the records out of the changed-path lists** (`unstaged`, `staged`, `committed`) that
  a derived scope is the union of, through `isOrchestrationRecordPath`. It returns the records it left out as
  `orchestrationRecords`. `untracked` and `created` still hold them, so an explicit scope that names a record measures
  and classifies it like any other file.
- **An explicit scope is unchanged.** `--files .claude/plans/x.md` reviews that plan, and the plan design review keeps
  naming its plan this way.
- **The derived scope is one pure decision.** `leaveOutOrchestrationRecords` partitions the observed change sets and
  `deriveReviewScope` turns the partition into `reviewable` (with the records it left out), `records-only` or
  `no-change` (`core/scope-classification.ts`). The Git shell only observes paths; start and the review preparation
  share one `changedPathUnion`.
- **A scope that leaves records out says so.** When a derived scope still holds code, `start` writes one
  `standalone-review-records-left-out` JSON line on stderr naming the records, so nobody takes one for reviewed.
- **A derived scope that is empty only because of records is refused by name.** `start` says that every changed path
  is an Orchestration Record, names up to five, and says to pass them with `--files`. An empty change keeps the
  scope parser's own refusal.
- **Recorded Runs keep their scope.** A Run records its changed-path lists and re-derives its scope from them on every
  resume (`parseStandaloneReviewAuthority`). The filter runs when the paths are observed, not in the re-derivation,
  so a Run registered before this ADR re-derives the scope it was registered with.
- **.claude/backlog is not a record root.** Loom never writes it; one review-and-fix pass on alert-bridge chose it
  for its deferred advisories. A project that keeps a backlog there and wants it out of a review passes `--files`.

## Consequences
- A derived review of a branch that ran through Loom reads only the project's code, docs, configuration and lint
  rules. On the stateless-noc branch that removes about a quarter of the frozen diff.
- A change that is only a spec or a plan can no longer be reviewed by a bare `/review-pr`. The refusal names the files
  and the flag that reviews them.
- Remediation, the workspace digest and the engine evidence policy are unchanged. A remediation still stages its plan
  as a `supportPath`, and the recorded exclusion-policy digest stays the same.
- A new record root is added in `core/orchestration-records.ts` only, and every consumer follows it.
- The Removal read of ADR-0143 still skips both kinds of file that describe a run: engine-owned paths
  (`engineOwnedPathClass`) and Orchestration Records (`isOrchestrationRecordPath`). Its behaviour is unchanged; only
  the word now means one thing.
