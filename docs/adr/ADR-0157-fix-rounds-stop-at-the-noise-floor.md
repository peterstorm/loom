# ADR-0157: Fix Rounds stop at the Noise Floor

## Status
Accepted (2026-12-21). Part one of loom#412. Part two, the round chain recorded in the disposition and the default
deferral enforced by the engine, is [ADR-0160](ADR-0160-the-disposition-records-its-fix-round.md). Amended by
[ADR-0161](ADR-0161-the-convergence-report-carries-its-weak-evidence.md): a converging round whose untraceable advisories
outnumber its traceable ones continues with the reason `converging-mostly-unmeasured`, and `--repo` names the
repository the rounds are read in. Amended by [ADR-0173](ADR-0173-a-later-fix-round-keeps-its-change-small.md):
advisories default to `deferred` in every later round, also while a critical survives; surviving criticals are traced too;
and a Fix Review is its own kind of round.

## Context
Running `/review-and-fix` again on one branch does not converge. On one Spring Boot PR, three rounds with the same
seven-lens roster raised 23, 27 and 26 advisories, with no critical in any of them. The parent accepted almost every
advisory (23 of 23, 24 of 27, 26 of 26), so each round's fixes wrote about 400 new lines, and the next roster found
about 25 things to say about those lines. Blaming each Finding's line showed 8 of 19 traceable advisories in round 2
and 19 of 26 in round 3 on lines the previous round's fixes had written. This repository's own `.claude/plans/`
holds remediation plans up to round 26 of one PR.

Nothing told the operator when a branch had reached that point, so rounds were stopped by feel. The Wave Gate has
the same problem (loom#256).

## Options Considered
1. **Advice in the skill only.** Tell the parent to stop "when the advisories look self-inflicted". The parent would
   have to count and blame lines itself, and the count is exactly what drifts.
2. **An engine-computed report, with the policy in the skill.** Chosen for this part. The engine reads the rounds'
   published results and asks Git who wrote each advisory's line, so the numbers and the stop recommendation never
   come from the parent's arithmetic. The skill applies the default it prints.
3. **The report recorded in, and enforced by, the disposition.** Needs a disposition schema version. Deferred to
   part two, which builds on this part's core.

## Decision
A **Fix Round** is one `/review-and-fix` pass on a branch: a Standalone Review, then the fixes that follow it. The
read-only `helper orchestration inspect --runs-root <root> --convergence --round <run>...` takes a branch's rounds
oldest first. Each must be a completed, authenticated Standalone Review Run. The engine prints one report (pure core:
`core/fix-round-convergence.ts`; shell: `handlers/helpers/programs/fix-round-evidence.ts`):

- **Per round.** The active critical Findings (inherited ones included), and the advisories this round's own roster
  emitted (an advisory inherited by a successor review belongs to its own round).
- **Per later round.** The advisory trend against the previous round (falling, flat or rising), and the attribution
  of each advisory. A **Self-Inflicted Advisory** is one whose line, at this round's reviewed head, was last written
  by a first-parent commit after the previous round's reviewed head: the previous round's fixes, with any merge made
  to land them. A line that came in from another branch through that merge keeps its own commit, which is not on the
  first-parent path, so it counts as earlier. The head is blamed only when the review read the head's bytes: the
  sha256 the review recorded for the file must equal that of the head's blob. An advisory is untraceable when it names
  no line or no canonical repository path, when the review read other bytes (an edit staged, unstaged or untracked at
  review; changed-path detection leaves Orchestration Records such as `.claude/plans/` out, so only the recorded bytes
  are exact), when the
  file is absent at that head, or when the line is past the file's end. The self-inflicted share is self-inflicted
  over traceable advisories. The summary names the untraceable advisories, and calls the share `mostly unmeasured`
  when they outnumber the traceable ones, so a share taken over a few traceable advisories is not read as the round's.
- **The Noise Floor.** The latest round is at the Noise Floor when it has no surviving critical and either its
  advisories did not fall or strictly more than half of its traceable advisories are self-inflicted (loom#412's
  starting threshold). The report then recommends `stop-noise-floor` and names which of the two held. Otherwise it
  recommends continuing, for one reason: a critical survives, it is the first round, the round is converging, or its
  advisories fell but none could be traced (`falling-untraced`), so the self-inflicted share went unmeasured.
- **The advisory default.** In a later round with no surviving critical, advisories default to `deferred`. They are
  recorded in the published disposition and in the plan, and the operator is offered one issue for them. Only the
  operator's explicit word accepts one. In a first round, or while a critical survives, advisories are triaged on
  their merit as before.

The engine refuses rounds that do not form one branch's history. Each round's reviewed head must descend from the
previous round's head (`git merge-base --is-ancestor`), and no round may be named twice. A blame or listing Git
prints in an unexpected shape refuses the report rather than shifting a line onto another commit. A broken review
refuses it too, rather than being read as an edit: an advisory on a file the review recorded no bytes for, or a
head that holds a directory or submodule where the review read a file.

## Consequences
- The parent no longer decides when a branch is done from impressions: the report gives the numbers and the stop.
- The default flips only in the skill. A parent can still accept everything. Part two records the report in the
  published disposition and refuses an acceptance in a later round that does not carry the operator's instruction.
- Rounds are named by the parent each time, so a round left out changes the trend. The engine checks their order,
  not their completeness. Part two makes the chain durable.
- Run Directories under a removed worktree are gone, so the report covers the rounds whose runs still exist.
- The Wave Gate's rounds (loom#256) can reuse the pure core.
