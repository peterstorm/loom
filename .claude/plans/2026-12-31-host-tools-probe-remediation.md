# Remediation: a test that runs host tools probes for them

Source review: `rf-routes-c-1`, two criticals about one test, upheld 3 to 0 each.

## Root cause

A test ran the host's `xargs -d` and the `e` command of `sed`, which only the GNU tools have, so it fails on macOS. It
also took "ran nothing" as proof without checking that the process had run.

## Invariant

A test that runs host tools probes for them once, skips visibly where they are missing, and asserts that every process
ended by itself.

## Siblings

- The route-product test compared two empty lists where no modern bash exists; it is skipped there now, and its route
  count is a literal.
- The advisories of the same review are repaired in this round, each with a test.

## Evidence

- With an `xargs` that lacks `-d` first on the path, the test is skipped; before, it failed.
- The check `project:host-tools-probe-repair` runs the suites of this repair.
