# ADR-0067: Security ballots are bound to issued verifier spawns

## Status

Accepted (2026-11-09). Supersedes the "ballot attribution is self-reported" limit recorded in
`docs/security-audit.md` (Honest limits) and deferred as cores `architecture-tech-lead-4` in
review campaign 3 (`run.rf3-cores-policy`). Amends ADR-0066 D2/D3, the verification step only.
Amended by [ADR-0178](ADR-0178-an-agents-problem-report-is-typed-and-answered.md): D6 admits the sole bare
`helper report-problem` invocation before it reads the words of its statement as paths, and refuses every other command
that runs it, since nothing would record the report.
Amended by [ADR-0215](ADR-0215-a-contract-revision-can-apply-the-patch-it-records.md): D6 also refuses a subagent every
`helper revise-contract`.
Amended by [ADR-0218](ADR-0218-a-security-run-is-complete-only-on-its-critics-current-answer.md): D6 allows a subagent
`security-audit critic-brief`, which only prints, and refuses it `waive-critic`.

## Current contract

The decision as it stands after every amendment below. Implement against this
section; D1–D7 and the implementation notes are kept as history, and each item
names the note that set it. Every decision or note this section overrides is
marked in place with a one-line *Superseded by …* pointer, so no reader has to
apply the notes' "this one wins" precedence by hand.

- **Verification is a facade program** (D1). `security-verification` issues one
  `security-verifier-agent` request per brief of at most four fingerprints, frozen at `start`.
  Verifier output is captured **natively only**: `helper orchestration submit` and `correlate`
  refuse every request of a `security-verification` run (note A — the "`submit` resumes the
  program" note is withdrawn).
- **Ballots carry no identity of their own** (D2, D3). `agent`, `profile` and the binding
  come from the minted request and the capture receipt, never from the payload.
- **The persisted capture attestation is the authority, on both harnesses** (note B). Native
  capture writes one attestation per verifier attempt into the protected
  `security-capture-attestations/` store. `verify --from` imports a run only when `result.json`
  equals its evidence replay and every ballot matches its attestation. `verdicts.json` is a
  **cache**: `findings`, `status` and `publish` re-prove every cached ballot against its run and
  attestation before adjudication counts it.
- **Run naming** (note E). Runs live at
  `<audit>/verification-runs/run.verify-w<wave>-g<generation>-<id>`, where `<id>` hashes the
  brief slot ids, the first 8 hex of the ledger and findings digests, and the generation.
  `status` names the first generation whose run is absent or live; a blocked, malformed or
  unimportable run is dead, and the next generation is named. `status` also names every dead
  run with the reason it retired (`verification run <run> is retired: <reason>` in prose,
  `verification.retiredRuns` in `--json`), so a new generation is never proposed silently.
- **D6 fence, trait-derived** (note "D6 operation split", amended 2026-11-10). A subagent may run
  exactly the operations whose explicit `subagent` trait is `read-only` (read-only projections);
  every `parent-only` operation is refused. It may not write
  onto a registered run's authority entries (`core/audit-run-authority.ts`), run a CLI hook
  route, or launch a nested harness. The fence is defence in depth; the attestation is the
  proof. Each segment is judged in the directories it may run in, a bare assignment of an inert
  name writes nothing above the path it names, and Loom's read-only scripts read (amended
  2026-11-15, note K). A pattern inside a word (a `--flag=` value, a piece of a quoted script)
  is matched at or inside an authority root but never reaches an ancestor of one, a redirect
  fused to the word before it is a write, and a here-document another interpreter reads is
  judged as that interpreter's code, never as shell (amended 2026-12-13,
  [ADR-0147](ADR-0147-the-subagent-guard-reads-text-and-code-as-bash-does.md)). A word reading an inherited variable or `$PWD` is judged with its
  observed value, and the shell state Claude Code carries between Bash calls is protected
  (amended 2026-11-15, note L).
- **The registry is refreshed by every writer** (notes "Registration", D). Every writing
  `helper security-audit` operation, and `start`/`resume` of the program, registers the audit
  run before it writes, and refuses to write when it cannot register.
- **Pi subagent detection is an environment marker** (note G). `LOOM_PI_SUBAGENT=1` is set on
  Loom's own spawns; `LOOM_PI_PARENT_PID` names another process otherwise. Launch flags never
  decide the authority role. The json-mode path depends on the installed launcher copying the
  parent's environment. An unmarked process launched like a headless child gets a one-time stderr
  notice. The rules gate exempts only a provable child (amended 2026-11-10, note G): explicit
  `LOOM_PI_SUBAGENT=1`, or a headless (`json`/`rpc`/`print`) launch whose inherited marker names
  another pid; an interactive inherited process and any malformed marker are gated, and an
  interactive process the authority gate treats as a subagent gets a stderr notice.
- **Pi's parent import gate uses the persisted proof alone** (note I). It runs
  `proveVerificationSource`, the same proof as `verify --from`. The extension keeps no
  in-process witness of verification runs; its Trusted Review Witness serves Standalone Review
  only.
- **One fingerprint, one verification run** (note H).

## Context

INV-S3 says a `confirmed` claim is published only on a ballot cast from a catalog profile that
did not hunt. Today that rests on two self-reported strings:

- `loom helper security-audit verify --out <run>` reads `security-verdict` records from stdin
  (`runVerify`, `engine/src/handlers/helpers/security-audit.ts`), and `parseVerificationVerdicts`
  (`engine/src/core/security-adjudication.ts`) checks only that `profile` equals
  `catalogProfileOfAgent(agent)`.
- Whoever runs the CLI chooses `agent`. A hunter has Bash (`agents/security-hunter-agent.md`),
  so it can file a ballot on its own claim labelled `security-verifier-agent` / `refutation`, and
  adjudication counts it as independent.

The engine already proves "this output came from a spawn of role R answering request X" for the
review programs (ADR-0004, ADR-0005, ADR-0009):

- `mintAgentRequestAuthority` (`core/orchestration-contract/roster.ts`) fixes `role`,
  `modelProfile` and `harnessBinding` from the Agent Catalog at minting; the caller supplies only
  identity fields.
