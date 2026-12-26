# Harness

How Loom runs Agents on Claude Code and on Pi. Most of these name engine and Pi internals; they are here so the code and its reviews use one word for each. Core terms (Agent, Hook, Dispatch, Epoch, Evidence Ledger, Context Packet, …) are in the root [CONTEXT.md](../../../CONTEXT.md).

## Language

### Agents and models

**Agent Catalog**:
The single declarative registry defining every Agent's identity: its kind, model profile, required Skill and Pi transport, one record per Agent, keyed by name. Every agent set, phase map and policy table is derived from it, never declared a second time.
_Avoid_: Agent list, agent config, roster (a roster is an ordered per-run selection drawn from the catalog, not identity)

**LLM Profile**:
A semantic policy assigning one Agent role its model on each harness: a Claude Code model and an exact Pi provider, model and thinking setting. A missing binding fails closed. Retired profiles and bindings stay readable as recorded history.
_Avoid_: Model alias, Sonnet equivalent, current model, implicit model fallback

**Launch Route**:
The provider and model a Pi child actually runs on: its Agent's LLM Profile binding after the spawn-boundary routing policy for the observed parent. A stored request on a route the catalog no longer issues is on a retired route: its run is restarted, never resumed.
_Avoid_: Declared binding (that is the profile's binding before routing), frozen binding, current route

**Kind of Work**:
What a Pi child is started for: explore, plan, implement, review or verify. Every Agent of the catalog has one, and the operator sets backends by it.
_Avoid_: Workload (the routing config's word for how a child is started), role, phase

**Backend Choice**:
The backends the operator chose for one session, for everything, for a kind of work or for one Agent, and those switched off. It layers on the routing config and ends with the session.
_Avoid_: Preference, override, routing rule (that is the config's)

**Served-Model Evidence**:
What a route's model-list answer proves about the model: listed (the server's list was read) or unverified (the server answered but its list could not be read). Unverified routes are admitted and reported, never silently treated as confirmed.
_Avoid_: Model check passed, reachable (alone — reachability does not confirm the model)

**Agent Request Authority**:
An engine-issued immutable binding of one Agent request: its Run, roster slot, semantic attempt, program, Agent role, LLM Profile, harness bindings, required Skill, Context Packet digest and transcript slot. Harness-native ids correlate to it but never replace it. It is checked against the catalog once, when minted; read back later it is recorded history.
_Avoid_: Prompt metadata, spawn args, transcript filename

**Runtime Revision**:
A content-addressed identity over Loom's extension, engine, and runtime package bytes. Pi captures it when the extension loads; every fresh Pi-launched CLI mutator must present the same identity before changing a TaskGraph or Run Directory.
_Avoid_: Package version, schema version, commit hash, current checkout

**Admission Revision**:
The **Runtime Revision** a Pi spawn batch was admitted at: the extension's loaded revision when the batch's Spawn Admission allowed it, recorded as a typed field on the staged batch. Every child of the batch is dispatched only while the checkout still hashes to it, and the batch's readiness checks bind it (ADR-0121).
_Avoid_: Current revision, child revision, the loaded revision (once the checkout can have moved)

**Checkout Move**:
The one named cause a Pi batch's dispatch guard refuses its remaining children with: the checkout hashes to a revision other than the batch's **Admission Revision** (`checkout-moved`, naming both), or cannot be hashed (`checkout-unreadable`). It is sticky for the batch, which records each refused slot once. At settlement every refused slot is disposed as refused before launch, never settled or reconciled as missing, so its attempt and issued request stay retriable; the recovery is /reload, then `adopt-engine-revision` for a pinned graph (ADR-0121).
_Avoid_: Revision drift (for the batch-level cause), absent or unusable result, readiness failure

**Engine Store**:
The directory holding one Materialized Engine per Runtime Revision: `LOOM_ENGINE_STORE`, else `$XDG_CACHE_HOME/loom/engines`, else `~/.cache/loom/engines`; `off` switches it off. Population and adoption write it, the launcher reads it, and copies no launch used for 14 days are retired (ADR-0115).
_Avoid_: Engine cache, plugin cache, install directory

**Materialized Engine**:
A complete, immutable copy of the Loom package at one Runtime Revision in the Engine Store, published by one rename with its marker written last. Under Claude Code, every invocation whose State File is pinned to that revision runs it, except an adoption, wherever the plugin checkout has moved since.
_Avoid_: Snapshot, cached engine, checkout

**Guarded Skill Machine**:
A deterministic phase machine that drives one Agent run: the runtime enforces the Agent's phase order and tool availability, and the Agent's own attributed tool calls are the events that advance it. A machine file that cannot be parsed still binds, so the gate fails closed. Unrelated to the Lifecycle Machine: see Flagged Ambiguities in the root file.
_Avoid_: Skill state machine, agent statechart, phase gate (alone)

### Spawning and write authority

**Spawn Admission**:
The pure decision that accepts or blocks one subagent spawn batch before any state changes, returning an allow or a block that names the exact guard that decided. The Hook is the shell that gathers its inputs and applies it.
_Avoid_: Spawn gate (that is the Hook applying the decision), spawn validation

**Spawn Width**:
The most subagents one parent harness takes from an engine-issued batch at once: 20 for Claude Code (concurrent subagents), 8 for Pi (items per native subagent call), and 8 for a process that announces no harness, the narrowest every harness accepts. The engine reads it from the announced parent and sizes every batch it issues to it (ADR-0156).
_Avoid_: batch size, concurrency limit (alone — the width is per parent harness), parallelism

**Spawn Chunk**:
One ordered slice of an engine-issued batch's request ids, at most the **Spawn Width** long, printed in the batch's `spawnChunks`. The parent sends one chunk per message, the next only after every spawn of the previous one returned. A chunk is a presentation of the issued batch, never authority: it changes no request, publication or correlation.
_Avoid_: sub-batch (a batch is the unit of publication; a chunk is not), partition

**Issued Task Identity**:
The request id and Context Packet digest a spawned task's two authority markers (`LOOM_REQUEST_ID`, `LOOM_CONTEXT_DIGEST`) name: unbound (neither appears), malformed (one without the other, two different values, or a non-canonical value) or bound. Written only by `renderSpawnTaskText` and read only by `parseIssuedTaskIdentity`, for both harnesses. It locates the **Agent Request Authority**; it never is authority on its own.
_Avoid_: Request marker (one of the two lines), prompt metadata, request id (alone — the digest is half the identity)

**Issuing Run**:
The orchestration run that issued a task's identity: the explicit run the `LOOM_ORCHESTRATION_*` pair names (both or neither), otherwise the one session run binding whose run issued every named request under its exact digest. None or several is a refusal, never "unrelated". One rule answers it for Claude Code and Pi: `resolveIssuingRun` gives its location, and `resolveIssuingSessionBinding` (its session half) gives the binding Pi keeps.
_Avoid_: Bound run (a run a session binding lists, whether or not it issued this request), current run

**Request Attempt Claim**:
The run directory's record of the last harness-native child that claimed an issued request attempt (`transcripts/<slot>/attempt-<n>.spawned`), taken atomically when that child's correlator is recorded, and standing `live` or `withdrawn`. Any other spawn of a live, captured or terminally rejected attempt is a **Duplicate Spawn**; the same child seen again is a re-observation. A child withdraws its claim only when it never received its task (a Pi spawn refused before dispatch) or ended with a retriable capture failure, so the request it leaves uncaptured can be spawned again. A withdrawn claim is kept, never erased, until the next spawn replaces it; from then on the withdrawn child is superseded and its result is never captured. Only the claim's child answers the attempt; a correlated child of an attempt with no claim predates claims and answers as before.
_Avoid_: Spawn lock, reservation (the request's slot, which exists before any spawn), correlator (the native-id binding the claim travels with)

**Attempt Backend**:
The provider and model that answered an issued request attempt, as its harness reported them, or why they are not known. The run records it per child, before anything is decided about the answer, and reads it through the child the **Request Attempt Claim** names. It is a note for comparing models: no gate, admission or retry reads it.
_Avoid_: Harness binding (the model the request was issued for), route (what a launch chose, which a fallback may leave)

**Duplicate Spawn**:
A spawn of an issued request attempt whose **Request Attempt Claim** is live, or whose attempt is captured or terminally rejected, by any child other than the one the attempt records: refused on both harnesses with the attempt's state and the child holding it. An attempt whose state cannot be read is refused the same way, since whether a spawn would duplicate it is unknown. A retry is never one: attempt 2 is its own request id.
_Avoid_: Respawn, retry (a new attempt), double capture (only the claim's child is captured)

**Review Request Marker**:
`LOOM_REVIEW_REQUEST: <request-id>` as the whole task of a spawn: the façade prints it in place of a run-issued request's text under a parent harness that expands it, and the spawn boundary recomposes the text from the run with the function that issued it. Written only by `renderReviewRequestMarker` and read only by `parseReviewRequestMarker`; resolved through the id-only arm of the **Issuing Run** rule. A spec-check or security-verifier retry never travels as one. On Pi the spawn preparation expands every marker of a call before **Spawn Admission**, so no gate and no child ever reads one. On Claude Code the boundary is PreToolUse: every spawn hook judges the recomposed text, and `validate-task-execution` rewrites the call so the child receives it. Any other parent is printed the full text. The orchestrator passes whichever `task` it was printed, unchanged, as the whole prompt: it never retypes or rebuilds a request's text.
_Avoid_: Request marker (that is the **Issued Task Identity**'s line), task pointer, prompt reference

**Spawn Mode**:
The one form a Pi `subagent` call populates, and so the only items Pi dispatches: single (a non-blank top-level `agent` and `task`), parallel (`tasks`) or chain (`chain`). A form the model echoed empty is not a mode, and a call populating none or several is refused. Every reader of a call's items (the admission's parse, the graph observation, the marker expansion stage, the task writers, the launch slot, the Task Execution mode) reads them through `selectPiSpawnMode`, so none can address an item Pi does not run. The selection is a frozen read view: the call's record, and each item with its **Spawn Entry Address**.
_Avoid_: Batch shape, spawn shape, input form

**Spawn Entry Address**:
Where one dispatched item of a Pi call sits: its **Spawn Mode** and its position in that mode. Only the selection mints one, and a marker rewrite names its item by it, never by a bare slot. The one writable handle on Pi's live argument object resolves an address (`livePiSpawnEntry`), and only while the call still selects that item.
_Avoid_: Slot (the admission's position of an item, which carries no mode), index

**Write Grant**:
A one-time Pi capability minted per spawn that lets one child write while a TaskGraph is active. An implementation Agent's grant covers the session and is bound to its Task; a phase or panel writer's grant is scoped to the artifact directories its prompt names. Issuance follows the Agent's role: a read-only Agent (judge, verifier, reviewer, decompose, spec-check) receives none even when its prompt names artifact paths.
_Avoid_: Write permit, edit allowance, blanket phase write, Scoped Write Grant (as the name of the concept — "scoped" is the phase and panel writers' kind)

**Interactive Phase Transport**:
The Pi-only transport for one interactive phase Agent: the parent relays the child's questions to its own dialogs and returns exactly correlated answers, keeping the same child process and Agent turn. Headless Agents stay on the normal subagent transport.
_Avoid_: Question-file fallback, parent interview, interactive subagent (that is the tool surface, not the transport contract)

**Declared Working Directory**:
A working directory a caller or harness names rather than the engine: a spawn's `cwd` (on Pi the item's, then the batch's, then the session's), `CLAUDE_PROJECT_DIR`, or the working directory the harness started the engine in. It is resolved to its real path once, before any TaskGraph is located from it, so a symlink in it is accepted while every engine-owned component below it stays under the no-follow rule. Resolving it and locating its TaskGraph is one step every stage shares, so one directory names one TaskGraph throughout. One that cannot be resolved, or whose repository Git cannot observe, is refused by name, never used as spelled (ADR-0116). A path supplied against the resolved base (a marker's context path, a Task's declared file, an Agent's write evidence at settlement and at stop) is re-spelled onto it before it is compared with it, so a symlinked spelling of the base names the same files, while a `..` escape or a symlink below the base is still refused. A prefix whose resolution fails for any reason but absence is refused by name, never read as outside the base; only at stop, where the question is which repository files changed, is a write whose prefix provably resolves to nothing (a symlink loop) set aside as outside, while one that might still name the base makes the changed files unavailable. Every reader that compares a repository path with its root takes the resolved base itself, so the root is resolved once, by the outermost shell, and never again.
_Avoid_: Spawn cwd (alone, when the resolution is meant), project dir, base (that is any resolved base, including engine-configured ones)

**Orchestrated Repository**:
The repository that owns a live State File: the root of the Git working tree holding it. The direct-edit guard protects this repository and Loom's own protected directories; a write whose every target lies outside both (another worktree, a scratchpad) is allowed, and a target that cannot be resolved stays guarded.
_Avoid_: Project dir, cwd, checkout (when the guard's scope is meant)

**Inline-Program Stdin Inheritance**:
The case the state-file guard treats specially: an interpreter's inline program inherits the command's standard input, so when that program itself reads and executes its input, a heredoc body is a script and is judged as command text. When the inline program names its own source or only reads data, the body is data.
_Avoid_: Nested interpreter, double interpreter, inner shell

**Word Part**:
One piece of a word as the Bash guards judge it once its substitutions are replaced: literal text the guard read from the command line, or a tag for text it did not read — a substitution's opaque output (unknown at guard time) or a known heredoc word (a static operand whose text the guard reads from the body). Tags are written and read only through `core/shell-word-parts.ts` (ADR-0117); no stage spells one as text. Each tag is a code unit of the noncharacter block U+FDD0–U+FDEF, and a refusal shows it as its glyph (`∗` opaque, `≡` known word). A literal part never holds a tag; text from outside the codec (the command line, a script the guard reads, operator configuration such as `LOOM_SUBAGENT_DIR`, a decoded ANSI-C escape) becomes guard text only through `literalText`, which reads every reserved code unit as U+FFFD, so no outside text can spell a tag and a typed `∗` or `≡` is the literal character it is (ADR-0125). The types carry that parse. The guards' entries take only `LiteralText`, and a whole context or set of locations is read by one walk (`literalFields`). A refusal is shown by one walk (`displayFields`) as `DisplayText`, which no entry takes. What a tag means to a guard (it stands in like `*`, may produce a leading `.`, is completed at runtime, splices as what a substitution prints) is the codec's table's answer (`tagMeaning`), never a comparison of the tag's name; each tag renders as exactly one code unit, so a line's two substitution views stay aligned.
_Avoid_: Placeholder (the state guard's part list for one substitution), sentinel, marker

**Directory Move**:
What one simple command does to the directory its line's relative paths resolve in, as both Bash guards read it through `core/shell-directory-moves.ts` (ADR-0120): it stays; it moves the shell to a target with one static spelling; it moves the shell somewhere the guard cannot place (unknown, never a guess); or it launches a command in a launcher's directory (`env -C`, `sudo -D`), where the shell stays and only the launched command runs in the target, which may itself be unplaced. A move of the shell is made by the builtin (`cd`, `pushd`, `popd`), by the directory stack alone (`pushd -n`), or indirectly (`eval` of one move, `time`). A move is read from the words as written (`writtenMove`), then placed with what the guard knows (`placedMove`). Each guard judges a segment paired with its own move (`SegmentMove`), never looked up by the segment's text. Where a move leads from where the shell is (the search path, separators, subshells) is each guard's own judgment.
_Avoid_: cd target, directory change (as the type's name), chdir

### Pi session bookkeeping

**Spawn Claims Ledger**:
The record of every capability one Pi spawn batch holds (write grants, roster entries, the pointer lease, the staged launch batch, a newly bound review run, the **Request Attempt Claims** its correlators took), released together by one rule on refusal, settlement or shutdown. It is total: a duplicate or unclaimed capability is refused, never dropped or overwritten. What fails to release stays on the parent session as cleanup debt.
_Avoid_: Rollback list, cleanup closure, admission state

**Host Identity**:
The pid and kernel start time of the Pi process serving a roster entry, written as the entry's third column (`host:<pid>:<start>`): the start is `-` on a platform without one and `?` when it could not be read, which is said on stderr because pid reuse is then unguarded. The entry is live while that exact process runs and gone once it exits, so a dead Pi session's entries are reaped like any other (loom#227, ADR-0123). An older reader skips the column.
_Avoid_: Pi session index, session liveness file

**Orphaned Spawn Claim**:
A durable capability (a write grant or a pointer lease) that a refused **Spawn Claims Ledger** claim took and whose compensating release failed. No ledger owns it, so the parent session keeps it as cleanup debt and retries its release at every settlement and at shutdown.
_Avoid_: Leaked grant, compensation debt

**Session TaskGraph Pointer Lease Registry**:
The record beside one session's TaskGraph pointer of who is using it. Every binder of the same target holds one lease; only the release of the last lease restores the pointer's previous target, and a different target or contradictory crash state fails closed.
_Avoid_: Pointer owner flag, shared pointer, best-effort rollback

**Trusted Review Witness Aggregate**:
The Pi extension's in-process authority over which Standalone Review Run is current for one session and review root. A run becomes current when its first spawn is bound; verification considers only the current run and never falls back to an older one.
_Avoid_: Review cache, accepted result fallback, global witness map

**Pi Ledger Recorder**:
The Pi child's handler that records its tool calls into the parent session's Evidence Ledger, under the child's own Epoch. Only a child holding a valid parent-issued **Write Grant** records; any other child records nothing and says so. It adds no live phase gate on Pi.
_Avoid_: Pi transcript converter, Pi evidence bridge

**Pi Transcript Projection**:
The one reading of a finished Pi child's messages: each tool call it made, in call order, under the same Pi tool vocabulary the **Pi Ledger Recorder** and the write guard use, paired with the first result after it that names its id, or unfinished. Settlement reads a child's write targets and its structured test result only as folds over it; a run with no structured test result records none, never a regex reading of the transcript.
_Avoid_: Claude JSONL lowering, transcript fallback, files-modified parser (for Pi)

### Emission

**Payload Producer**:
An Agent that emits a structured payload, classified by producer kind: a reviewer payload, a refutation verdict or a judge verdict. The kinds are derived from the Agent Catalog, never declared per request, and each selects exactly one **Emission Tool**.
_Avoid_: Output agent, emitter, payload type (the kind names the producer's payload contract, not a data type)

**Emission Tool**:
The exact frozen-schema tool one emission-enabled child request advertises: one registered name per producer kind, with parameters identical to the frozen payload schema. The child registers and runs it; the engine's parser stays the authority on validity, and the model selects neither the tool nor its version.
_Avoid_: output schema, structured output (generic), second schema (there is exactly one frozen schema)

**Emission Source**:
The engine-side provenance recorded for every ingested payload: the emission tool's arguments, or extraction from the final message. Choosing between them is one deterministic decision bound to the issued request attempt; a wrong-request, wrong-kind, incomplete or otherwise unusable tool observation is refused rather than treated as absent.
_Avoid_: payload origin, delivery path

**Qualified Emission Route**:
The exact provider, served model and schema digest whose recorded qualification accepts the frozen emission schemas: the sole authority for enabling emission on an issued request. A capability flag, a provider name or a successful local round-trip is not qualification.
_Avoid_: capable provider, strict-sampling support (unproven), auto-detected capability

**Readiness Barrier**:
The request-bound gate at the Pi launcher before any model request: the child must prove that its registered, active tool matches the issued request, producer kind, version and schema digest. Missing, stale, contradictory or wrong-request readiness fails closed, naming the actual cause.
_Avoid_: startup notification, readiness flag, parent hash check

## Relationships

- An **Agent** has exactly one **Agent Catalog** record and resolves exactly one **LLM Profile** before spawn
- A Pi child runs on exactly one **Launch Route**, which carries one **Served-Model Evidence**
- An engine-issued Agent request has exactly one **Agent Request Authority**
- An engine-issued spawn task carries exactly one bound **Issued Task Identity**, which names at most one **Issuing Run**
- An issued request attempt has at most one **Request Attempt Claim**, and only its child's result is captured; every other spawn of a live or settled attempt is a **Duplicate Spawn**
- A **Review Request Marker** names one issued request; its expansion is that request's issued text or one named refusal
- A Pi spawn call has at most one **Spawn Mode**; only its items are expanded, admitted and dispatched
- Each item of a **Spawn Mode** has one **Spawn Entry Address**; a marker rewrite is written only at the address the selection minted
- A Pi-launched mutating CLI process must match the extension's **Runtime Revision**
- A Pi spawn batch has exactly one **Admission Revision**; each of its children is dispatched at that revision or refused with the batch's one **Checkout Move**
- An **Engine Store** holds at most one **Materialized Engine** per **Runtime Revision**; a Claude Code invocation on a pinned State File runs that revision's **Materialized Engine** when it exists, unless it is an adoption
- An Agent run is bound to at most one **Guarded Skill Machine**
- A spawn batch gets exactly one **Spawn Admission** decision
- An engine-issued batch is printed as one or more **Spawn Chunks**, each at most its parent's **Spawn Width**; together they are exactly its requests, in order
- A Pi child holds at most one **Write Grant**; a read-only Agent holds none
- An interactive Pi phase Agent runs through the **Interactive Phase Transport**; every headless role does not
- A **Declared Working Directory** is resolved once, and the TaskGraph governing it is located from that resolution
- A live State File has exactly one **Orchestrated Repository**
- A substitution's output stands in a guarded word as exactly one tagged **Word Part**
- Each simple command of a guarded line makes exactly one **Directory Move**, and both Bash guards read the same one
- A Pi spawn batch has exactly one **Spawn Claims Ledger**; an **Orphaned Spawn Claim** belongs to none
- A session's TaskGraph pointer has one **Session TaskGraph Pointer Lease Registry** with one lease per binder
- A session and review root have at most one current run in the **Trusted Review Witness Aggregate**
- A finished Pi implementation child has exactly one **Pi Transcript Projection**; its write targets and test result are folds over it
- A **Payload Producer** has one or two producer kinds; each kind has exactly one **Emission Tool**
- An ingested payload has exactly one **Emission Source**
- Emission is enabled only on a **Qualified Emission Route** and only past the **Readiness Barrier**
