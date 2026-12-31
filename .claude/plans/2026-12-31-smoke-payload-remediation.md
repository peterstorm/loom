# Remediation: the smoke script's payload carries every required field

Source review: `rf-early-a-1`, two criticals, both upheld.

## Root cause

- The smoke script of the TaskGraph holds a payload written by hand that no unit test parsed. The new required field
  `late_contracts` was missing from it, and only the smoke stage showed that.
- The second finding is about the guard of the branch below this one. It is repaired there; see
  `2026-12-31-hook-route-by-name-remediation.md`.

## Invariant

The engine's own parser accepts the payload the smoke script pipes to it.

## Siblings

None: every other complete payload has the field.

## Evidence

- Red first: "the payload the TaskGraph smoke script pipes to the engine" in `decompose-payload.test.ts`.
- The check `project:smoke-payload-repair` runs both suites.