- Claude Code: `validate-agent-model` checks the spawned model against that binding;
  `recordClaudeSpawnCorrelation` (PostToolUse) and `resolveClaudeStopRun` (SubagentStop) bind the
  harness's own `agent_id` / `subagent_type` and the located transcript to the issued request,
  refusing a role mismatch (`claude-run-authority.ts`).
- Pi: `recordPiSpawnCorrelators` binds `toolCallId`/agent to the request, and the in-process
  trusted review witness (`pi/trusted-review-witness.ts`) refuses any captured slot it did not
  itself witness.
- `bindCapture` (`core/harness-capture.ts`) never trusts `requestId`/`attempt` from the agent.

Two gaps keep that proof from holding against a shell-capable subagent:

1. **CLI write paths.** `helper orchestration submit` and `correlate` write bytes or correlators
   into any reserved slot for any caller (`handlers/helpers/orchestration.ts`). They exist for
   harnesses without native capture, and they are reachable from a subagent's Bash.
2. **Run-directory files.** Correlators, transcripts and the security run's own documents
   (`verdicts.json`, `ledger.json`, `findings.json`, `run.json`) are ordinary files a subagent can
   overwrite; `guard-state-file` protects only `subagentDir()` and the machines directory.

The security audit is also the one review-shaped program that is NOT a facade program: it has no
issued requests, so verifier spawns carry no `LOOM_REQUEST_ID` and their stops pass through.

## Options Considered

### Option A: Verification as a registered facade program (chosen, with B)

Add a `security-verification` facade program that issues one `security-verifier-agent` request
per verification brief, captures each verifier's output through the existing native capture
path, and publishes a canonical, digest-bound ballot set. `verify` imports that published result;
stdin ballots are removed.

- Reuses issuance, minting, capture, retry (attempt 2), read coverage, the Pi witness and the
  journal unchanged — the same machinery the Refutation Panel already depends on.
- A ballot's `agent` and `profile` stop being payload fields: they are read from the minted
  request authority, so a ballot cannot carry a role or profile its spawn did not have.
- Alone it still leaves gap 1 and 2: a subagent could `orchestration submit` into a verifier slot.

### Option B: Subagent write gate (chosen, with A)

A PreToolUse gate (Claude Code `Bash`, Pi `tool_call` for `bash`) that refuses, **inside a
subagent**, every command that mutates audit or program authority: `helper security-audit` write
operations, `helper orchestration submit|correlate|decide|start|resume|abandon`, and writes or
redirections onto a registered audit run's authority paths.

- The signal is harness-supplied, not self-reported: Claude Code sets `agent_id` on PreToolUse
  only for calls originating in a subagent (`types.ts`), and SubagentStart already writes the
  active roster (`readActiveAgentRoles`) into the protected `subagentDir()`. Pi's extension sees
  the calling agent on `tool_call`.
- Subagents never need these operations: hunters call only `nonce` (read-only) and the sandbox
  script; verifiers return JSON and call nothing.
- Shell-string matching has the bypass classes `guard-state-file` already documents (eval,
  constructed command names). It is a fence, not a proof — which is why it backs A, not replaces it.

### Option C: Sign ballots with an engine-held key (rejected)

A MAC over each ballot with a key the CLI holds. Rejected: the CLI runs as the same user as the
subagent's shell, so any key the CLI can read the subagent can read. It would add a primitive that
proves nothing beyond who can run the CLI.

### Option D: Keep stdin ballots, record the caller (rejected)

Stamp the invoking agent (from the roster) onto each stdin ballot. Rejected: a CLI process cannot
tell who invoked it (no per-agent environment marker exists), and the parent legitimately pipes
ballots on the agent's behalf — the stamp would always say "parent".

### Option E: Status quo, documented limit (rejected)

INV-S3 is the audit's central claim; "holds against an honest orchestrator" is not the claim the
report prints.

## Decision

**D1 — `security-verification` is a facade program.** `ORCHESTRATION_PROGRAMS`,
`parseFacadeRegistration`, `START_PROGRAMS` and capture routing gain one kind. Start input:

```json
{ "schemaVersion": 1, "audit": { "locator": "<abs audit run dir>", "runId": "<audit runId>",
  "ledgerDigest": "<sha256>", "findingsDigest": "<sha256>" }, "wave": 1 }
```

