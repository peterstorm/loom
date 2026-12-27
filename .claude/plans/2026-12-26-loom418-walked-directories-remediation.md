# Remediation: an rglob whose receiver is not known walks every directory the code changes to (loom#418)

Source review: `rf-418b`, one critical, upheld 3 to 0. The first repair caused it.

## Root cause

The first repair read changes of directory and path objects apart. The set an `rglob` on a name walks was then built
from the path objects alone, so a `chdir("/")` no longer counted once the code also named another path object.

## Invariant

Only the directory the code starts in may be left out of what an unknown receiver walks, and only when the code names
path objects and does not take its working directory as one. A directory the code changes to always counts.

## Siblings

Every set of directories was compared with the code before the first repair. Two more were found and fixed: a path
object written with backticks, and `chdir(Path("/"))`. A root held in a name (`top = "/"`) counts as well. A directory
the code works out (`Path("/a/b").parent`) stays a known gap, in ADR-0147 and pinned in the tests.
