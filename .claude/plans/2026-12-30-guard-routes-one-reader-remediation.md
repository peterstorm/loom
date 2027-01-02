# Remediation: printed text, stdin routes and expansions each have one bounded reader

Source review: `rf-routes-a-1`, three criticals, each upheld 3 to 0.

## Root causes and invariants

1. **Printed text.** The words of a bare `printf` format were joined with blanks. `core/shell-printed-text.ts` reads
   the format once and uses it again until no word is left. A format it cannot model is unread, and both guards refuse
   that where a shell gets it.
2. **A compound's stdin.** Compounds had their own, shorter list of sources than simple commands. `stdinTexts` is the
   only answer for both, for every redirect form, here-documents and pipes.
3. **Allocation before charge.** A product of two lists was built whole and then cut. A product is bounded or charged
   before anything is built, in every builder both guards use.

## Siblings

The route table is generated: producers × routes to a shell's stdin × shapes of the consumer. The other builders
(sequences, spliced variables, directory moves, folded paths, brace pairing) were checked with worst-case texts of 16,
64 and 256 KB, and none runs away.

## Evidence

- Red first: `printf uses its format again until no word is left`, `a text that reaches a shell's stdin is judged as
  the typed line`, and `joins no more than it has room for, however long the word`.
- The recorded commands were judged again: three newly refused, none newly allowed.
- The check `project:guard-routes-one-reader-repair` runs these suites.
