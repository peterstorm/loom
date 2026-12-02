# ADR-0122: A machine-global scan places each entry by its own TaskGraph first

## Status
Accepted (2026-12-02). Amends ADR-0024 (the live-attempt evidence `helper stop-check-plan` derives changed files from).

## Context
The subagent directory (`LOOM_SUBAGENT_DIR`, default `/tmp/claude-subagents`) is one machine-global directory. Every project's sessions keep their rosters, TaskGraph pointers and implementation-attempt sidecars in it side by side.

`helper stop-check-plan` and `helper red-then-green-status` find a Task's live attempt through `claudeLiveAttemptEvidence`. It listed every implementation sidecar in that directory and snapshotted each one. The snapshot also checks that the sidecar's recorded TaskGraph path still resolves canonically. Only then did the reader compare that path with its own TaskGraph. A sidecar whose TaskGraph had been deleted (another project's run, archived, with one sidecar left behind) failed the snapshot. That failure counted as an unreadable sidecar, so every Task of every repository on the machine read as `uninspectable` and every plan gained a "may name too few changed files" note. One stale file in one project degraded every project. The helper's own test failed on any machine holding such a file, because it read the live directory.

`observeAnyActiveSubagent`, the scan behind stale-reservation recovery, had the same order in a smaller form. A roster that could not be stat'ed made the answer `unavailable` before its pointer said which TaskGraph it served.

## Options Considered

1. **Treat a sidecar whose TaskGraph is missing as absent.**
   - Cons: this answer no longer depends on whose TaskGraph it is. A sidecar of this graph whose recorded path is gone or not canonical would read as "no live attempt", which is the fail-open answer ADR-0024 refuses.

2. **Compare the recorded path with this graph's path as strings, then snapshot only on a match.**
   - Cons: a recorded path that differs only in spelling (a symlinked directory) would be set aside although it resolves to this graph.

3. **Place each entry by the TaskGraph its own record names, and require that graph only when the entry may be this one's (chosen).**

## Decision
**A reader of the machine-global subagent directory sets aside an entry that provably names another TaskGraph before it requires anything of that graph. It fails closed only on an entry that names this TaskGraph or whose identity cannot be read.**

- `sidecarTaskGraphScope(recordedPath, scopePath, resolution)` in `engine/src/core/implementation-sidecar-scope.ts` is the one pure rule. Given where the recorded path resolves now (`resolved`, `absent`, `unresolvable`), it answers:
  - `other-task-graph` when the recorded path differs from the scope and names nothing (that graph was deleted, and its absence is not this graph's concern), or resolves elsewhere;
  - `this-task-graph` only when the record names the scope exactly and that path still resolves to itself;
  - `unplaceable` otherwise: a non-canonical spelling of this graph, or a path that cannot be resolved.
- `observeTaskGraphImplementationSidecars(canonicalTaskGraphPath)` in `engine/src/implementation-attempt-sidecar.ts` is the scan. It anchors the directory once and lists it without following links. For each entry it parses the file name (`parseImplementationAttemptSidecarLeaf`, the exact inverse of the publisher's leaf), reads and parses the record, matches it to the file-name key, and then places it. A file named like a sidecar with no valid key, an unreadable or corrupt record, and an `unplaceable` placement are reported. A sidecar removed between the listing and the read is an ended attempt. `claudeLiveAttemptEvidence` reads only this result.
- The per-Agent snapshot (`snapshotImplementationAttemptSidecar`, used at SubagentStop and by Implementation Binding) is unchanged. It reads the Agent's own sidecar, whose TaskGraph is by definition the one at stake, so a missing graph stays a failure there.
- `observeAnyActiveSubagent` skips an empty roster as before. A roster stat failure counts only once the session's pointer resolves to this TaskGraph. A roster with no pointer was already bound to no graph; it is now so even when it cannot be stat'ed.
- No reader deletes a foreign entry. The SessionStart sweep (`cleanup-stale-subagents`) already owns removal: it groups each sidecar with its session and removes the group once the session is idle past the TTL and no live TaskGraph protects it.
- The engine suite no longer reads the live directory. The global setup `tests/setup/isolated-home.ts` points `LOOM_SUBAGENT_DIR` at a directory inside the run's temp root. `DEFAULT_SUBAGENT_DIR` in `engine/src/config.ts` names the default, so the guard suites that judge commands naming the literal path pass `defaultGuardedLocations()` explicitly.

## Consequences

**Positive:**
- One project's leftover sidecar no longer degrades another project's plan or Red-Then-Green Status.
- Fail-closed is kept where it matters: a sidecar that may be this TaskGraph's and cannot be read still makes the evidence `uninspectable`.
- The scan reads without following links and holds one anchor, like every other sidecar operation.
- No test result depends on what the machine's live Loom sessions hold, and no test writes files a live engine reads.

**Negative:**
- A file with the sidecar suffix whose key does not parse used to be skipped silently in some shapes. Now it always makes the evidence `uninspectable`.
- The scan resolves each foreign sidecar's recorded path once per call. A filesystem error on another project's path (a symlink loop, a permission failure) still makes this project's evidence `uninspectable`, because it cannot prove the path is not this graph.
- Guard suites must spell the default path through `defaultGuardedLocations()`, not through the env-derived `guardedLocations()`.