The program authenticates the audit run (same shape as the disposition handoff's `source`),
derives the verification briefs from `findings.json` (every `confirmed` candidate not yet carrying
a bound ballot, grouped into briefs of at most N fingerprints, deterministic order), and issues one
request per brief: `role: "security-verifier-agent"`, `program: "security-verification"`, slot
`security-verification-slot:<sha256(runId, wave, fingerprints)[:32]>`. Profile and harness binding
come from minting, so every request is `refutation`. Its run directory is
`<audit>/verification-runs/run.verify-w<wave>`, outside the target by the same rule as `--out`.
*Superseded in part by note E — the run directory is `run.verify-w<wave>-g<generation>-<id>`;
by note A — verifier output is captured natively only.*

**D2 — Ballot wire without identity.** The verifier returns
`{ "schemaVersion": 1, "kind": "security-verification-result", "verdicts": [...] }` where each
verdict is `{fingerprint, vote, reason, missingFact}` — no `agent`, `profile` or `wave`. Admission
(per slot, like refutation verdicts) refuses a verdict for a fingerprint outside its brief, a
missing fingerprint, or a duplicate; malformed output gets the standard single retry.

**D3 — Bound ballots.** On `done`, the program publishes `result.json` holding, per admitted
verdict, the D2 fields plus a binding taken from authority only:

```ts
type BallotBinding = Readonly<{
  program: "security-verification"; runId: string; requestId: string; slotId: string;
  attempt: 1 | 2; role: "security-verifier-agent"; profile: LlmProfileId;   // from the minted request
  captureDigest: string;                                                     // CaptureReceipt.digest
}>;
```

`VerificationVerdict` becomes `{fingerprint, vote, reason, missingFact, wave, binding}`; `agent`
and `profile` are derived from `binding`, never parsed from a payload.

**D4 — `verify` imports, never ingests.** `helper security-audit verify --out <audit> --from
<verification-run>` reads the verification run's published `result.json`, authenticates it the
way remediation authenticates its source (program kind, run id, result digest, audit locator and
the ledger/findings digests it was issued against — a run issued against older findings is
refused), and appends its bound ballots to `verdicts.json`. Stdin ballots are refused. Because the
audit ships with this ADR, there is no unbound-ballot read path to migrate.
*Superseded in part by notes "Result authentication" and B — `verify --from` takes no digest:
it replays `result.json` from the run's evidence and matches every ballot to its persisted
capture attestation. Stdin ballots stay refused (`verify`'s input trait is `flags`).*

**D5 — Adjudication reads bindings.** `adjudicateCandidates` counts a ballot as independent only
if `binding.profile` is not a hunting profile; `huntingProfiles` is unchanged. A `verdicts.json`
entry without a well-formed binding is a parse refusal, not an unverified gap.

**D6 — Subagent write gate.** New PreToolUse handler `guard-subagent-authority` (Claude Code
`Bash`, Pi `tool_call` bash), active only when the harness identifies the caller as a subagent:

- refuses `helper security-audit {start,assign,submit,defer,merge-critic,verify,publish,disposition}`
  and `helper orchestration {start,resume,submit,correlate,decide,abandon}`;
- allows `helper security-audit {nonce,status,findings}`, `scripts/security-sandbox.sh`, and
  everything else;
- refuses writes/redirections onto a **registered** audit run's authority files
  (`run.json`, `ledger.json`, `findings.json`, `verdicts.json`, `security-findings.json`,
  `disposition.json`, `verification-runs/**`), while `agents/<owner>/{scratch,artifacts}/**` stay
  writable. `start` registers the run directory in `subagentDir()` (protected), so the guard knows
  which directories are audit runs without trusting the command line.

The refusal names the rule and tells the agent to return its result to the parent instead.
*Superseded in part by notes "D6 operation split" (the split derives from each operation's
`runtimeSkew` trait, not these lists), "Authority entries" (the protected set), "Registration"
and D (every writer registers), and F (normalisations). Amended 2026-11-10: the split reads
each operation's explicit `subagent` trait, no longer `runtimeSkew` — see "D6 operation split".*

**D7 — Docs.** `docs/security-audit.md` replaces the "self-reported" limit with the residual
limit in Consequences; the verifier agent doc drops `agent`/`profile`/`wave` from its JSON block;
the skill's running section shows `start security-verification` → spawn → `verify --from`.

## Consequences

- INV-S3 holds against a mislabelled ballot and against a hunter filing ballots: a ballot exists
  only as a harness-captured output of a `security-verifier-agent` spawn on the `refutation`
  profile, and the commands that could inject one are fenced off from subagents.
- **Residual, stated in the docs (amended):** the parent session is trusted (it runs every write
  and every capture hook). D6 is defence in depth with known bypass classes: a subagent that
  evades it can still write FILES — a transcript into a verification run, a ballot into
  `verdicts.json` — but it cannot produce an ATTESTED capture, and nothing unattested is ever
  imported or counted, on either harness. The attestations live in the protected `subagentDir()`
  (refused to Bash/helper writes by `guard-state-file`, to file tools by `block-direct-edits`, to
  subagents by D6; exclusive publish, never replaced, read fail-closed). The store's own residual
  is the fence's: a subagent that evades every Bash guard and writes a canonical attestation for a
  forged transcript by hand would be believed.
- *Superseded by note I — the persisted capture attestation proves verification runs; the
  witness stays Standalone-Review-only.* The Pi trusted review witness, which today verifies only
  `standalone-review`, is generalised to `security-verification` (same capture event shape).
- Verification costs no extra invocations: the same verifier spawns, now issued. Retries consume
  the existing per-slot budget (attempt 2), matching the Refutation Panel.
- One more facade program to keep in step with ADR-0005's driver contract; it reuses the
  refutation driver's admission/retry shape, which is its main maintenance cost.
- `verify`'s wire changes; the hunter and critic wires are untouched.

## Implementation plan

1. **Core (pure):** `core/security-verification.ts` — brief derivation, slot identity, the D2
   parser, admission per brief, the D3 `BallotBinding` and result builder. `security-adjudication`
   switches `VerificationVerdict` to D3 and reads `binding.profile`. Property tests: no verdict
   outside its brief is admitted; every admitted ballot's profile equals its minted request's;
   brief derivation is deterministic and covers every unbound confirmed candidate exactly once.
2. **Facade program:** registration, start-input parser, driver (issue → capture → admit → retry →
   publish), modelled on `wave-refutation.ts`; `capture-orchestration-result` and Pi
   `review-run-authority` route the new program; extend the trusted witness. *(Superseded by note
   I: the witness is not extended.)*
3. **Shell:** `verify --from` (authenticate + import), remove stdin ballots; `start` registers the
   run in `subagentDir()`.
4. **Guard (D6):** `handlers/pre-tool-use/guard-subagent-authority.ts` + Pi `tool_call` twin, wired
   in `hooks/hooks.json`; table-driven tests for allowed/refused commands, subagent vs parent
   caller, registered vs unregistered run paths, and the documented bypass classes as known gaps.
5. **End to end:** the handler test drives hunt → `start security-verification` → native capture
   fixture (`tests/fixtures/standalone-native-capture.ts` pattern) → `verify --from` → publish;
   plus refusal tests: stdin ballots, stale findings digest, a hunter-role capture into a verifier
   slot, a subagent `verify`.
6. **Docs:** D7, the agent docs (verifier JSON block is test-bound), and ADR-0066's D2/D3 note.

## Implementation notes

Steps 1, 2, 3 and 5 landed in `core/security-verification.ts` (pure),
`handlers/helpers/programs/security-verification.ts` (driver),
`handlers/helpers/security-audit-run.ts` (the audit read seam shared by the CLI and the
program) and `handlers/helpers/security-audit.ts` (`verify --from`, `status`, `start`).
Step 4 landed in `core/subagent-authority.ts` (pure decision),
`handlers/pre-tool-use/guard-subagent-authority.ts` (Claude Code) and
`pi/subagent-authority-gate.ts` (Pi, with the parent's import check below); step 6 in
`docs/security-audit.md`, the skill, the command and the agent docs.
Where the code forced a choice the ADR left open, or a deviation, it is recorded here.

- **Eligibility and briefs.** A candidate is eligible when it is `confirmed` in
  `findings.json` and no ballot in `verdicts.json` names its fingerprint (any wave).
  Eligible fingerprints are sorted and cut into consecutive briefs of at most
  `MAX_BRIEF_FINGERPRINTS = 4`: small enough that a verifier reads every trace, a quarter
  of the spawns one-per-claim would need, and a malformed answer retries only its own
  brief. The briefs are frozen in the registration at `start`; resume never re-derives
  them from a `verdicts.json` that may have moved.
- **Run name (deviation).** *Superseded by note E.* The run directory is
  `<audit>/verification-runs/run.verify-w<wave>-<id>`, not `run.verify-w<wave>`: `<id>` is
  the first 12 hex of the SHA-256 of the brief slot ids (which bind audit run, wave and
  fingerprints). A program registration is immutable, so a fixed per-wave name would make
  a run refused as stale — or a second claim set in the same wave — permanently block its
  replacement. The program refuses any name other than the derived one, and any runs root
  other than the audit's own `verification-runs/`. `start` creates that runs root
  (`orchestration start` never creates one).
- **Start command.** No new operation: `status` (and `status --json`, field
  `verification`) prints the exact `helper orchestration start security-verification
  --runs-root … --run …` command with its D1 input on a here-document, and the follow-up
  `verify --from`. The operation table is unchanged except `verify`'s input trait, which is
  now `flags`; a stdin payload is refused with a pointer to the new flow.
- **Result authentication (stronger than a digest).** `verify --from` does not take a
  caller-supplied digest. It (1) requires the run to be a registered
  `security-verification` program under this audit's `verification-runs/`, (2) applies the
  pure import rule — result describes the registration (run id, registration digest,
  audit, wave), the audit's current locator/run id/ledger/findings digests equal the
  issued ones, the ballots cover exactly the registered fingerprints, and a re-import is
  idempotent while a partial one is refused — and (3) replays the run's outcome from its
  captured evidence and requires `result.json` to be byte-identical to that replay. A
  hand-edited `result.json` is refused even when it is internally consistent.
- **Driver shape.** The program keeps no checkpoint: every drive recomputes each slot's
  decision (`decideVerificationSlot`) from the durable batch receipt, captures and capture
  rejections, so `verify --from` replays exactly what the driver decided. A refused
  attempt 1 gets one attempt-2 retry, published through the Refutation Panel's
  `recoverOrPublishRefutationRetry` and told the admission diagnostic; a refused attempt 2
  blocks the run with the new `security-verification-blocked` diagnostic. A run whose
  audit moved blocks rather than spawning. Slots already on record are read back as
  history (ADR-0023), never re-minted.
- **Ballot shape.** `verdicts.json` holds exactly the D3 shape
  (`fingerprint, vote, reason, missingFact, wave, binding`); `binding.profile` must be a
  catalog profile, `binding.role` `security-verifier-agent`, `binding.program`
  `security-verification`, and one request may cast at most one ballot per fingerprint.
- **Capture routing.** Claude needs no new branch: the request-bound SubagentStop path is
  generic once the registration parses, and the existing correlator role check refuses a
  hunter-role spawn answering a verifier request. Pi classifies a verifier request as
  `security-verification-extraction` (the archived no-schema claim: no emission tool,
  final-message extraction) in `authenticatePiIssuedReviewRequest`, which spawn admission
  and capture share. `orchestration submit` into a verification run resumes the program
  (the parent path for harnesses without native capture; D6 fences it from subagents).
  *Superseded in part by note A — `submit` and `correlate` refuse every verification request.*
- **Pi witness.** *Superseded by note B, then removed by note I.* `createTrustedReviewWitnesses`
  gained `verifySecurityVerification`,
  which proves a named run from the session's in-process witnesses (every captured slot
  witnessed with identical authority and bytes, `result.json` equal to the witnessed
  replay). `verify --from` is a separate CLI process and cannot consult it, and the
  review-authority bridge is an in-process publication for harness consumers, not a CLI
  check — so the Pi `tool_call` chain calls it: `piParentVerifyWitnessDecision`
  (`pi/subagent-authority-gate.ts`, wired in `pi/extension.ts` beside the D6 gate) reads
  every `helper security-audit verify` invocation in a PARENT bash call with the guard's
  own command walker (`securityAuditVerifyInvocations`, `core/subagent-authority.ts`: the
  same heredoc/substitution/`bash -c`/`eval`/`xargs` traversal and helper recognition),
  reads `--out`/`--from` with the CLI's own `argumentValue`, places the run with the
  CLI's own `parseRunDirectoryReference(verificationRunsRoot(out), from)`, and blocks the
  call when the witness refuses (an unwitnessed slot, a slot of another session, an
  altered `result.json`). An invocation whose arguments the shell completes at runtime, a
  relative `--out`, or a relative `--from` path is blocked rather than guessed (the
  `status`-printed command is absolute). Claude Code is unaffected; its residual stays the
  D6 fence. Residual on Pi: the witness lives in the extension process, so a session that
  restarts between the captures and the import cannot prove that run, and since the run
  name derives from its briefs, `status` names the same run until the ledger or findings
  change.
- **Registration (amended).** Every WRITING `helper security-audit` operation registers
  the audit run with the subagent write guard's registry (`registerSecurityAuditRun`):
  `start` after its fresh documents land (as before), every other writer BEFORE it writes
  (`refreshRunRegistration`, `handlers/helpers/security-audit.ts`). Registration is
  idempotent, so a registry wiped mid-audit (the subagent dir under `/tmp` cleaned) is
  rebuilt by the next write, and an operation whose run cannot be registered fails without
  writing. A read-only projection registers nothing.
- **D6 operation split (amended).** D6 lists specific operations; the implementation
  derives the split instead, from each helper's operation table
  (`handlers/pre-tool-use/subagent-authority-operations.ts`): an operation whose
  `runtimeSkew` trait is `available` is a read-only projection a subagent may run; every
  other operation writes run state and is refused, as is an operation name the guard
  cannot resolve statically. A new operation is classified by the trait it must declare,
  never by a copied list. At this writing the split is — `security-audit` allowed:
  `findings`, `nonce`, `status`; refused: `assign`, `defer`, `disposition`,
  `merge-critic`, `publish`, `start`, `submit`, `verify`. `orchestration` allowed:
  `brief`, `inspect`, `status`; refused: `abandon`, `attest`, `complete`, `correlate`,
  `decide`, `recover-orphan`, `remediate`, `reopen-task`, `restart`, `resume`, `start`,
  `submit`. This is a superset of D6's lists (it also refuses `attest`, `complete`,
  `recover-orphan`, `remediate`, `reopen-task`, `restart`).
  *Amended 2026-11-10: the split now reads an explicit `subagent: "read-only" | "parent-only"`
  trait each operation declares beside `runtimeSkew` (a separate fact: skew availability is not
  subagent authority); the lists above are unchanged.*
  *Amended 2026-12-29: `security-audit` also allows a subagent `critic-brief`, which only
  prints, and refuses it `waive-critic`
  ([ADR-0218](ADR-0218-a-security-run-is-complete-only-on-its-critics-current-answer.md)).*
- **Authority entries (amended).** The run directory's entry names have one owner,
  `core/audit-run-authority.ts`, imported by the CLI, its read seam, the disposition
  handoff and the guard. The protected set is every run document plus both facade runs
  roots the audit names: D6's list, the lens selection, the derived prose and
  `standalone-disposition.json`, `verification-runs/`, and `disposition-runs/` (the
  `standalone-disposition` runs root the handoff command names — a forged remediation run
  is forged authority too). A test drives a whole audit through the CLI and checks the
  guard refuses a write onto every entry it left.

### Implementation notes (amended — second review round)

The adversarial review of the first implementation found that its security rested on
shell-string matching. This round moves the proof onto the DATA path; the D6 fence stays as
defence in depth. Where a bullet below contradicts one above, this one wins.

- **A — no CLI write into a verifier slot.** `helper orchestration submit` and `correlate`
  refuse every request whose program is `security-verification` (`verifierSlotRefusal`,
  `handlers/helpers/orchestration.ts`): verifier output is captured natively only. The
  "`orchestration submit` into a verification run resumes the program" note above is withdrawn.
- **B — persisted capture attestation (the authority on both harnesses).** The native capture
  pipeline (`persistBoundCapture` → `attestCapture`, `orchestration/harness-capture-runtime.ts`),
  which both Claude Code's SubagentStop capture and Pi's request-bound capture run, writes —
  write-ahead, before the transcript lands — one attestation per verifier attempt
  `{program, runId, runDirectory (realpath), requestId, slotId, attempt, role, harness, nativeId,
  digest, byteLength}` into `<subagentDir>/security-capture-attestations/`
  (`orchestration/capture-attestation-store.ts`; record, canonical bytes, entry name and the
  `ballotsAttested` decision pure in `core/capture-attestation.ts`). Entries are exclusive
  publishes, idempotent for identical bytes and never replaced; the store is in `protectedDirs()`
  and in `PERSISTENT_SUBAGENT_DIR_ENTRIES`; a malformed, renamed or non-canonical entry is
  refused (fail closed). `BallotBinding.captureDigest` is D3's `CaptureReceipt.digest`, and must
  equal the attested digest. `verify --from` (`proveVerificationSource`,
  `handlers/helpers/security-verification-proofs.ts`) requires `result.json` to equal the evidence
  replay AND every ballot to match its attestation — no attestation is refused as "not natively
  captured". `verdicts.json` is a cache: `findings`, `status` and `publish` re-prove every run a
  cached ballot names (`proveCachedBallots` → pure `admitCachedBallots`,
  `core/security-verification.ts`): a registered security-verification run of this audit (locator
  and run id), whose evidence replays — bound to the audit's identity only (`AuditBinding
  "issued"`), so later waves moving the ledger do not unprove earlier ballots — to a result holding
  exactly the cached ballots, each attested. A failing run contributes no ballot and one named
  publication blocker. *Superseded in part by note I — the gate has no witness.* The Pi in-process witness gate is now secondary: it is consulted first and,
  when it cannot prove the run, the gate falls back to the same persisted proof — closing the Pi
  restart gap recorded above. (Note I removes the witness from this gate: the persisted proof is
  its only authority.)
- **C — registry spellings.** A run is registered under both `resolve(out)` as spelled and its
  realpath; the guard expands every registered directory with its realpath and judges every
  literal path also in its canonical spelling — the realpath of its deepest existing ancestor
  (`canonicalizeDeepestAncestor`, through the core's `SubagentFilesystemView` port). A symlink to a
  run created on the same line with a runtime-built target stays a gap.
- **D — registry during verification.** `start` and `resume` of the `security-verification`
  program register (refresh) the audit run before driving, refusing when it cannot be registered.
- **E — run name and generations.** The start input gains `generation` (1..16). A brief's slot id
  binds the audit run id, both audit digests, the wave and the generation, so no two
  verification runs share a slot or request id (a harness resolves a spawn to its run by request
  id); the run name is `run.verify-w<wave>-g<generation>-<id>`, the id hashing the slot ids, the
  first 8 hex of the ledger and findings digests, and the generation. `status` names the first
  generation whose run is absent or live (in flight, or complete and importable); a blocked,
  malformed or unimportable run (a capture without attestation) is dead and the next generation
  is named. This supersedes the "Run name (deviation)" note above.
- **F — fence normalisations (`core/subagent-authority.ts`, `core/shell-command-head.ts`).**
  Command words are unescaped (`\loom`); `time` is a wrapper beside `command`, `builtin`,
  `nice`, `nohup`, `timeout`, `stdbuf`, `setsid` (already wrappers); `coproc` and `!` are syntax;
  `find -exec` runs its command. A shell (`sh|bash|zsh|dash|ksh|…`) fed a program through a pipe,
  a here-string, an input redirect, a script file argument, `source`/`.`, or an executed script
  (`#!` shell or `.sh`) has that program judged — files read at decision time through the port
  (bounded, regular files only); an unreadable script refuses only a line that concerns
  authority; a script FILE is judged on the paths it names literally (its runtime words and
  `case` patterns are plumbing, so `scripts/security-sandbox.sh` stays allowed). Interpreter code
  (`python* -c`, `node -e/-p`, `bun -e/-p`, `perl -e`, `ruby -e`, awk programs, and code fed by a
  pipe or here-string) is refused when it invokes a writing helper operation, a CLI hook route, or
  imports an engine authority module. A subagent may not invoke a Loom CLI hook route
  (`HARNESS_HOOK_ROUTES`, derived from `KNOWN_HANDLERS`) nor launch a nested harness (`claude`,
  `pi`, `npx|bunx|pnpm dlx` of either). `securityAuditVerifyInvocations` walks the same forms; an
  invocation found in fed text is unresolved (the shell reads it after the gate). Remaining gaps,
  pinned as allowed: runtime-built command or helper names, a variable holding a whole path,
  runtime-built interpreter code, a runtime-built script then run, a
  same-line symlink with a runtime-built target, and an interpreter's own script file.
  *Narrowed by note K: a variable the line binds to a static value is judged with that value.*
  *Narrowed by ADR-0179 (2026-12-30): the escapes of a `printf` piped to a shell are decoded.*
  *Widened with [ADR-0226](ADR-0226-a-guard-that-reaches-no-verdict-refuses-the-call.md), whose guards name their route to a
  shell function: a hook type followed by one of its routes is refused in any command that does more than read, and so is a
  first word for Loom's own CLI (not another project's) that only the running command knows. A helper operation is
  judged whatever command carries it.*
