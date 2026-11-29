# ADR-0108: A TypeScript skeleton binds overloaded and generic call signatures

## Status
Accepted (2026-11-29). Amends ADR-0049, ADR-0053 and ADR-0055. Implements loom#274.

## Context
Stage-two resolution (`resolveBindings` in `engine/src/core/skeleton/resolve.ts`) only binds an alias that the frozen types surface reads as a non-generic function. `aliasShapeOf` in `ts-surface.ts` refused two TypeScript shapes that a skeleton can bind:

- **An overloaded alias**, whose type is a type literal of call signatures only: `type ClassifyFn = { (r: A): X; (r: B): Y }`. It read as `not-a-function`.
- **A generic call signature**: `type RefusalOfFn = <F extends Fault>(f: F) => Refusal<F>`. It read as `generic-alias`, because the function type's own type parameters counted as well as the alias's.

The canonical TypeScript skeleton is `export const name: Alias = () => { throw … }`. That arrow's return type is inferred as `never`, and it takes no parameters, so it is assignable to every overload and to a generic call signature. It is assignable to an assertion signature (`asserts x is T`) too, but not to a type-predicate signature (`x is T`), because no arrow without a predicate return is a type predicate (TS2322). ADR-0055 said "generic function aliases cannot be skeletoned". That holds only for an alias that declares type parameters itself (`type Mapper<T> = (value: T) => T`): the skeleton's bare `: Mapper` annotation needs type arguments (TS2314). It also holds in Java, where a lambda cannot implement a generic method.

Both shapes are how a contract makes a misuse impossible. The overload keeps one grant's failure from classifying as another's. The generic ties each refusal's reason to its fault's kind. Both were refused when a Wave started, after the Acceptance Freeze. The only way forward was a Contract Revision that flattened the frozen types and gave up the invariants they carry. In the Fugue agent-identity plan, Wave 3 could not spawn because two CT-2 aliases had these shapes.

## Options Considered

1. **Read both shapes as function aliases; only an alias's own type parameters make it generic (chosen).**
   - Pros: the refusal matches what the compiler refuses. Frozen contracts keep their overloads and generics, and the skeleton bytes are unchanged.
   - Cons: an overloaded alias has no single arity. The surface records the widest signature's, which only the Java generator reads.
2. **Keep the refusal and document a Contract Revision as the remedy.**
   - Cons: every contract that encodes an invariant in an overload or a generic signature has to weaken it after the freeze.
3. **Also read a callable interface as a function alias.**
   - Cons: a later declaration of the same interface merges members into it, so a call-signature-only interface does not prove the throwing arrow is assignable. Reading it needs every declaration of the name. A type alias cannot merge.

## Decision
**A TypeScript type alias binds when its type is a function type, or a non-empty type literal whose members are all call signatures, and no signature returns a type predicate. It is `generic`, and refused as `generic-alias`, only when the alias declaration itself has type parameters.**

- `aliasShapeOf` in `engine/src/core/skeleton/ts-surface.ts` reads the alias's call signatures through `callSignaturesOf`. It strips parentheses but not `Readonly<…>`. A literal holding any property, method, construct or index member is `not-a-function`. So is an empty one.
- A call signature's own type parameters do not make the alias generic. An overloaded alias's `parameterCount` is its widest signature's.
- A signature returning a type predicate (`x is T`, `this is T`) makes the alias the `type-predicate` shape. Resolution refuses it as `predicate-alias`, naming the alias, the binding file and the types file. This refusal was missing before this ADR: such an alias passed stage two and its skeleton did not compile. An assertion signature binds.
- An interface, callable or not, stays `not-a-function`.
- Java is unchanged. A bindable Java alias is still a non-generic interface with one non-generic abstract method (ADR-0054).
- The generator, the conformance judge and the problem renderers are unchanged. The `generic-alias` diagnostic now names only an alias a skeleton cannot annotate.
- `engine/tests/core/skeleton-binds-typecheck.test.ts` builds a full Program (tests are exempt from INV-1). For each shape it covers, it shows that the shapes `resolveBindings` accepts (plain, zero-arity, overloaded, generic-signature and assertion) yield a skeleton with no diagnostic under the strictest gates. As controls, skeletons forced onto the refused shapes fail: TS2314 for an alias with its own type parameters, TS2322 for a type predicate.

## Consequences

**Positive:**
- A frozen contract can bind consumer-facing signatures whose types make a misuse unrepresentable, with no Contract Revision.
- The TypeScript refusal is now tested against the compiler, not stated in prose.

**Negative:**
- The implementer of an overloaded alias has to satisfy every overload. That usually means a local overloaded function assigned to the bound `const`. The brief does not spell this out.
- `parameterCount` means the widest overload's arity for TypeScript, a number no TypeScript code path reads.
