# ADR-0136: A frozen Java type is shadowed only at its own place

## Status
Accepted (2026-12-08). Closes loom#341. Amends the `shadows-frozen-adt` row of
[ADR-0058](ADR-0058-conformance-rules-syntactic-all-violations-listed.md) and AS-034 of the G2 skeletons spec
(`.claude/specs/2026-11-02-g2-skeletons/spec.md`), for Java only.

## Context
The conformance judge refused a production file that declares a type named like a frozen ADT or one of its variants
(`shadows frozen ADT`, FR-015). It compared simple names only, at any depth. Java nests types, so many distinct types
share a simple name, and the rule flagged types that were never copies of the frozen one.

alert-bridge's stateless-noc run, T38, froze `LevelContract`, whose sealed parents nest their variants:
`LevelContract.ProbeStreak.Reachable`, `LevelContract.Routing.Noc`, `LevelContract.WatchdogMemory.Observed`. The Task
also declared files with older types of the same simple names:

- `ObservationContract.OracleProbe.Reachable` and `.Unreachable`;
- `ObservationContract.RecipientGroup.Noc`;
- `ConditionRuns.Observed`, a sealed interface of observation outcomes.

They are distinct types in distinct hierarchies and predate the freeze. Frozen acceptance tests use them, so they cannot
be renamed. Each violation named no remedy, so the Task could not satisfy it, and the final attempt escalated. The
operator removed the files from the Task with `rescope-task --remove-file`, so conformance stopped judging them at all.

## Options Considered
1. **Keep simple names, add a waiver.** A Task could declare a local type as not a shadow. This adds a decompose answer
   for a rule that is wrong, and a waiver turns every real shadow into a judgement call.
2. **Match the fully qualified name.** Only a type named `LevelContract.ProbeStreak.Reachable` would shadow. A local
   copy nested in the implementation's own class (`Geometry.Circle` beside a frozen `OrderContract.Circle`) would pass,
   and that copy is the shadow FR-015 exists to catch.
3. **Match the type's place (chosen).** A Java file's top-level type plays the role the holder plays in the types
   file. A local type shadows a frozen one when it sits at the same place below its top-level type as the frozen type
   sits below the holder, or when it is itself a top-level type of the frozen name.

## Decision
- **The frozen side records the frozen types' places.** `readJavaTypesSurface` reads `frozenPlaces`: the place of
  every frozen type the holder nests, at any depth, as its path below the holder (`ProbeStreak`,
  `ProbeStreak.Reachable`). A frozen type is a frozen ADT, or a variant of a frozen sealed interface that names it in
  `permits` and that it directly extends. A nested type that is not frozen has no place, so a local type that merely
  shares its name with one shadows nothing. The type is `TypePath`, a non-empty tuple ending in the type's own name;
  the judge compares places as tuples.
- **The implementation side records enclosing names.** Each `JavaLocalType` carries `enclosing`, the simple names of
  the types it is declared in, outermost first, empty for a top-level type. A type local to a method, or declared in an
  anonymous class or an enum constant body, counts as declared in the named type around it.
- **A Java local type shadows a frozen ADT or variant** (`javaShadowing` in `core/skeleton/conformance.ts`) when
  either:
  - it is a top-level type of its file and carries a frozen name; or
  - its path below its own top-level type is a frozen type's path below the holder: `Geometry.Circle` sits at
    `OrderContract.Circle`'s place, and a `ProbeStreak` nesting `Reachable` inside the file's top-level class
    sits at `LevelContract.ProbeStreak.Reachable`'s.
- **A type of a frozen name at any other place is a different type** and shadows nothing:
  `ObservationContract.OracleProbe.Reachable`, `ConditionRuns.Observed`, and a `Reachable` declared directly in the
  file's top-level class beside a frozen `ProbeStreak.Reachable`.
- **TypeScript is unchanged.** It nests no type in a type, so a local type of a frozen name shadows it wherever it is
  declared, as before. Each language's reading owns its rule (`LanguageReading.shadowing`).
- **Re-listing is unchanged.** A local sealed type permitting two or more frozen variant names still re-lists them,
  wherever it sits. It now catches the variants a sealed hierarchy nests at a place of their own
  (`Geometry.Figure.Circle` re-lists `Shape`; it no longer also shadows `Circle`).

## Consequences
- A Task whose declared files hold older nested types that share simple names with a newly frozen contract settles
  without removing those files from its scope.
- A local copy of a frozen type is still refused: at the frozen type's own place, or as a top-level type of its name.
- A copy nested at some other place passes the shadowing rule. If it is a sealed hierarchy repeating two or more frozen
  variants, re-listing still refuses it. If it is a single record, nothing does. A bound export typed with it is still
  `retyped`, because its type is not proven to come from the frozen holder.
- The re-listing rule still compares simple names. A distinct sealed hierarchy whose variants share two or more names
  with a frozen one is still refused as a re-listing. No run has reported that case.
