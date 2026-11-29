# ADR-0109: Acceptance support modules count toward the runtime-seam check

## Status
Accepted (2026-11-29). Amends ADR-0088.

## Context
ADR-0088 refuses an Acceptance Freeze while an acceptance file does not reference a declared runtime seam, and it
reads only the file's own text. Contracts that share a production path tend to share one world builder. In the
Fugue agent-identity plan, CT-3's two acceptance files and CT-5's one all drive the same HITL world: a request
through the host's UDS proxy, the auth middleware, the run and approval handlers, the composed run-authority wiring
and service, and the Teams and webhook notifiers. CT-3 and CT-5 each declare 11 to 14 of those seams. The world
lives in one support module, the host's acceptance support/hitl-world.ts, which names every seam in code. The acceptance files name none, so
Wave 3's freeze of CT-3 was refused after the gate's advisory decision.

The rule left two ways out, and both are worse:

- Repeat a seam loader in every acceptance file, naming the seams it hands to the shared world. That is about 20
  near-identical lines in each file. Their only job would be to satisfy the check.
- Inline the world into each file again. CT-5 had just had a Contract Revision to stop exactly that duplication.

The same run exposed a hole. CT-5's Contract Revision moved its world into the support module, and nothing
refused it. `stampAcceptanceFreezes` checks seams only when it freezes a contract that is awaiting red. Neither
`reviseAcceptanceContract` nor the green re-stamp after a revision checks them. So a revision could leave a
contract's acceptance tests naming no seam at all.

## Options Considered

1. **Read an acceptance file together with its Acceptance Support Modules (chosen).** A support module is a module
   the acceptance file imports, directly or through another support module, by a relative specifier that resolves
   inside the acceptance file's own directory, when that directory lies under a test directory (`test`, `tests`,
   `__tests__`, `spec` or `specs`). A seam counts as referenced when the code of the file or of any of its support
   modules names it.
   - Pros: the shared world stays shared. Production code never lives under a test directory, so importing a
     production module never counts as naming the seams that module references. An acceptance file outside a test
     directory is read alone, exactly as before.
   - Cons: a support module can name a seam on a path the acceptance file never calls. ADR-0088 already accepts
     that a test can name a seam without exercising it, and spec-check remains the judgement layer.
2. **Follow every relative import, transitively.**
   - Cons: the acceptance file reaches production code, and production code names every seam. The check would
     pass for any test that imports anything.
3. **Declare the support modules in the plan (`**Acceptance support:**`).**
   - Cons: a new plan grammar, a new persisted field and a new State File shape. A live run needs a plan edit to
     adopt it. The directory rule already finds the same modules.

## Decision
- `acceptanceSupportModules` in `engine/src/core/acceptance-contract/support-modules.ts` is pure. It takes the
  acceptance path and a `ModuleText` lookup. It reads the relative specifiers of `… from`, `import(…)` and bare
  `import` forms, ignoring comments. It resolves each specifier as a TypeScript resolver would: an emitted `.js`,
  `.jsx`, `.mjs` or `.cjs` tries its source extensions first, and an extensionless one tries `.ts`, `.tsx`, `.js`
  and then `index` files. It follows the first readable candidate inside the support root, in breadth-first
  order, without repeats, and never lists the acceptance file itself.
- `observeAcceptanceContracts` in `engine/src/orchestration/frozen-path-observation.ts` is the shell's read. It
  observes every frozen path, then walks each acceptance file's support modules with the same function, reading
  each module no-follow, as frozen paths are read. It returns the frozen observations with the support modules'
  observations after them. The completion stamp and the Contract Revision both use it. The drift check reads only
  frozen paths, as before.
- `runtimeSeamGaps` reads each acceptance file with its support modules, walking the observations it is given, and
  each gap names the support modules it read. The refusal says
  `'<file>' and its support modules ('<module>', …) do not reference runtime seam <symbol>`. A file with no support
  modules keeps the ADR-0088 sentence.
- The seam check runs at all three points that settle acceptance bytes:
  - the contract Wave's freeze, as before;
  - `reviseAcceptanceContract`, which refuses a revision as `runtime-seam-bypassed` before recording it;
  - the green re-stamp after a revision, which refuses as the first freeze does, because a support module may have
    changed since the revision.
- Support modules are not frozen. A later change to one is not drift. The next check that runs against it is the
  next revision's, and spec-check reads the harness at every Wave Gate.

## Consequences
- Contracts can share a world builder under a test directory and still pass the seam check.
- A Contract Revision can no longer remove a contract's last reference to a seam.
- An acceptance file outside a test directory, and every existing freeze, is judged exactly as before.
- The check reads a few more files at the freeze and at a revision: the support modules, read once each per
  observation.
