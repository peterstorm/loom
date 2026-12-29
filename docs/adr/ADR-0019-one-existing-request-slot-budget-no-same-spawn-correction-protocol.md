# ADR-0019: One existing request-slot budget; no same-spawn correction protocol

## Status
Accepted

Amended 2026-12-28. The row for one refused call never applied to a real one. The Pi tool refuses by throwing
([ADR-0013](ADR-0013-model-initiated-emission-terminating-success.md)), Pi records that as a failed result, and both
transcript adapters reported a failed result as an incomplete observation. So the attempt was lost although the child
had answered in its final message, as its instruction tells it to. A failed call is now observed as itself. The decision
is unchanged; two rows below say what it covers. Only an attempt that was issued the tool gains by it: a call seen under
extraction-only authority, which is every attempt under Claude Code, is refused as unexpected, failed or not.

Amended 2026-12-28, by the user's decision. **A corrected call counts.** When every call before the last one failed, and
the child was told so before it made the last one, the last call is the child's: its arguments are the answer when it
succeeded, and the final message is when it failed too. Until now any second call lost the attempt. Pi hands a failed
call back to the model with its error, which asks for exactly that second call. The two objections to option 2 are met:

- *Nothing is superseded silently.* A call that succeeded is never replaced: a call after it, whatever comes of that
  one, is still an ambiguity, because the child may have been changing its answer. A corrected call's own refusal is
  kept in the source record beside the accepted payload.
- *Order is evidence only where it is certain.* The rule compares two places in one transcript, that of the result that
  told the child of the failure and that of the next call. Calls of one message do not correct each other, since the
  child had been told nothing when it made them.

The instruction stays as it is: it names one call, and the final message after a refusal. Both ways out of a refusal are
accepted, and one is taught. The attempt budget and every other row are unchanged.

## Context
Grammar-constrained decoding gives a producer Agent (reviewer v2/v3, judge verdict, refutation verdict) a second way to hand its payload to the engine. It can call a per-kind emission tool, or it can write the existing final message that the unchanged extraction parser reads. Either path can fail. Engine argument admission can refuse a tool call: the live route is classified as *unconstrained emission*, and frozen JSON Schema does not enforce Zod refinements, byte bounds, canonical paths or issuance joins. Extraction can also fail on a malformed final message. The engine already bounds semantic failure with request-slot attempts: attempt 1, then one fresh engine-issued attempt-2 spawn, and attempt 2 is terminal.

The original Spec and Plan described a separate emission retry budget. That wording was never coherent with the rest of the design. The retained duplicate policy (FR-007) makes two distinct emission calls in one issued attempt an ambiguity rejection, whatever their validity or the final message. So a "correction" protocol that tells the child to call the tool again inside the same spawn guarantees a rejection rather than a recovery. A second counter would also need its own lifecycle: who issues it, how it is persisted, and how it interacts with attempt identity, publication and replay. None of that was specified or implemented. Pi's in-child validation-retry loop (tool-role error feedback, then a re-prompt) can still produce a second call on its own, so the engine cannot rely on the model to behave.

The engine needed one rule for how emission-path and extraction-path failures map onto retry consumption. The rule had to be deterministic and engine-authoritative, keep both causes for diagnostics, and never invent a successful fallback.

## Options Considered

1. **Separate emission retry budget (the original Spec/Plan wording)**
   - Pros: Emission failures do not spend the extraction attempt. In principle the model gets more chances to produce valid tool arguments.
   - Cons: Needs a second counter with its own issuance, persistence, replay and terminal semantics, and none of these exist. Two counters can each permit the other to continue, so the worst-case number of model requests is unclear. Calibration cannot attribute retries to a single cause. Same-spawn retries collide with the duplicate-ambiguity rule (FR-007).

2. **Same-spawn correction protocol (tell the child to re-call the tool after a refusal)**
   - Pros: Recovery is cheap, with no new spawn. It matches Pi's native validation-retry behavior.
   - Cons: A second distinct call in one issued attempt is ambiguity by the retained duplicate policy, so the instruction guarantees rejection. Relaxing the duplicate policy to allow "last call wins" would let an earlier refused or valid payload be silently superseded. It would also make source selection depend on call ordering, which the transport does not reliably guarantee.

3. **Treat any emission refusal as an attempt failure, with no extraction fallback**
   - Pros: Simplest selection policy. Exactly one source per attempt.
   - Cons: A usable final message gets discarded, so a recoverable situation becomes a consumed retry. This turns the unconstrained-emission route into a regression against extraction-only behavior. It also breaks the containment law (FR-010) for the single-refused-call case.

4. **One existing request-slot budget, with separate diagnostic causes (chosen)**
   - Pros: No new lifecycle. Attempts 1 and 2 already have issuance, persistence and terminal semantics. A single refused call can still be recovered through the unchanged final-message extraction at no retry cost. Both causes are kept in the typed outcome. The duplicate policy stays strict and unambiguous.
   - Cons: A model that ignores the "do not re-emit" instruction loses the attempt, even if its second call or final text was valid. Emission and extraction failures compete for the same two attempts.

