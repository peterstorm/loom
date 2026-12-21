# ADR-0158: A reopen scope ended by escalation can be restored

## Status
Accepted (2026-12-21). Amends [ADR-0149](ADR-0149-a-comments-only-reopening-owes-comment-only-implementation-changes.md)
and [ADR-0151](ADR-0151-a-refactor-reopening-owes-a-green-baseline-not-a-red.md): `rescope-reopening` also narrows
a Task whose reopening granted a scope that ended by escalation, and the State File bounds re-scopes by the
escalations that ended a scope. Amends [ADR-0093](ADR-0093-a-reopen-names-what-the-finding-needs.md): `remediate`
and status say when the remediated attempt is a full re-implementation because the escalation ended a scope.

## Context
A reopen scope (`tests`, `comments`, `refactor`) lasts through a retry and an infrastructure block. When the
lineage escalates (`escalation-required`), the scope and its `reopen_baseline` are dropped and the Task gets the
default Proof, so the attempt `remediate` then dispatches is a full re-implementation that owes the I6
red-then-green order (ADR-0093, ADR-0149, ADR-0151).

That is the problem the scopes exist to avoid. A comment fix or a refactor shows no honest red, so the full
re-implementation fails `red-then-green-unproven` the way the original full reopening of such a Finding did.
`rescope-reopening` is the recovery for that case, but it refused any Task whose latest reopening recorded a scope
(`reopening-scoped`), even after the scope had ended. The State File agreed: it refused a re-scope of a scoped
reopening and a second re-scope of the same reopening and Task. The operator's only way out was a new reopening,
which needs an implemented Task, so the Task had to be pushed through a full re-implementation first. Nothing told
the operator that remediating had ended the scope.

## Options Considered
1. **Re-scope from recorded facts: a scope whose end an escalation accounts for can be granted again (chosen).**
   - Pros: the recovery operators already use covers the case, with every precondition it has. The decision reads
     only the audits and the Task's settlement receipts, so the State File can check it the same way.
   - Cons: the count of grants and escalations is a weaker proof than naming the escalation that ended each grant.
2. **Keep the scope through escalation.**
   - Pros: no new operation; remediation dispatches the scoped attempt directly.
   - Cons: an escalation is the engine's signal that the scope's Proof could not be met twice. Keeping it would
     retry the same Proof without the operator deciding it still fits.
3. **Let `reopen-task` reopen a pending Task.**
   - Pros: one operation for every scope, `tests` included.
   - Cons: a reopening returns an implemented Task to revalidation and retires review authority. Doing that for a
     pending Task changes what the reopening audit means.

## Decision
- **Scope grants** (`core/reopen-scope-standing.ts`). The grants a reopening gave a Task are, in order, its own
  recorded needs when it was scoped, then each re-scope of it for that Task in `reopening_rescope_history`.
- **The standing** (`reopenScopeStanding`) of a Task under the latest reopening of its Wave that named it (not as
  a swept Distill Task) is one of:
  - `not-reopened`;
  - `full`: no grants;
  - `in-force`: the Task carries a scope;
  - `ended-by-escalation`: there are grants, no scope is in force, and the Task's receipts after its last
    `implemented` one hold at least one `escalation-required` per grant;
  - `unaccounted`: there are grants and no scope in force, but fewer escalations than grants.

  A reopening needs an implemented Task, so every receipt after the last `implemented` one belongs to the latest
  reopening's lineage. A granted scope ends with the Task pending only by an escalation, so `unaccounted` is a
  state the engine does not write.
- **`rescope-reopening`** (`rescopableReopening`, `core/reopening-rescope.ts`) accepts `full` and
  `ended-by-escalation`, and narrows the Task exactly as it narrows a full reopening. It refuses `in-force` as
  `already-scoped`, `not-reopened` as before, and `unaccounted` as `reopening-scoped`, naming the grants and
  escalations and telling the operator to reopen instead. Every other precondition stays: quiescence, the Task
  pending in the active Wave, a lineage that derives a dispatch (an escalated Task is remediated first), and the
  scope's own checks, including the comments scope's Review Basis comparison. The needs asked for may differ from
  the ended scope's. A repeat with the same reason and needs while the restored scope is in force writes nothing.
- **The State File.** A re-scope may name any reopening of its Wave that named the Task. Across all of a Task's
  reopenings, the grants after the first of each reopening may not outnumber the Task's `escalation-required`
  receipts (`regrantsWithinEscalations`). A comments or refactor scope is backed when its reopening recorded its
  needs or any re-scope of it for the Task did (`backsScope`).
- **Operator hints** (`endedScopeNote`). When the escalated Task's standing is `ended-by-escalation`, the status
  escalation reason and `remediate`'s output add a note. The note says the remediated attempt is a full
  re-implementation that owes the I6 order. For a comments or refactor scope it names the command that restores
  the scope, `helper orchestration rescope-reopening --wave W --task T --needs N [--runs-root <dir>] --reason`, to
  run after remediating and before dispatching. For a tests-only scope it says `rescope-reopening` does not
  restore one, so the full re-implementation settles first and the Task is then reopened with `--needs tests`.

## Consequences
- A comment fix or refactor whose scoped attempt escalated is recovered with `remediate` then
  `rescope-reopening`, keeping its attempt history, instead of a full re-implementation it cannot pass.
- The operator learns at status and at `remediate` that the scope ended, before dispatching an attempt that would
  fail I6.
- A tests-only scope that escalated is still not restorable in place; `rescope-reopening --needs tests` would need
  its own classification and audit rules.
- The State File bound counts grants and escalations rather than pairing each grant with the escalation that ended
  the one before. A forged history with the right counts in the wrong order would parse. The operation never
  writes one.
- Retro facts count each re-scope as before, so a reopening re-scoped twice counts twice for its needs.
