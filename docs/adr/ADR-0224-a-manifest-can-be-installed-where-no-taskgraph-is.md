# ADR-0224: A manifest can be installed where no TaskGraph is

## Status
Accepted (2026-12-30).

- Amends [ADR-0065](ADR-0065-manifest-helper-compares-authority-and-replaces-before-population.md): the helper no longer
  needs a TaskGraph. What it compares, and that population ends every change, stay as they are.
- Serves [ADR-0163](ADR-0163-a-remediation-installs-only-what-the-change-gate-judged.md), whose gate judges only what a
  manifest's `affectedRunner` can run.

## Context
A repaired critical selects a check from `.loom/verification-manifest.json`. A project that is only reviewed, never built
with `/loom`, has no such file. Three Fix Rounds in one such project ended the same way: the repair was committed by
hand, with a note that the registered remediation was skipped. The Change Gate had answered `not owed` for affected
tests, mutation and the fix proof, because it had no runner.

Installing the file was possible, but only through an empty TaskGraph made with `init-state` and removed again. The
skill did not mention it, nor the manifest, so the parent met the requirement at the last step.

## Options Considered
1. **Describe the empty-TaskGraph route in the skill.** No code. It arms the session's guards to write one file, and a
   parent that stops halfway leaves a graph behind.
2. **Let a repair install without an enrolled check when there is no manifest.** The engine would then install a critical
   repair on the parent's word, in the projects where nothing else checks it.
3. **Let the helper install where no TaskGraph is, and print the manifest to install (chosen).**

## Decision
**`helper write-verification-manifest` needs no TaskGraph, `helper suggest-verification-manifest` prints a whole manifest
from the project's own test runner, and the skill installs it while it plans.**

- **Where it writes.** With a governing TaskGraph, its project, and only before population. With none, the root of the
  Git repository the command runs in. A TaskGraph that cannot be read is an error, never "none".
- **What is suggested.** The runner the presets detect, twice: over the whole suite as the check `project:tests`, and as
  the `affectedRunner`. An undetected runner is an error. Loom does not guess a command.
- **Whose file it is.** The operator's, as before. The suggestion runs only what the project's own test script names. The
  file is part of the fix's diff, and the skill has the parent say in its report that it was added.
- **A project without tests.** The parent asks the user before it commits a repair that no check can carry.

## Consequences
- A first critical repair in a project adds a manifest and one ignore rule. Its Change Gate runs tests from then on.
- A later `/loom` in that project freezes the same manifest, so each of its Waves must pass the whole suite.
- A suite that needs more than 10 minutes, or other arguments, needs the manifest written by hand.
- An agent can write the file where no TaskGraph is. It could before: the guards protect the path only while one exists.
