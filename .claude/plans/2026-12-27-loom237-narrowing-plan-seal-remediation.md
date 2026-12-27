# Remediation: a narrowed roster rests on the plan its Review Basis read (loom#237)

Source review: `rf-237a`, one critical found by two reviewers, upheld 3 to 0.

## Root cause

The first version asked whether the plan had changed only where an acceptance is carried. The roster of a Task that
does not carry is chosen elsewhere, and that choice compared the plan's path. After a plan edit, a Task with a
comment-only fix was therefore issued a narrowed roster. Its new acceptance was sealed to the edited plan, which the
reviewers left out had never read.

## Invariant

No reviewer is left out on the strength of a review that read another plan. One function, `planChangeSince`
(`core/review-subject.ts`), decides whether a review rests on the plan as it stands. Every carry and every narrowing
asks it.

## Siblings

Every place that leaves out a reviewer or reuses a verdict was read:

- The start's roster choice, the batch install of a narrowed review and the narrowed reviews a restart inherits had the
  fault, and are repaired. A reopened Task keeps its acceptance whole as its Review Basis, seal included, so the same
  repair covers it.
- Prior Findings, the spec check, orphan recovery and the plan design review are sound.
- A restart after the reviewed files themselves changed keeps a narrowed roster. That fault is older, concerns the
  files and not the plan, and gets an issue of its own.
