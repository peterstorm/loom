# Remediation: a hook route is refused by its name

Source review: `rf-dead-d-1`, one critical, upheld 3 to 0.

## Root cause

The guard knew a call of Loom's hooks by the command at its head. The new shared helper has several functions that ask
the engine, and any head not on the list carried the route through.

## Invariant

No command of a subagent that does more than read names a hook route, whatever its head is, or gives Loom's CLI a first
word that nobody can know in advance.

## Siblings

- An operation only the parent may ask for, carried by another command or a function's body, had the same hole.
- Checked: the CLI itself, runtime words in a sourced script, variables bound on the line, and Pi.
- Commands that only mention a route stay allowed; a table holds them.

## Evidence

- Red first: "a hook route is refused by its name, whatever command carries it" in `subagent-authority.test.ts`.
- Judging 54,000 recorded commands again changed no answer.
- The check `project:hook-route-by-name-repair` runs this suite.
