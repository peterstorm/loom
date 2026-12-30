# Remediation: a list is known by where its name is bound (loom#598)

Source review: `rf-598-c-1`, one critical, upheld 3 to 0.

## Root cause

A list whose failures one callback reads lets another callback keep its successes. The list was known by its path and
the binding of its first name, and one without a visible binding by its path alone. So `rows` from a destructured
parameter, or `this.rows`, was one list for the whole file, and a function that read its own failures silenced another.

## Invariant

A list is known by its binding and its path. Without a visible binding it has no key, and it settles nothing.

## Siblings

- The settled set, waivers, caught names, tested names and baseline keys were each read for the same width. Only the
  settled set was wider than its scope.
- A destructured list or `this.rows` split inside one function is reported now. ADR-0223 names it, with the answer: a
  waiver, or a name of its own.
- A destructured name does not hide an outer one spelled the same. That is pinned as a limit in the table.

## Evidence

- Red first: the row for two functions with a destructured `rows` in `no-unread-failure.spellings.test.ts`.
- No new site in the repository.
- The check `project:unread-failure-list-binding-repair` runs these suites.
