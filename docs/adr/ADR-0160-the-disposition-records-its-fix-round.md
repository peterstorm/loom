# ADR-0160: The disposition records its Fix Round

## Status
Accepted (2026-12-21). Part two of loom#412; builds on [ADR-0157](ADR-0157-fix-rounds-stop-at-the-noise-floor.md).
Amended by [ADR-0161](ADR-0161-the-convergence-report-carries-its-weak-evidence.md): the disposition start reads the
rounds in the repository `--repo` names, by default the one it runs from. Amended by
[ADR-0173](ADR-0173-a-later-fix-round-keeps-its-change-small.md): new reports are schema 2, and a schema 1 report is rebuilt by its own rules.

## Context
ADR-0157 has the engine compute whether a branch's Fix Rounds still converge, and makes advisories default to
`deferred` in a later round with no surviving critical. Two gaps were left open:

- **The default lived only in the skill.** A parent could still accept every advisory, and nothing recorded that it
  had gone against the default. That is the drift loom's determinism decision (prompted by loom#299) says the engine
  should prevent, not the prompt.
- **Nothing recorded the chain of rounds.** The parent named the rounds each time it asked for the report. The engine
  checked their order, not that none was missing, and the report the decisions were made against was not kept.

## Options Considered
1. **Keep the policy in the skill (ADR-0157 alone).** No schema change, but the default stays advice.
2. **Record the round and the report in the disposition, and enforce the default there.** Chosen. Every published
   disposition names the Fix Round it closes and carries the engine's report, so the chain is durable and the
   decisions sit beside the numbers they were made against.
3. **Have the engine find the previous round itself.** A review Run does not record which branch round it follows,
   and guessing from the runs on disk is not deterministic, so the parent still has to name it.

## Decision
A standalone disposition record is now `schemaVersion: 2`. The parent declares:

- **`round`**: `{"kind":"first"}`, or `{"kind":"later","previous":{locator,runId,dispositionDigest}}`, naming the
  previous Fix Round's published disposition.
- **`instruction`** on every entry: the operator's explicit word that this decision carries out, quoted, or `null` when
  the decision is the parent's own.

When it publishes, the engine adds **`convergence`**: `rounds`, the source of every Fix Round on the branch oldest
first, ending with this disposition's source, and `report`, the ADR-0157 report over them. A later round's `rounds`
are the previous round's recorded ones plus its own source (a v1 previous disposition recorded none, so it
contributes only its own source). The engine computes the report with Git, in the repository it runs from, as
`inspect --convergence` does. A correction keeps the round and the convergence of the v2 revision it corrects. A
declaration that carries `convergence` itself is refused.

The rules a v2 record keeps on its own are part of its schema (`core/standalone-lineage-contract.ts`), so every
reader of a disposition gets only records that keep them. Each rule is a pure function in
`core/fix-round-disposition.ts`, and a refusal quotes the rule it broke:

- `convergence.rounds` names no round twice, and the report covers exactly those rounds, in order.
- `convergence.rounds` ends with the record's source. A first round's convergence covers only itself; a later
  round's covers earlier rounds as well.
- A stored report parses only as the exact rebuild of its rounds' own facts (run, head, surviving criticals, and the
  advisory count or attribution counts), so its verdict, default, trend, share and summary can be nothing else. The
  schema reads those facts; the pure core (`convergenceReportOf`) rebuilds the report.
- **The enforced default.** When the report's `advisoryDefault` is `deferred`, an `accepted` entry with a null
  `instruction` is refused, naming the advisories. Deferring or dismissing needs no instruction.

A correction of a v2 revision keeps its round and convergence. That rule needs the corrected revision as well, so the
reader that prepares a disposition checks it (`checkFixRoundCorrection`).

`start standalone-disposition` takes v2 declarations only. Published v1 records stay readable (successor reviews,
plan design reviews, lineage inspection and correction chains), and a v2 correction may correct one. The security
audit's handoff declares a first round with no instructions.

## Consequences
- Accepting every advisory in a later round is no longer silent: each acceptance quotes the operator, and a missing
  quote refuses the publication.
- The round link and the instruction are both declared by the parent. The engine cannot see what the operator said,
  or whether an earlier round exists, so a parent that misstates either still publishes. The record makes the claim
  checkable against the conversation; it does not prove it.
- The chain is durable: the next round extends the recorded rounds instead of having them retyped, and a retro can
  read the report every decision was made against.
- Publishing a later round runs Git, so it must run in the repository the rounds reviewed, and every round's Run
  Directory must still exist. Before attributing, the engine checks that the repository holds every round's reviewed
  head, and a refusal names the repository it ran in. A disposition whose rounds can no longer be read cannot be
  published as a later round.
- A branch's chain holds at most 64 rounds.
