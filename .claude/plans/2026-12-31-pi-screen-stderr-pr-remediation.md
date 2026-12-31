# Stderr off Pi's screen: what became of the review

Branch `fix/pi-screen-stderr`, the whole change. Review `run.stderr-r1`: 5 reviewers, no critical finding, 14 advisories, all accepted. Decisions: `run.stderr-p1`.

- silent-failure-hunter-1: accepted. Whether a line was kept is settled before anything is told, as one value. When telling fails the line goes to the terminal, and nothing is thrown at who writes.
- silent-failure-hunter-2: accepted. Whether a line was kept is settled before anything is told, as one value. When telling fails the line goes to the terminal, and nothing is thrown at who writes.
- silent-failure-hunter-3: accepted. ADR-0231 says that the older lines can be lost when two sessions find the log full at the same moment. A log for each session would leave a file behind for each.
- pr-test-analyzer-1: accepted. The real extension is started and ended in a test, also with a cleanup that fails.
- pr-test-analyzer-2: accepted. The guard of a session has tests: raw mode, the footer, the notice, a second start.
- pr-test-analyzer-3: accepted. The test compares every argument that reaches the terminal.
- pr-test-analyzer-4: accepted. Whether a line was kept is settled before anything is told, as one value. When telling fails the line goes to the terminal, and nothing is thrown at who writes.
- type-design-analyzer-1: accepted. A guard that was ended writes everything through, whoever took the stream since. A test has such a wrapper.
- type-design-analyzer-2: accepted. Whether a line was kept is settled before anything is told, as one value. When telling fails the line goes to the terminal, and nothing is thrown at who writes.
- architecture-tech-lead-1: accepted. Whether a line was kept is settled before anything is told, as one value. When telling fails the line goes to the terminal, and nothing is thrown at who writes.
- architecture-tech-lead-2: accepted. Only a stderr that is a terminal is taken.
- architecture-tech-lead-3: accepted. The factory takes both streams, with those of the process as its default.
- architecture-tech-lead-4: accepted. A guard that was ended writes everything through, whoever took the stream since. A test has such a wrapper.
- architecture-tech-lead-5: accepted. ADR-0231 says that the older lines can be lost when two sessions find the log full at the same moment. A log for each session would leave a file behind for each.

Validation: `tests/pi/screen-stderr.test.ts`, `tests/pi/screen-stderr-session.test.ts`, the Change Gate, and a real Pi in tmux with the guard, without it, and in a crash.
