# Remediation: a failure is let through only when it stays one on every way out (loom#598)

Source review: `rf-598-a`, three criticals, each upheld 3 to 0.

## Root cause

The rule's exceptions were read from words near the failure instead of from what the code does with it.

- The end of a block was judged by the `return` and `throw` words at its top level. Falling off the end, `continue`,
  `break` and a nested block were not seen.
- A sentence anywhere in an expression, or a call whose name ends in `error`, counted as a failure that was handed on,
  so a log line did too.
- Any bare test of the tag settled a list, also one that only picks the successes.

## Invariant

A failure is let through only when every way out hands it on. The ways out of a block are listed by one function,
`waysOut`, and both the guard's reading and the exception's derive from it. What is only logged is not handed on. A list
is settled only by a sibling that reads the failures or asks for the failed side.

## Siblings

- The arms of a returned ternary are ways out too, and each is judged.
- A second argument of `.then` drops a rejection as `.catch` does.
- A test returned in parentheses, from a nested block, or from a function whose return type holds a comma was refused
  though the caller gets it. It passes now.
- A bare filter of successes, and a tag kept under another name, are still not reported. ADR-0223 says so.

## Evidence

- Red first, one test for each critical in `no-unread-failure.test.ts`: "reports a catch with a way out that is no
  failure", "reports a failure that is only logged", "reports a list's successes beside a callback that picks only the
  successes".
- Random cuts of source text end without an error, so half-typed code does not stop the edit hook.
- The check `project:unread-failure-ways-out-repair` runs these suites.