- **G — Pi subagent detection.** `pi/subagent-process.ts` decides from an explicit environment
  marker, never launch flags: every Loom Pi session publishes `LOOM_PI_PARENT_PID` (+
  `LOOM_PI_PARENT_SESSION`) into its own environment at load and session start, which every
  process it launches inherits (the installed json-mode launcher copies `process.env`); the
  extension's own `--mode rpc` child (`pi/interactive-subagent.ts`) is spawned with
  `LOOM_PI_SUBAGENT=1` explicitly. A process is a subagent when it carries `LOOM_PI_SUBAGENT=1`
  or a parent pid that is not its own; a subagent never re-marks itself a parent. The rules gate
  uses the same marker — semantics change: a headless parent (`pi --mode json -p --no-session`
  without the marker) is now GATED (the old inference exempted it); `LOOM_GATE_MODES` still
  overrides.
  *Amended 2026-11-10: a malformed marker (a set `LOOM_PI_*` variable that names no valid marker)
  makes its process a subagent for AUTHORITY and keeps it GATED for the rules gate, which
  exempts only `LOOM_PI_SUBAGENT=1` or a headless launch with an inherited marker naming another
  pid (`piRulesGateExemption`); an interactive inherited process is gated and told so on stderr.*
- **H — lows.** One fingerprint, one verification run: an import whose fingerprint already
  carries another run's ballot is refused, and a cache holding such a pair is a blocker (two
  finished generations of one claim set must not let the second outvote the first). Every path
  in a printed command (`status`'s start and import commands, `renderVerificationStart`, the
  disposition handoff, `assign`'s nonce line) is one `quoteShellArgument` word. The registry cap
  (4096) counts live runs only: the registrar prunes entries whose directory is gone once at the
  cap, and the reader fails closed only while live entries still exceed it.

### Implementation notes (amended — third review round)

The review of the second round found the Pi import gate carrying two proofs where one decides. It
also found that the Pi role signal rests on one property outside this repository. Where a bullet
below contradicts one above, this one wins.

- **I — Pi import gate: the persisted proof alone.** `piParentVerifyImportDecision`
  (`pi/subagent-authority-gate.ts`, formerly `piParentVerifyWitnessDecision`) proves an import
  only through `readVerificationSource` → `proveVerificationSource`, the proof `verify --from`
  itself runs. The in-process witness could never change an outcome. The gate blocked only
  when BOTH proofs failed, and every witnessed run is also persisted-provable, so the witness
  was a hypothetical seam. It is removed: `TrustedReviewWitnesses` loses
  `verifySecurityVerification` and `TrustedSecurityVerificationReceipt`, and the gate takes no
  witness port. The Trusted Review Witness Aggregate is Standalone Review authority again.
  Result capture still remembers every request-bound capture under its run (one generic path);
  verification runs are simply never verified from it. Each `verify` invocation is classified
  as `not-an-import | unplaceable | run` and judged by an exhaustive match. The block text names
  the import proof, not a witness. Note B's "witness consulted first" and the "Pi witness" note
  of the first round no longer describe the code.
  *Amended 2026-11-10: the gate's one entry is `piBashAuthorityDecision` (its parent half is
  this proof); the test-only `piParentVerifyImportDecision` projection is removed.*
