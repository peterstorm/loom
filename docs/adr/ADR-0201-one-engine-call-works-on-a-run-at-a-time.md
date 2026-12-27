# ADR-0201: One engine call works on a run at a time

## Status
Accepted (2026-12-27). Closes loom#539. Follows ADR-0155 (how a lock is waited for) and ADR-0123 (how a process is told
from a later one with its pid).

## Context
Nothing stopped a second `resume` or `decide` on a run while one was still running. Both ran the completion suite in the
same tree. When the first to finish failed only because of the other, its failure was stored as the run's rejection,
every resume replayed it, and the run had to be abandoned. The docs tell operators to run these calls in the background,
which makes a second one easy to start.

## Options Considered
1. **A record in the Run Directory that names the call and its process (chosen).** The next call reads it, and refuses
   while that process runs.
2. **Hold the anchored directory lock for the whole call.** Rejected: it knows its owner by pid alone, so a crashed
   call could block the run once its pid is used again. It also makes a second call wait instead of refusing it.
3. **Keep the record beside the Run Directory.** Rejected: remediation keeps only the Run Directory itself out of what it
   commits when the runs root is not one of Loom's own.
4. **A lock on the whole working tree.** Out of scope: see Consequences.

## Decision
- **The record** is `call.json`: the operation, the process (pid and start time) and when it started. It is read and
  replaced under the short lock `call.lock`, and removed when the call ends. A call that crashes or is killed leaves it
  behind, for the next call to take over.
- **Who takes the run:** `start` (once its Run Directory is claimed), `resume`, `decide`, `submit`, `restart` (both runs),
  `recover-orphan` (the new run) and `abandon`, for every program. `submit` is one of them because it drives the run on.
- **Who does not:** the harness hooks that capture an agent's result, `correlate`, the reads (`status`, `inspect`), and the
  operations that write only the State File (`disposition`, `raise-time-limit`, `reopen-task` and the like). Agents finish
  while a call runs, and their results must not be lost.
- **A second call is refused at once.** The message names the operation, the process and since when, and says how to
  end that call. Nothing of the run is changed.
- **A holder known to be gone never blocks.** The next call takes the run over and says so on stderr
  (`run-call-taken-over`), because a check the lost call started may still run.
- **When it cannot be told** whether the holder runs, the call is refused, even if that holder has in fact ended. The same
  holds for a record that cannot be read, for whatever reason: no permission, a read error, a symlink or a directory in its
  place, too long, not a record. The message names the file, which a person can remove in a minute, and a second suite can
  cost the run. A record without content is what a power loss leaves, and counts as none.
- **`abandon`** is refused only while the holder is known to run: an abandoned run must not go on publishing or
  committing. The message gives the `kill` command. Where that cannot be told, `abandon` goes ahead, so that such a run
  can still be ended, and says on stderr that a call may still be working on it (`run-call-forced`).
- **An abandonment is looked for twice,** when the run is bound and again once it is taken, by every operation but
  `abandon`. So a run abandoned in between is not advanced.
- **Without a record.** Some Run Directories take no new file: this process has no permission to write there, the
  filesystem is read-only, or the directory is gone. Nothing could be stored there either, so the call goes on without a
  record, says so on stderr (`run-call-unrecorded`), and only reads or fails by itself. No lock can be made there, so a
  record that is there is read without one, and decides as it does elsewhere: a running holder still refuses the call.
  `abandon` also goes on without a record when it cannot replace one that nobody can read.
- **Everything else refuses,** `abandon` included: a full disk, or a lock that cannot be taken in a directory that does
  take files.

## Consequences
- An older engine ignores the record. It reads a run that has one as before, with one exception: it does not accept a
  replacement run for `restart` or `recover-orphan` in which a crashed call left its record.
- An older engine does not look for the record either, so it does not refuse a second call.
- Two different runs in one tree, such as a remediation beside a Wave Gate, are not kept apart.
- Ending a call does not end the check it was running: a check has a process group of its own.
- Where the start of a process cannot be read (macOS), a later process with the pid of a crashed call looks like that
  call. The message says which file to remove then.
- On two machines or in two process namespaces that share a runs root, a holder looks gone to the other side.
