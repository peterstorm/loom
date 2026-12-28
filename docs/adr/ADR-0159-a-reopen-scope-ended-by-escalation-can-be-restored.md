# ADR-0159: A reopen scope ended by escalation can be restored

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
   - Cons: a receipt names no reopening, so an escalation is tied to a grant by the order of lineages, not by name.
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
- **Lineages and the pairing rule** (`unpairedScopeGrant`). A Task's settlement receipts split at each
  `implemented` receipt: lineage 0 runs to the first, lineage k is everything after the k-th. A reopening needs an
  implemented Task, so each of the Task's reopenings owns a later lineage than the one before it, and the latest
  reopening of a pending Task owns the open lineage. The rule places the reopenings on lineages in that order, each
  on the first lineage after the previous one's whose `escalation-required` receipts cover its grants that must
  have ended, and reports the first reopening no lineage covers. Every grant after a reopening's first must have
  ended. The standing also asks it about every grant of the latest reopening, pinned to the open lineage. The
  State File and `rescope-reopening` therefore apply one rule.
- **The standing** (`reopenScopeStanding`) of a Task under the latest reopening of its Wave that named it (not as
  a swept Distill Task) is one of:
  - `not-reopened`;
  - `full`: no grants;
  - `in-force`: the Task carries a scope;
  - `ended-by-escalation`: there are grants, no scope is in force, and the pairing rule pairs every grant with an
    escalation, those of the latest reopening in the open lineage (after the Task's last `implemented` receipt);
  - `unaccounted`: there are grants and no scope in force, but the pairing rule finds a reopening whose lineage
    holds fewer escalations than it owes.

  A granted scope ends with the Task pending only by an escalation, so `unaccounted` is a state the engine does
  not write.
- **`rescope-reopening`** (`rescopePendingReopening`, `core/reopening-rescope.ts`) accepts `full` and
  `ended-by-escalation`, and narrows the Task exactly as it narrows a full reopening. It refuses `in-force` as
  `already-scoped`, `not-reopened` as before, and `unaccounted` as `reopening-scoped`, naming the grants and
  escalations and telling the operator to reopen instead. Every other precondition stays: quiescence, the Task
  pending in the active Wave, a lineage that derives a dispatch (an escalated Task is remediated first), and the
  scope's own checks, including the comments scope's Review Basis comparison. The needs asked for may differ from
  the ended scope's. A repeat with the same reason and needs while the restored scope is in force writes nothing.
- **The State File.** A re-scope may name any reopening of its Wave that named the Task. The pairing rule must pair
  every grant after the first of each of the Task's reopenings with an escalation of that reopening's lineage, so a
  re-grant paid for by an earlier reopening's escalation does not parse, whatever the counts over the whole history.
  A comments or refactor scope is backed when the last scope its reopening gave the Task, by its own needs or by a
  re-scope (`latestScopeOf`), is of that kind (`scopeLinkError`, over `SCOPE_BACKING`).
- **Operator hints.** The core decides a hint (`endedScopeHint`), and `endedScopeNote` renders it beside the
  `rescope-reopening` parser (`core/reopening-rescope.ts`). Its command comes from `reopeningRescopeCommand`, whose
  arguments `parseReopeningRescopeArgs` reads back. The implementation window carries the hint on each escalated Task
  it finds, and the status escalation reason and `remediate`'s output print it, so status cannot drop it. Every note
  says the remediated attempt is a full re-implementation that owes the I6 order:
  - `restorable` (a comments or refactor scope ended by escalation): it names the command that restores the scope,
    `helper orchestration rescope-reopening --wave W --task T --needs N [--runs-root <dir>] --reason`, to run after
    remediating and before dispatching.
  - `tests-only`: `rescope-reopening` does not restore one, so the full re-implementation settles first and the Task
    is then reopened with `--needs tests`.
  - `unaccounted`: it names the grants and escalations, says `rescope-reopening` refuses, and says to let the
    attempt settle and reopen the Task with the same needs.

## Consequences
- A comment fix or refactor whose scoped attempt escalated is recovered with `remediate` then
  `rescope-reopening`, keeping its attempt history, instead of a full re-implementation it cannot pass.
- The operator learns at status and at `remediate` that the scope ended, before dispatching an attempt that would
  fail I6.
- A tests-only scope that escalated is still not restorable in place; `rescope-reopening --needs tests` would need
  its own classification and audit rules.
- A receipt names no reopening and an audit records no time, so the pairing is by the order of lineages. The rule
  cannot tell whether the first reopening came before or after the receipts before the Task's first `implemented`
  one: a Task implemented before settlement receipts were kept holds none before its first reopening, and that
  reopening owns lineage 0. So the first reopening may own lineage 0, and an escalation from before it can pay for
  one of its re-grants. Every later reopening owns a later lineage than the one before it, so no other out-of-order
  history parses. The operation never writes either.
- A contract revision returns a Task to pending without a reopening audit. Its lineage counts as the latest
  reopening's open lineage for the standing, as receipts after the last `implemented` one did before.
- Retro facts count each re-scope as before, so a reopening re-scoped twice counts twice for its needs.
