# Remediation: only Loom's own CLI owes a readable first word

Source review: `rf-dead-e-1`, one critical; and the critical its own review upheld, on the directory the CLI is run in.

## Root cause

The rule asked what the entry file is called, not whose program it is. Any project's `cli.js` that a command gave a
word known only at runtime was refused, and so were the shims a package manager writes.

The first repair then judged the entry's path without the directory it is run in when only the running command knows
that directory, so what the line does say about it was dropped.

## Invariant

An unknown first word is refused only where the entry may be Loom's own CLI. A named hook type and route is refused
after any entry. A path completed at runtime, its directory included, is judged by the end that can be read.

## Siblings

A CLI run directly by its path, behind a wrapper, through `xargs`, from a variable bound on the line and through a link
go through the same check. So do a directory from `cd`, `pushd`, `env -C`, a runner's own option or a bound variable,
and a value that only a default gives.

## Evidence

- Red first: the cases of other projects' command line programs, and those of paths completed at runtime, in
  `subagent-authority.test.ts`.
- 562 shims, 401 package scripts, the tracked shell scripts and 15,806 recorded commands were judged again: only a
  script that calls hook routes itself is newly refused.
- After the second repair, 9,703 recorded commands that name such a file were judged again: none is newly refused by it.
- The check `project:only-looms-own-cli-repair` runs this suite.
