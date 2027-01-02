# Remediation: a route the detailed reading misses is refused

Source reviews: `rf-routes-b-1` and `rf-routes-b-2`, three criticals, each upheld 3 to 0.

## Root causes and invariants

1. **A here-document's delimiter ran on past `;`,** and a copied descriptor in the plain spelling was not seen as one.
   A delimiter is one word of bash's, and a copy of an unknown descriptor is unread.
2. **Any word before a redirect was taken as its descriptor.** One parse of a redirect says what its descriptor is: a
   number or `{name}`.
3. **Only here-documents knew that a loop with `read` and `eval` runs what it reads.** One function answers who runs a
   stdin, for every route.

## The class

These are routes that a detailed reading of shell can always miss. `core/shell-loose-texts.ts` is a net under it: on a
line that runs text as a program, a literal text that names guarded state or a refused operation, and that the detailed
reading did not judge itself, is refused. A missed route then costs a refusal.

## Evidence

- Red first: the delimiter and descriptor tests in `shell-heredoc.test.ts` and `shell-redirects.test.ts`, and the route
  product in `shell-nested-programs.test.ts`.
- With the function that answers who runs a stdin stubbed out, the net still refuses every write of the product.
- 69 of about 335,000 recorded commands are newly refused, none is newly allowed.
- The check `project:guard-routes-net-repair` runs these suites.
