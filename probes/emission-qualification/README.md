# FR-002 qualification probe — exact-route schema qualification (emission)

> Frozen evidence, 2026-12-28. Current behaviour: [Model profiles and calibration](../../docs/model-profiles-and-calibration.md#emission-routes-and-qualification).

**Spec:** `.claude/specs/2026-09-16-grammar-constrained-decoding/spec.md` (FR-002, AS-023, SC-007, AD-2)
**Qualified route:** `desktop-vllm` (vLLM) · model `deepseek-v4.1-flash-1214-duo-tp2` · each schema's digest below
**Run:** `node probes/emission-qualification/probe.mjs --model <served model>`, with `recordings/` emptied first (fixtures first: `npx tsx probes/emission-qualification/gen-fixtures.mts`). The run exits nonzero whenever `probe-report.json` records an error, including every malformed SSE chunk in a captured stream (a phase with one draws no raw-argument conclusion).
**Code:** `probe.mjs` (driver: proxy, phases; the Pi RPC child comes from the shared `../lib/rpc-child.mjs`) · `probe-analysis.mjs` (pure stream assembly, phase analysis, classification, exit status) · `fixture-manifest.mts` (pure manifest derivation, detectors pinned) · `gen-fixtures.mts` (writes `fixtures/manifest.json`) · `qual-extension.ts` (child extension)
**Tests (no network):** `probe-analysis.test.mjs` (over `recordings/` and synthetic streams), `fixture-manifest.test.ts` (the committed manifest is byte-identical to its generator's output), `../lib/rpc-child.test.mjs` (the shared RPC-child bus and lifecycle against a fake `pi`); all run in the engine suite.
**Date:** 2026-12-28 · **Pi:** 1.10.0 · **Raw evidence:** `recordings/` (20 wire requests and responses, verbatim, and `probe-report.json`)

The provider is named `desktop-vllm` and speaks vLLM's API; the container that serves this model runs the Flare engine (image `flare-0.7.9`).

**Replaces** the evidence of 2026-09-19 for `glm-5.3-flash-spark-tp2-v14` (Pi 0.83.0, four schemas), which the desktop no longer serves. That record and its recordings are in Git at `7af64a23`; the feasibility record of the feature describes them.

## Method

A recording proxy sits between the probe child and the real server; the
child registers the five REAL emission tools — the frozen registry's exact
bytes, the production registration shape, and `constrainedSampling:
{ type: "json_schema", strict: "prefer" }` — so every captured request carries
the schema and request shape production will send. Tool names differ in one
place: the judge and refutation tools keep their production names, while
reviewer v2/v3/v4 (one production name, three schema versions) register as
`loom_emit_reviewer_payload_v2`/`_v3`/`_v4` so all exist at once
(`probeRegisteredToolName` in `qual-extension.ts`, which the manifest's
`registeredToolName` derives from). Per schema: an acceptance call (canonical fixture minted
by `schema.parse`, never hand-authored) and a violation-temptation call, plus
a **direct-enforcement stage** that reuses the exact wire tool def, forces
`tool_choice`, and demands the violating arguments — model cooperation is
irrelevant there; the sampler alone decides whether schema-invalid arguments
are representable.

## Recorded verdicts

| Schema | Digest | Accepted (HTTP) | Wire parameters = frozen bytes | Canonical fixture emitted at the first call | Violation through, unforced (HTTP 200) | Violation through, forced |
|---|---|---|---|---|---|---|
| reviewer v2 (10.0 KB) | `sha256-3ac33953…` | **yes** (200) | **yes** | **yes** (`001`) | **yes** (unknown key, `002`) | no call (HTTP 500, `004`) |
| reviewer v3 (14.6 KB) | `sha256-515ed14d…` | **yes** (200) | **yes** | **yes** (`005`) | **yes** (unknown key, `006`) | **yes** (unknown key, `008`) |
| reviewer v4 (9.1 KB) | `sha256-a9ecdca8…` | **yes** (200) | **yes** | **yes** (`009`) | **yes** (unknown key, `010`) | **yes** (unknown key, `012`) |
| judge v1 (1.8 KB) | `sha256-3f590e9f…` | **yes** (200) | **yes** | **yes** (`013`) | **yes** (`score: 12`, `014`) | **yes** (`score: 12`, `016`) |
| refutation v1 (1.4 KB) | `sha256-766a0dee…` | **yes** (200) | **yes** | **yes** (`017`) | **yes** (`verdict: "partially_upheld"`, `018`) | no call (HTTP 500, `020`) |

`strict` was **not on the wire** for any tool. Pi 1.10.0 sends it only to a
provider whose model entry declares `supportsStrictMode` ("OpenAI compatibility
alone does not imply strict JSON-schema tool support", pi-ai
`openai-completions`), and the operator's entry declares none. The preferred
request therefore resolves to "no strict flag" and still goes out, the outcome
ADR-0012 chose `prefer` for. Whether this server would honour the flag was not
tested.

## Classification (AD-2 vocabulary)

**Route = UNCONSTRAINED EMISSION for tool arguments.** Each schema let a
schema-invalid call through at HTTP 200. **The engine stays authoritative**
(FR-003/FR-006/FR-010/FR-012 — engine parsing, issuance joins, and the
request-slot budget unchanged). No route is extraction-only: nothing was
rejected.

The report's own `classification` strings read only the forced stage when it
ran, so four of the five say "inconclusive": twice because the server answered
HTTP 500 ("required tool choice was not satisfied"), twice because its
reviewer arguments carried the unknown key and so are not schema-shaped. The unforced
stage settles those four. Production never forces `tool_choice`.

## Pi-side gates observed working (AS-018 adjacent evidence)

- Execute round-trip achieved for all five schemas: canonical emission →
  execute → terminating acknowledgment, in one model request each.
- Pi's client-side `validateToolArguments` refused all five violations with the
  field named (`probe_violation: unknown field`), fed the error back as a tool
  message, and the model ended the turn (`finish: stop`): one extra request per
  violation (`003`, `007`, `011`, `015`, `019`). Loom's request-slot accounting
  sits outside this loop.

## Limits

- One recorded run, thinking level `low`. A second run the same day (not retained)
  gave the same unforced results for all five schemas, and its forced stage let all
  five violations through, so the two HTTP 500s are intermittent.
- It shows what the route accepts and lets through. It is no measure of review
  quality, latency or how reliably the model calls the tool in a real review
  (AD-11 calibration).

## Requalification triggers (per AD-2)

- Any served-model switch (the route identity is
  `(desktop-vllm, <served model id>, <schema digest>)`).
- Any frozen-schema change (digest moves).
- Any pi upgrade that changes tool serialization or the resolver's
  strict-sampling behavior.
- No cloud route is qualified.
