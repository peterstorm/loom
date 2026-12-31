# A GEMINI.md does not stop agy: what became of the review

Branch `fix/agy-global-gemini-md`, the whole change. Review `run.gemini-r1`: 4 reviewers, 2 critical findings of one
defect, both upheld by the panel, and 1 advisory. Decisions: `run.gemini-p1`.

- code-reviewer-1, silent-failure-hunter-1: repaired, group `group.port-test`. `engine/tests/pi/cli-worker.test.ts` still
  expected a `GEMINI.md` to stop `agy`. It now expects that it does not, and that an `AGENTS.md` does. Every other test that
  names `GEMINI.md` was looked at: those are about a repository's own file. Check: `project:operator-gemini-md-repair`.
- pr-test-analyzer-1: accepted. probes/antigravity-cli/global-instructions.ts asks a real agy again, with a plain run as the control. It is run by hand when agy has a new version, since it calls the live model.

The Change Gate's fix proof is excepted: the repair is in the test itself, so there is no older code it can fail against.