- **G, amended — the launcher dependency, stated and surfaced.** Pi's `tool_call` carries no
  caller marker, so a second per-call signal does not exist; the environment marker stays the
  one signal. The json-mode path depends on one property outside this repository: the
  **installed subagent launcher copies `process.env` into each child**. A launcher that scrubs or
  replaces the environment yields an unmarked child. That child is a parent by the marker rule:
  the D6 gate is inert in it and the rules gate applies. Loom's own `--mode rpc` spawn does not
  depend on this, because it sets `LOOM_PI_SUBAGENT=1` explicitly. Launch flags still never decide
  the role. They do raise an alarm: at load, before the process marks itself, the extension
  writes one stderr notice (`unmarkedSubagentLaunchNotice`, `pi/subagent-process.ts`) when the
  process was launched with `--mode json|rpc` or `--no-session` but carries no `LOOM_PI_*`
  marker. The notice is once per process by construction, because marking makes every later
  load in the process quiet. A headless parent started without the marker sees the notice and
  stays a parent. The rules gate and the D6 gate still read the unmarked process the same way
  (parent: rules-gated, D6-inert). The notice makes that reading visible instead of silent.
- **J — the verify collector reads fed scripts where the line's `cd` leads.** The refusal walk
  read a fed script (`bash run.sh`, `source run.sh`, `bash < run.sh`) in every directory a `cd`
  or `pushd` on the same line may lead to; `securityAuditVerifyInvocations` read it only in the
  starting cwd, so `cd /b && bash run.sh` missed a verify import inside `/b/run.sh` and the Pi
  import gate let it through unproven. Both now widen the line's scope through one rule
  (`scopedLine`, `core/subagent-authority.ts`; per segment since note K), so the gate and the
  fence cannot disagree about where a script lives.
