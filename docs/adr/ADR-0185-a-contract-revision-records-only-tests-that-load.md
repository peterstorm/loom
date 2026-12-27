# ADR-0185: A Contract Revision records only tests that load

## Status
Accepted (2026-12-26). Closes loom#376. Adds one check to the Contract Revision of
[ADR-0057](ADR-0057-contract-revision-refreshes-only-untouched-skeletons.md), asked the way
[ADR-0175](ADR-0175-a-declared-test-file-must-be-one-the-runner-collects.md) asks about collection.

## Context
`helper revise-contract` stamped whatever acceptance tests the operator had written. A file that does not load can then be
put right by no Task, and every run after it fails. Since loom#475 a file that does not parse is refused. One that parses
but does not compile, or imports what does not exist, was still frozen.

Refusing every revision whose tests do not load today would be wrong. A revised test may use a name its claimants have yet
to write. Then the test is right and the repository is behind.

## Options Considered
1. **Refuse when the tests do not load over the repository as it is.** Refuses that honest revision.
2. **Refuse when the compiler's error points into a revised file.** The honest revision's error points there too: the test
   names what is missing.
3. **Try the tests over the stubs their own types describe (chosen).** The engine generated such stubs when the contract
   was first written, and the tests had to load over them then.
4. **Only warn.** The operator would read the warning after the bytes are frozen.

## Decision
**Before it writes anything, `revise-contract` runs the frozen `acceptanceRunner` over the contract's acceptance files in an
isolated copy, and refuses tests that cannot load over their own contract's stubs.**

1. **As it is.** When every acceptance file loads over the repository as it is, the revision goes on. What the tests then
   say does not matter: a revised test is expected to fail.
2. **Over the stubs.** Otherwise the copy gets the canonical stubs of the revised types, at each bound file the engine once
   wrote as a stub of this contract and at each bound file that does not exist. A file someone else wrote was there when
   the tests first loaded, so it stays. Tests that load now are fine. A file the runner reports as not loaded is refused,
   with the exception the runner gives.
3. **Without the tests.** A runner that compiles everything first writes no report when any file is wrong. Then the
   contract's tests are taken out of the copy and other tests of the repository are run. A report now shows that the
   contract's tests were the cause, and the refusal carries the end of the runner's output.

**What the runner, the copy or the stubs leave open is a notice after the revision is recorded**: no `acceptanceRunner`, no
engine stubs (a contract without a types file or without export bindings), a binding the revised types do not resolve, a
timeout, an acceptance file that both reports leave out, or a runner that stays silent without the contract's tests too.
The notice keeps what the first run showed. A class that loaded and failed in its setup counts as loaded.

An error of the engine itself is not such a notice: nothing is recorded. A copy that cannot be removed changes no answer;
the helper names it.

The runs can take minutes. So the revision is admitted again after them, before any write: no subagent may be active, the
contract must still be revisable, and the frozen files must hold the bytes that were tried.

## Consequences
- A revision costs one run of the contract's tests, and up to three when they do not load.
- Loading is all that is checked. Vitest and Bun strip types, so a type error in a TypeScript test still passes; run the
  type checker yourself.
- Bun leaves a file it could not load out of its report, and writes none when it could load no file. So a Bun project is
  refused when none of the contract's files load, and gets a notice, with the end of Bun's output, when only some do not.
- A types file that does not compile in a language compiled as a whole leaves the runner silent in every try, so it is a
  notice.
- A bound file may export more than its binding says. If a test needs such an export through another module, and also
  needs something not written yet, neither try loads and the revision is refused. Revise in two steps.
- The helper is one command on every harness, so Claude Code, Pi and a CLI worker's operator get the same answer.