## Decision
**Emission and extraction rejection share the existing semantic request-slot attempts 1 and 2, with separate diagnostic causes and no separate retry counter. This supersedes the original separate-emission-budget wording in the Spec and Plan (now FR-006/FR-007).**

The pure selection kernel in `engine/src/core/emission-ingestion.ts` applies this once per issued attempt. It works over the closed `EmissionObservation` from `harness-capture.ts` (`absent` | `single-call` | `failed-call{reason}` | `multiple-calls` | `unusable{reason}`, as ADR-0018 defines it). It checks every observed call, corrected ones included, against the issued binding (request, kind, version and schema digest). The fold tells distinct tool-call identities apart and says which call, if any, is the child's. The shared decision maps `multiple-calls` to the `duplicate-emission-call` selection outcome, and maps an `unusable` observation or a misbound call to the `observation-refused` selection outcome. Those two names are selection outcomes, not observation arms. `selectCanonicalPayload` returns one tagged outcome from it, for every kind since ADR-0212 (before, verdicts had a selection of their own over the same decision). Callers never re-derive the policy.

| Observation in one issued attempt | Selection outcome | Attempt effect |
|---|---|---|
| Zero emission calls | `final-message-extraction`: existing extraction result unchanged | Accept if usable; otherwise one existing rejection |
| One complete, correctly bound call; engine admits arguments | `emission-tool-arguments`, regardless of final text | Existing issuance joins still decide admission |
| One correctly bound call that failed, or whose arguments the engine refuses; extraction usable | `extraction-over-refused-call`, retaining the refusal: the engine's own, or `failed-call` with what the failed result said | Accept; no retry consumed |
| One refused call; extraction unusable | `refused-call-no-fallback`, carrying both causes | One rejection, not two |
| Failed calls, and a last call made after the child was told of each failure | The last call decides as the only call would, by the three rows above. The earlier refusals are kept | As in those rows |
| Any other two distinct calls (one of them succeeded before the last, both in one message, or identical arguments under different call IDs) | `duplicate-emission-call` ambiguity, even with valid final text | One rejection |
| Exact replay of one transport call observation | Collapses to the same single observation | No additional consumption or publication |
| Wrong request/kind/version, contradictory or incomplete observation | `observation-refused`: typed refusal, never reclassified as absence | Existing evidence/infrastructure classification at the boundary; no invented fallback |
| Startup/transport infrastructure unavailable | No semantic payload decision | Existing infrastructure recovery at the same attempt |

Invariants:

- **Bounded attempts.** A semantic rejection at attempt 1 permits one fresh engine-issued attempt-2 spawn. A rejection at attempt 2 is terminal. No emission path mints an attempt.
- **No post-admission fallback.** A source selected as emission and then rejected by a downstream issuance join (reviewer protocol admission, verdict criterion/lens/roster bindings) does not fall back to final text.
- **Instruction is advisory, the engine is authoritative.** Emission-enabled instructions tell the Agent not to re-emit within a spawn. After an argument refusal, the Agent may finish with the documented final-message fallback. The engine still tells calls apart and judges validity if the model ignores this.
- **Containment law.** With zero emission calls, or with correctly bound calls of which the child's last failed or is refused by the engine and extraction selected, the extraction result equals the existing parser's result on the same final candidates. No no-op-equivalence claim is made for duplicate or misbound calls. Property tests in `engine/tests/core/emission-ingestion.test.ts` assert those rejection outcomes explicitly. They are not skipped under a universal containment test name.
- **Separate causes, one counter.** Diagnostics keep the emission refusal and the extraction failure as distinct typed causes for observability and calibration, while consumption is counted once.

## Consequences

**Positive:**
- There is no new lifecycle, persistence format or terminal state. The worst-case number of semantic attempts per request is still two.
- A single bad tool call on an unconstrained route is recoverable at zero retry cost when the final message is usable, so emission is never worse than extraction-only for that case.
- Selection is a total, pure function over a closed observation type. Every row above is a distinct tagged outcome that the reviewer and verdict paths consume, which keeps it testable with property tests and no mocks.
- The duplicate policy stays strict where two calls could each be the answer. There is no silent "last call wins": only calls that failed are corrected, and their refusals are kept.
- Calibration can attribute failures to emission versus extraction without double-counting attempts.

**Negative:**
- A model that calls again after a call that succeeded, or twice in one message, loses the attempt even when its final text is valid. This is accepted: the instruction and the attempt-2 spawn are the mitigations. *(Until 2026-12-28 this held for a corrected call too, which Pi's in-child validation-retry loop causes without any model intent.)*
- Emission and extraction failures compete for the same two attempts, so a flaky emission route reduces headroom for extraction-only recovery.
- The containment law covers only the zero-call case and the cases where the child's last call was refused. Duplicate and misbound observations deliberately behave differently from extraction-only operation, and documentation must say so rather than claim universal equivalence.
- The Spec and Plan history carries superseded separate-budget wording. Readers have to follow the 2026-09-19 revision log and this ADR to find the current rule.