- **`childAgentEnvironment` takes only the environment.** Its session parameter had one caller,
  which always passed `null`; the launching session is read from the inherited
  `LOOM_PI_PARENT_SESSION`.

### Implementation notes (amended 2026-11-15 — issue #177)

The fence refused three routine read-only commands that a subagent ran from a checkout HOLDING a
protected directory (Loom's own, whose `machines/` is protected): the checkout is an ancestor of
a protected root, so a writer naming `.` there, or any path under `machines/`, reaches it.

- **K — each segment is judged where it runs; an assignment writes nothing above the path it
  names; Loom's read-only scripts read.**
  - *Per-segment directories* (`lineDirectories`). The guard judged every segment of a line in
    every directory any `cd` on the line could lead to, so `cd <clone> && npx tsc -p .` judged
    `.` in the starting checkout too. Each segment is now judged only where it may run: the
    line's `cd`/`pushd`/`popd` moves are walked in order over (directory, last status) states,
    so after `&&` a segment runs where the move succeeded, after `||` where it failed, after
    `;` either way; a move in a pipeline or behind `&` stays in its subshell; a bare relative
    target is also searched along `CDPATH` (as the shell observed it, and every searched move
    is unknown when the line may set `CDPATH`, by assignment, `read` or `printf -v`). `pushd -n`
    only edits the stack: the segment after it stays put, but its target joins the directories
    the line may reach, where a later `popd` may land. A line holding compound syntax (a group,
    a subshell, a loop, a conditional, `!`), a line that may turn on bash's lastpipe option or
    physical `cd` (`set -P`, `shopt -s`/`set -o physical`), and any move the guard cannot place
    (`popd`, `cd -`, `cd -P`, any option but `-L`, a runtime-built target, `~` on a line that
    may set `HOME`) fall back to every directory the line may reach. Soundness is a property
    test against a bash oracle that models `&&`/`||` lists, `&` backgrounding a whole list,
    pipelines, the directory stack (`pushd -n`, `popd`), `OLDPWD`, bound variables and `HOME`
    (`tests/core/subagent-authority-directories.property.test.ts`). *Amended by ADR-0120: the
    move each segment makes is read by the one move resolver both Bash guards share
    (`core/shell-directory-moves.ts`), so the walk also follows a quoted target, `eval` of one
    move, `time`, an assignment after an opener, and a launcher's directory (`env -C`, `sudo -D`:
    the launched command runs there, the shell stays).*
  - *Assignments* (`inertNamesOf`, `wordRoles` since ADR-0113). A bare `NAME=value` command names a path
    without writing above it only when its name is INERT: the shell does not read the name
    itself (`HOME`, `CDPATH`, `PATH`, `IFS`, `PWD`, `ENV`, `BASH_ENV`, … are never inert), every
    assignment of the name on the line is a bare one whose value splices (literal path text and
    plain `$NAME` references, at most unwrapped from one pair of quotes), and the line reads it
    only as a plain `$NAME`/`${NAME}` that the guard splices — no `cd` operand, no other
    assignment's value, no parameter operation, no bare mention (`export T`, `U=T` for an
    indirection, interpreter code), and no `source`/`.`, `set -a`/allexport, nameref or `${!`
    anywhere on the line. So `T=$CLAUDE_JOB_DIR/tmp` no longer reaches the subagent directory
    under `/tmp`. Every other assignment reaches as on main, including a `NAME=value` argument
    of `export|declare|typeset|local|readonly` (the value may be exported to a program the guard
    cannot read); an environment prefix (`TMPDIR=/tmp npm test`) never reached and binds nothing
    for later segments.
  - *Bound variables* (`lineVariables`, `boundSpellings`). A variable the line binds to a
    spliceable value is judged with that value in place as well as as written, so binding an
    ancestor and writing beneath it (`T=/tmp; rm -rf $T/claude-subagents`) is the write it
    spells. On a typed line a word with more than 16 spellings fails closed, and so does a word
    that reads a bound variable on a line that may set `IFS` for later segments (its value may
    split anywhere; an `IFS=, read` prefix splits only its own command's input). A script file,
    judged on what it names literally, judges such a word as written. This closes F's
    same-line symlink gap when the target is spelled through a bound variable; a variable whose
    value is runtime-built, or set outside the line, remains a gap. *Narrowed by note L: a
    variable the shell inherits is judged with its observed value.* *Amended by ADR-0117: a
    value splices part by part (`spliceable`): literal text as above, a substitution's opaque
    output always (ADR-0113), a known heredoc word never.*
  - *Read-only scripts* (`runsReadOnlyScript`; the list is `READ_ONLY_SCRIPTS` in
    `core/loom-cli-command.ts`, observed per decision as `LoomCommands.readOnlyScripts` in
    every spelling). A segment whose first word runs `scripts/read-context-packet.ts`,
    `read-context-section.ts` or `ledger-epoch.ts` of the running package (`bun <script>`,
    `bun run <script>`, or the script by a path holding a `/` — a bare name is looked up on
    `PATH`; no environment prefix, no wrapper; a static, non-glob script word that names a
    listed script in every directory the segment may run in) is a read-only segment. Its
    redirects are still judged, and a writer it pipes into is still one. Each listed script
    declares itself read-only in its header, and a test pins that.
  - *Read-only git* (`core/read-only-git.ts`). A segment that runs `git` itself (no environment
    prefix, no wrapper) with only `-C <dir>`, `--no-pager`, `-P`, `--no-optional-locks` or
    `--literal-pathspecs` before a subcommand that reads (`status`, `log`, `show`, `diff`,
    `rev-parse`, `ls-files`, `grep`, …) or `fetch` (objects and refs only), and no option that
    writes a file or runs a command, every word before `--` static, is a read-only segment:
    `git -C <checkout> fetch` no longer reads as a write over the checkout that holds
    `machines/`. One table (`READ_ONLY_GIT_SUBCOMMANDS`) maps each allowed subcommand to its
    risky options, each refused in every abbreviation git accepts: `--output` and `--ext-diff`
    everywhere, grep's `--open-files-in-pager`/`-O`, `--upload-pack` for `fetch` and
    `ls-remote`, ls-remote's hidden synonym `--exec`, and ls-remote's `-u` (older git's
    `-u <exec>`; fetch's `-u` is `--update-head-ok` and reads). The table was audited against
    git 2.56 with `git <subcommand> --git-completion-helper-all`, which lists hidden options
    that `-h` omits; the PR #182 review found `--exec` that way, a command-running option the
    first cut accepted. `-c`, `--git-dir`, `--work-tree`, `--exec-path` and `--config-env` are
    never accepted; `checkout`, `clean` and every other subcommand with a writing mode stay
    writers. What the repository's own configuration runs (textconv drivers, `diff.external`,
    `core.fsmonitor`) is out of reach, as for a plain `git status`.
  - *Rebound commands*. On a typed line that may rebind a command name (`hash`, `alias`,
    `enable`, `function`, `name() {`), no segment is read-only by its head, its read-only helper
    operation or its read-only script: `hash -p /bin/rm cat; cat -r <protected>` is a write.
    This also closes a gap main had.
  - *Review of PR #180.* An independent review reproduced eight new false negatives in the
    first cut (assignments reaching nothing, `pushd -n`, lastpipe, `CDPATH`/`HOME` set by
    `read`/`printf -v`/`export`, physical `cd`, a bare script name, command rebinding); the
    rules above close each, every one is pinned in `tests/core/subagent-authority.test.ts`, and
    each new rule was mutation-checked. Still allowed, as on main: a command rebound or
    `HOME`/`CDPATH`/`IFS` set in an EARLIER Bash call, and a variable set outside the line
    (`rm -rf $X`). *Narrowed by note L: an earlier call's state reaches a later call only
    through the shell state the guard now protects, and an inherited variable is judged with
    its observed value.*

### Implementation notes (amended 2026-11-15 — what the shell observes)

The fence judged a variable by what the LINE bound, so a value the shell already held was
invisible: `rm -rf $X` with `X` exported to the run directory passed, and so did a write through
`$PWD`. It also left Claude Code's own shell state writable, so a subagent could plant an alias,
a function, `CDPATH` or `IFS` in the snapshot every later Bash call of the session sources —
the "earlier Bash call" gap K recorded. Where a bullet below contradicts one above, this one
wins.

- **L — inherited variables, `$PWD`, and the shell state between calls.**
  - *The inherited environment* (`parseInheritedEnvironment`, the `InheritedEnvironment`
    brand). Both shells observe the hook process's own environment
    (`observeSubagentAuthorityContext`; Pi through `pi/subagent-authority-gate.ts`): the
    harness spawns the hook and the agent's shell from one environment. The parser keeps a
    variable only when its name is a shell identifier bash does not set itself (`PWD`,
    `OLDPWD`, `SHLVL`, `IFS`, the dynamic and informational variables, every `BASH…` name) and
    its value is literal path text (no whitespace, glob, quote, `$` or `~`), so a kept value
    reads the same wherever an unquoted reference expands it. The line's own bindings are
    seeded from it: a word reading an inherited variable is judged with the observed value in
    place as well as as written, and a value's own references are followed in turn.
  - *Pins.* An inherited variable no line on the way rebinds holds exactly its observed value,
    so a word reading it has that one spelling, not two: a `cd` through it is placed
    (`cd $E && rm -rf .` runs in `$E`), and a git or read-only-script word reading it is
    static. A line that may bind a name the guard does not see written (`eval`, `source`/`.`,
    `read`, `mapfile`, `printf`, `declare`, `export`, `let`, `getopts`, `unset`, `((`) unpins
    every inherited variable for what follows; any other line unpins each name it may rebind.
  - *`$PWD`* is every directory the segment may run in. It is pinned when that is exactly one
    directory and no line on the way may set `PWD`, and a `cd` operand that starts by reading
    it is read relative to where the shell is (`cd $PWD/engine` is `cd ./engine`).
  - *`cd` landings.* A move the guard cannot place keeps the targets it CAN spell
    (`landingsOf` over an unplaced move's operand, from the bound spellings of a runtime-built operand,
    with `~` resolved), and each joins the directories the line may reach exactly as a
    placed move does: searched along `CDPATH`, and an absolute one reached even when the
    starting directory is unknown. A searched move on a line that may set `CDPATH` is unknown
    with its target as a landing. This closes a false negative on main:
    `read CDPATH < /tmp/c; cd loom && rm -rf machines`, run from the protected directory's
    grandparent, judged `rm -rf machines` only where the searched `cd` could not land.
  - *Quoted reads do not split.* The `IFS` fail-closed rule of K now applies only to a word
    that expands a variable outside quotes; `"$T"` is never split, so it is judged on its
    spellings like any other word.
  - *The shell state Claude Code carries between Bash calls* (`claudeShellStateDirs`,
    `utils/claude-config-dir.ts`): `<config>/shell-snapshots` (the snapshot of the user's
    shell, sourced before every command) and `<config>/session-env` (the environment scripts
    hooks write through `CLAUDE_ENV_FILE`), under `CLAUDE_CONFIG_DIR` or `~/.claude`, are
    protected directories for the subagent guard only: `subagentProtectedDirs` (`config.ts`)
    names that set beside `protectedDirs`, which guard-state-file and block-direct-edits keep
    reading, since the parent session writes this state itself. The `session-env` layout is taken from
    Claude Code's documentation of `CLAUDE_ENV_FILE`; it was not observed live. The
    transcript locator reads `CLAUDE_CONFIG_DIR` through the same helper.
  - *Still allowed* (pinned in `tests/core/subagent-authority.test.ts`): a variable whose value
    the guard cannot see — set by a shell profile, inherited with a value that does not splice,
    or built at runtime (`T=$(cat f)`) — holding an authority path. The guard also trusts that
    the harness gives the hook and the agent's shell one environment; a harness that does not
    is outside what a test here can pin.
  - *Checks.* Every new rule (seeding, pins, pin clearing, `$PWD` binding and lead, nested
    values, landings searched and home-resolved, the quoted split, the parser's name and value
    rules, the protected shell state) was mutation-checked against a test that isolates it.
    The bash oracle of `tests/core/subagent-authority-directories.property.test.ts` models an
    inherited variable and `$PWD` (`cd $E`, `E=/b`, `cd $PWD/b`); at this amendment it was
    run 8 times at 3000 cases each without a counterexample.
