# Remediation: every changed file gets its direct tests while the stage has time (loom#559)

Source review: `rf-559a`, one critical, upheld 3 to 0.

## Root cause

One number did two jobs. A file's even share of the stage budget decided when its turn ended, and it also had to hold
the whole limit of a run. With eleven files the share is 54 seconds and a trial needs 60, so the first files were
refused while the ten minutes went unused. The step then ended at the first file whose wide run gave no answer, so
later files never had a turn.

## Invariant

While the stage has time for one trial and one mutant run, no file is refused for the size of its share. The time the
stage has left must hold a run's whole limit; a file's turn only says when that file stops starting runs.

A file whose wide run cannot be observed leaves the step undecided, and the other files still meet the changed and the
direct tests.

## Siblings

- The trial of the changed tests has no share per file, but a test left out for want of time was never asked again. It
  now goes to the direct stage when it imports the file.
- A throw in a direct test or in the wide run discarded kills that were already settled. Both keep them now.
- A changed test run alone still counts a stop at its time limit as a kill (ADR-0172). That is unchanged. A direct test
  stopped by time or memory settles nothing, because its limit is shorter than the wide run's.
- The Task mutation check still stops at the first file without an answer. It has one budget and no direct stage.
