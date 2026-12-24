# ADR-0161: The convergence report carries its weak evidence

## Status
Accepted (2026-12-21). Closes loom#415. Amends [ADR-0157](ADR-0157-fix-rounds-stop-at-the-noise-floor.md) (a new
continue reason) and [ADR-0160](ADR-0160-the-disposition-records-its-fix-round.md) (the repository the rounds are
read in is an explicit input). Amended by [ADR-0173](ADR-0173-a-later-fix-round-keeps-its-change-small.md): the report's
`schemaVersion` is now 2, and it can recommend `stop-fix-reviewed`.

## Context
Rounds 2 and 3 of `/review-and-fix` on PR #414 deferred twenty advisories against the Fix Round convergence report
(loom#415). Four of them describe one gap each:

- **The weak evidence lived only in prose.** When a later round's untraceable advisories outnumber its traceable
  ones, the summary says the share is `mostly unmeasured`. The machine-readable `recommendation.reason` still said
  `converging`, so a reader of the report data saw one traceable advisory against twenty-five untraceable ones
  described the same as a fully measured round.
- **The repository was ambient.** `inspect --convergence` and `start standalone-disposition` ran Git in
  `process.cwd()`. The guard from ADR-0160 refuses a repository that lacks a round's head, but the input itself
  could only be set by changing directory.
- **The core-shell protocol had a state no caller could reach.** The shell had to call filesToBlame, blame
  exactly those files and pass the map back. attributeAdvisories then refused an unblamed-file that only a
  broken shell could produce, and the shell carried a refusal message for it.
- **A report could contradict itself in code.** `LaterRoundReport` holds `advisories` and `selfInflictedShare`
  beside the `attribution` they derive from. A stored report is rebuilt from its rounds' facts (ADR-0160), but a
  report built in code by hand could still disagree with itself.

## Options Considered
- **Recording weak evidence: a new continue reason, or a field on the later-round report.** Each later round
  already carries its attribution counts, so whether its share is mostly unmeasured can be derived from data the
  report holds. What is missing is the verdict saying so. A reason was chosen.
- **The repository: resolve it from the review Runs, or take an explicit `--repo`.** The rounds of one branch are
  often reviewed in worktrees that are removed after merge, and two rounds can come from two checkouts of one
  repository. One named repository that holds every round's head is the input, and the engine already checks
  that it does. `--repo` was chosen, defaulting to the working directory so the skill's commands are unchanged.
- **The seam: a lookup the core consults, or attribution fused with reading the head.** A lookup of pre-blamed
  files keeps the gap between what the core needs and what the shell supplied. The core now asks for what it
  needs, so the gap cannot open.

## Decision
- **`converging-mostly-unmeasured`.** A later round with no surviving critical whose advisories fell, whose
  traceable advisories are at most half self-inflicted, and whose untraceable advisories outnumber its traceable
  ones continues with this reason instead of `converging`. Its advisory default stays `deferred`, and the Noise
  Floor stop rule is unchanged: a mostly unmeasured round whose advisories did not fall still stops. The summary's
  `mostly unmeasured` and the reason come from one predicate.
- **`--repo <repository>`** on `inspect --convergence` and on `start standalone-disposition` names the repository
  the rounds are read and blamed in, resolved against the working directory. Without it, the working directory is
  the repository, as before. `--repo` with no value is refused.
- **Attribution reads the head through a port.** `attributeRound(round, writtenSincePrevious, head)` takes a
  `HeadReader` (a file's bytes at the head, and who last wrote each of its lines). The core decides which files to
  read, reads each once, and blames one only when its head bytes are the ones the review read. `blame` takes an
  `AsReviewedFile`, which only the core mints once the comparison answers `as-reviewed`, so the port's own type
  carries that rule. The shell's Git reads answer in the core's result type, and the shell turns a refusal into its
  own message once. filesToBlame,
  recordedFilesToBlame, RoundAncestry and the unblamed-file refusal are gone. Reading a recorded round
  (`reviewedRoundOf`: the head must be a commit name, every scope path canonical) is pure as well, so its refusals
  are tested without forging an authenticated Run.
- **Only the constructor makes a report.** `ConvergenceReport` carries a nominal witness that only
  `convergenceReportOf` mints. Every report, built in code or read back through `fixRoundConvergenceReportSchema`,
  is that rebuild of its rounds' facts. A test pins that no other module of the engine casts to either witness. The
  verdict's recommendation shapes derive from one `Continue<reason>` and
  one `StopAtNoiseFloor` type, so the pairing of a recommendation with its advisory default is written once.

## Consequences
- A reader of the report data sees weak evidence without parsing the summary.
- The report's `schemaVersion` stays 1. A stored report whose latest round is mostly unmeasured and that an
  earlier engine recorded with the reason `converging` no longer reads back, because its rebuild differs. Such a
  report could only come from the engine of ADR-0160, which shipped the same day, and none was recorded outside
  tests.
- The convergence CLI tests name the repository with `--repo` instead of changing directory.
- Counts and run ids stay plain numbers and strings. Every count in a report is derived by the constructor or
  parsed by the schema, and a report cannot be made any other way, so a branded count would guard no input that
  is not already checked.
