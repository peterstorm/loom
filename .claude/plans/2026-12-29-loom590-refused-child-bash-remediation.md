# Remediation: a Pi child whose write grant was rejected runs no command (loom#590)

Source review: `rf-590-c`, one critical, upheld 3 to 0.

## Root cause

The Pi adapter asked for a child's write mode and got `undefined` for four different states: a session without a grant, a
phase's grant, a leftover entry of a finished attempt, and a grant that was rejected. The Bash rule took all four for
"not an attempt" and let the command through, while the edit rule asked the list of rejected sessions separately.

## Invariant

What a child may do is one value, `childAttemptAuthority`: `ungranted`, `phase`, `implementation` or `refused`. The Bash
decision matches it exhaustively, and `refused` runs no command, as it makes no edit.

## Siblings

- An entry kept for the roster's cleanup after a finished attempt is `ungranted`, not `refused`.
- A rejection whose session id does not parse is recorded under the raw id; it was not recorded before.
- The CLI child (`claude`, `agy`) uses the same handler, and a rejected grant ends its run before the program starts.
- Claude Code already runs no command for a binding that is pending or refused. Attempts Loom cannot name are listed in
  ADR-0221.

## Evidence

- Red first: `extension-attempt-bash.test.ts`, "runs no command of a child whose write grant was rejected, as it makes no
  edit", got `undefined` for `git commit -am x`. It drives the extension's registered handler.
- The check `project:refused-child-bash-repair` runs these suites.
