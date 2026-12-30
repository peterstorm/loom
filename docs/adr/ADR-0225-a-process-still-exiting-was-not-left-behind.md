# ADR-0225: A process still exiting was not left behind

## Status
Accepted (2026-12-30).

- Narrows `process-tree-survived`, the refusal of a command that leaves processes running.
- Makes the Change Gate of [ADR-0163](ADR-0163-a-remediation-installs-only-what-the-change-gate-judged.md) usable with a
  test runner that forks its workers.

## Context
When a project command closed, the engine looked at its process group once. Any process in it made the run
`process-tree-survived`, even one that was gone a moment later: the engine waited for it, and refused anyway.

Vitest closes while its forked workers are still exiting. Measured on one repository (Vitest with its default pool of
forked processes, a machine with other work): a process was still listed at the close in 14 of 37 runs, and none for more than 10 ms. A
Change Gate runs the tests about 20 times. Two gates in a row ended `undecided` on it, one at a mutant and one at the fix
proof, with every test as it should be. The refusal told the parent nothing it could act on.

## Options Considered
1. **Run again after the refusal.** At this rate each of 20 runs needs the retry, and a command that does leave a process
   behind is then run twice.
2. **Suggest Vitest's `threads` pool in the presets.** It changes how the project's own tests run, and helps no other
   runner that forks.
3. **Accept any group that is gone before the longer wait ends.** A background process that lives for most of a second
   would then pass, which is what the refusal is for.
4. **Give the group the grace a stopped command gets (chosen).**

## Decision
**A group that is gone within the termination grace (250 ms) after its command ended left nothing behind.** The run is
observed as if the group had been gone at once. A process that is still there after the grace is refused as before, also
when it ends during the longer wait. No signal is sent in either case. The same holds for a time limit that is reached
after the command itself has ended.

The evidence is as strong as before: the report is read only after the group is provably gone, so nothing of the command
can write to it later.

## Consequences
- A command that leaves a process for less than 250 ms now passes. It did before too, whenever that process ended before
  the engine looked.
- A command that does leave a process behind is refused up to 250 ms later.
