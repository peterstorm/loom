# Remediation: only Loom's own CLI owes a readable first word

Source review: `rf-dead-e-1`, one critical.

## Root cause

The rule asked what the entry file is called, not whose program it is. Any project's `cli.js` that a command gave a
word known only at runtime was refused, and so were the shims a package manager writes.

## Invariant

An unknown first word is refused only where the entry may be Loom's own CLI. A named hook type and route is refused
after any entry.

## Siblings

A CLI run directly by its path, behind a wrapper, through `xargs`, from a variable bound on the line and through a link
go through the same check.

## Evidence

- Red first: the cases of other projects' command line programs in `subagent-authority.test.ts`.
- 562 shims, 401 package scripts, the tracked shell scripts and 15,806 recorded commands were judged again: only a
  script that calls hook routes itself is newly refused.
- The check `project:only-looms-own-cli-repair` runs this suite.
