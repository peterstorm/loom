# Remediation: the state guard releases no segment on a proof about its words (loom#400)

Source review: `rf-400a`, one critical, upheld 3 to 0.

## Root cause

The first version let a command run unjudged once every value on the line was known and no word led toward guarded
state. Both halves of that proof were wrong. A line does not control every value it binds: the shell writes some names
itself, and others steer the shell or the programs it starts. And a program can write guarded state without naming it.

## Invariant

On a line that names guarded state, a binding puts every chain in scope, and a chain that names guarded state is judged
whole. No verdict is looser than it was before this change. The advice in a refusal never decides a verdict.

The release rule is removed rather than narrowed. The commands of the issue already pass with their paths written out,
so a refusal now says that instead.

## Siblings

- The list of names the shell sets itself existed in `subagent-authority.ts` only. It is one definition now, used by
  both guards. No verdict of that guard changed.
- The release of a program piped into a state read had the same flaw and is removed too.
- `SHELL_STATE_NAMES`, `RUNTIME_NAMED_BINDING` and `mayLeadTowardGuarded` are right for what they decide and keep their
  behaviour.
