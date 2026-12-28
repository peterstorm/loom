# Remediation: a reading names every program an invocation may run (loom#388)

Source review: `rf-388a`, one critical, upheld 3 to 0.

## Root cause

The reading held one mutable program source. Where shells, versions or an ambiguous word allow two readings, it kept
one and dropped the other, so a script file that a shell may run was no longer read.

## Invariant

`readInterpreter` returns every program an invocation may run. Stdin is a program exactly when it is in that list, so
a source of stdin with stdin as data cannot be written.

## Siblings

- Shell options whose meaning differs between shells keep both readings.
- A value that looks like an option is handled by one rule for whole words and for clusters.
- awk's attached program options, lua's inline program with a script, and node's print option without a word.
- One rule for a word that names a stdin descriptor, and one for whether a head is a shell.
- The sandbox-receipt reader takes the script from this reading. It had its own scan, which credited a run whose
  program came from stdin.

## Evidence

Main's reading and this one were compared over 3 million generated invocations, in the direction "main judged it, this
branch does not". Each remaining kind has a named test and a reason in `interpreter-reading.test.ts` or
`shell-inline-program.test.ts`.
