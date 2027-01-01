# Loom Feature & Guard Map

A comprehensive, mechanism-level map of Loom: every feature, every guardrail, every
determinism device — why it exists, why it works, and where it honestly does not.

Written from a full source scan of revision **a28b6d6a** (main, 2026-11-15), updated through
**deb8c369** (2026-11-18): the #201–#223 wave (engine-run test evidence, the loom#198/#199
Cause campaign, the #213 reviewer-protocol fixes) was read from its diffs and is folded in —
mechanisms, catalog rows, residuals and appendices. Updated again through **98a9852c**
(2026-11-18): the #224/#225 advisory-disposition and succession-carry changes (ADR-0090,
ADR-0089 as amended by ADR-0091) folded in from their diffs and ADRs. Updated again through
**a585eb27** (2026-11-18): #233/#234 — the reopen scope (ADR-0093) and the narrowed
re-review roster (ADR-0094) — folded in from their diffs and ADRs, with a fresh full-suite
verdict in §10. Every claim was checked
against the code at its revision; claims resting on documentation rather than code are marked
*(docs)*. Vocabulary follows [CONTEXT.md](../CONTEXT.md).

---

## 1. What Loom is, in one page

Loom is a **dual-harness orchestration engine**: a Claude Code plugin and a native Pi
package that deliver complex software through explicit requirements, parallel
implementation Waves, and evidence-backed quality gates.

Its central design rule (docs/architecture.md, and enforced structurally):

> **Language models perform semantic work and users make genuine policy decisions.
> Loom code owns deterministic routing, identity, validation, persistence, retries,
> aggregation, and state transitions.**

Everything in this document is an instance of that rule or of its failure-handling
twin: **fail closed when authority is incomplete or ambiguous.**

The pipeline: `brainstorm → specify → clarify → architecture → plan alignment → plan
design review → decompose → execute (Waves) → Wave Gates → orchestration completion`,
plus standalone programs (`/review-pr`, `/review-and-fix`, `/security-audit`,
`/spec-check`, `/lint-project`) that reuse the same review and panel machinery without
a feature TaskGraph.

Two persistence domains carry all authority:

- the **State File** (`active_task_graph.json`) — the protected TaskGraph, mode 0444,
  written only by the `StateManager` under lock;
- **Run Directories** (`run.<id>/`) — immutable, no-follow-anchored evidence folders for
  every registered program (panels, Wave Gates, reviews, remediation, audits).

---

## 2. Repository map

This map states no sizes: every change moves them, and the tree itself answers.

| Directory | Contents |
|---|---|
| `agents/` | Agent definitions, one file each (persona + model profile + preloaded Skill) |
| `skills/` | Skills (architecture-tech-lead, code-implementer, deepen, distill, grill, java-test-engineer, lint-project, nextjs-frontend-design, review-and-fix, retro, security-audit, security-expert, ts-test-engineer, vercel-react-best-practices) |
| `commands/` | Slash-command runbooks + phase prompt templates |
| `rules/` | architecture.md (language-neutral) + java/rust/typescript-patterns.md + property-testing.md |
| `references/` | spec/plan/ADR templates, design-lens & refutation-lens catalogs, reviewer-wire docs, vendored security lenses, per-command runbooks |
| `lint-rules/` | Shipped regex rules + schema README |
| `machines/` | Guarded Skill Machines (code-implementer, distill, frontend, java-test, security, security-hunter, ts-test) + ledger description |
| `hooks/` | hooks.json (Claude Code bindings) + the shell scripts under `hooks/scripts/`; `hooks/README.md` tables the hooks |
| `engine/` | The engine: `engine/src/` (Appendices A and B) and its suite, fixtures and helpers under `engine/tests/` (§7) |
| `pi/` | Pi adapter (Appendix C) |
| `probes/` | Frozen feasibility evidence (emission readiness barrier, emission qualification, Antigravity CLI) |
| `scripts/` | sync-pi-agents, stamp-wire-contract, smoke suites, security sandbox, calibration runner |
| `calibration/` | Model-calibration corpus + grammar-constrained-decoding pilot (preregistrations, windows, blinded assessments) |
| `artifacts/tests/` | Shell-level integration suites (hook gaps, task-graph validation, smoke-deterministic-core) |
| `docs/` | The documents, and every ADR under `docs/adr/` (index test-enforced) |

---

## 3. Product surface

### 3.1 Commands

| Command | What it does | Protected TaskGraph | Run Directory |
|---|---|---:|---:|
| `/loom [desc] [--skip-*] [--panel[=N]] [--status]` | Full feature lifecycle | Yes | panels + wave gates |
| `/wave-gate` | Quality checkpoint between Waves | Yes | Yes |
| `/review-pr [aspect]` | Standalone frozen-scope review over one of the aspects code, errors, tests, types, comments, architecture, simplify, all | No | Yes |
| `/review-and-fix [--no-push]` | Review + adjudicate + remediate + install exact verified index | No | review + remediation |
| `/security-audit` | Coverage-accounted audit with sandboxed verification | No | Yes |
| `/spec-check` | Read-only implementation-vs-requirements audit | reads | No |
| `/brainstorming`, `/specify`, `/clarify` | Requirements-only phases | only under `/loom` | No |
| `/lint-project` | Set up + run the two-tier linter | No | No |
| `/retro [--wave <N>]` | Retrospective from engine-recorded friction | reads, records `retro_records` | No |

Skip flags are explicit lifecycle bypasses recorded in the State File at `init-state`
(`--skip-specify` implies brainstorm+specify+clarify). `--complete`/`--abort` are
deliberately **not** implemented flags: completion goes through `helper
complete-orchestration` after the final Wave Gate; abandonment through the guarded
cleanup helper. *(docs — verified against phase-init and the operations doc.)*

### 3.2 Agents

Each definition carries an explicit model profile (`model-profile:` + pinned
`model:`) — a spawn whose model does not match the profile is refused by
`validate-agent-model`. Where a Skill is required, `validate-agent-skill` refuses a
spawn prompt that does not name it. The Wave review roster is **derived, never
configured**: `waveTaskReviewRoster` answers the base five (`code-reviewer`,
`silent-failure-hunter`, `pr-test-analyzer`, `type-design-analyzer`,
`comment-analyzer`), less `pr-test-analyzer` when the Task's review scope holds only
documents (ADR-0114, `reviewedScopeClassOf`), plus `architecture-tech-lead` last when the
Task's packets carry the owner map or the contract surface — each lens reason also
rendered as a digest-bound packet section, so roster and packet cannot disagree.

### 3.3 Rules & the rules gate

`rules/architecture.md` (functional core/imperative shell, parse-don't-validate, DDD,
idempotency, ports) plus per-language pattern files. The **rules gate**
(`rules-gate.sh` / `pi/rules-gate.ts`, one shared core decision) blocks every code
edit until the rules and applicable skills are provably in the model's context (read
coverage over the rule files) and adherence is stated in the message making the edit.
Fail-closed on crash.

---

## 4. Engine deep map

### 4.1 Entry, routing, and failure polarity

**`engine/src/cli.ts`** — single entry point. Every hook shim delegates to
`bun engine/src/cli.ts <hook-type> <handler>`. Facts:

- **It enters the session's directory itself (ADR-0229).** The shims start bun in `/` and name the directory in
  `LOOM_SESSION_DIRECTORY`; the launcher enters it first, or ends with status 1 when it cannot. A command that is
  typed starts bun there too (`core/bun-root-start.ts`, ADR-0230), and the launcher enters the shell's `PWD`.
  *Why:* bun runs what a bunfig.toml in its directory preloads, and a session's repository may be a stranger's.
- **It is a launcher (ADR-0115).** Before any other engine module loads it reads the
  governing Claude Code State File's pin (`engine-launch.ts`, by the engine's own rule in
  `core/state-file-location.ts`: `LOOM_STATE_PATH` alone when set, else the working
  directory's State File, else its repository root's) and, when the Engine Store
  holds a complete copy of that revision, imports that copy's routed CLI
  (`cli-main.ts`) in process. Pi, a store unnamed or switched off, an adoption, no graph,
  no pin, a missing copy (said on stderr), a fault while choosing (`launch-fault`, named on
  stderr) and a copy that fails to load (named on stderr) run this package's own
  `cli-main.ts`. *Why:* the plugin path is a moving checkout; a pinned graph's
  hooks must keep running the engine it was populated on. The facts below are `cli-main.ts`'s.

- **Failure polarity is derived from argv before anything can throw**
  (`failureExitCode(process.argv[2], process.argv[3])`). Routes in
  `FAIL_CLOSED_ROUTES` exit 2 (blocking) on any top-level crash — dynamic-import
  failure, stdin error — because exit 1 is *non-blocking* for PreToolUse hooks and
  would silently fail the gate open.
- **An engine that cannot answer refuses too (ADR-0226).** A killed or hung process
  derives no exit code, so on Claude Code each guard script starts its engine through
  `hooks/scripts/guard-verdict.sh`: anything but a verdict becomes exit 2, with the cause
  and what to do. `"onFailure": "block"` in `hooks/hooks.json` covers the script's own
  death, from Claude Code 2.1.295 on. Pi's guards run in process, where a throw blocks.
  *Why:* a machine short of memory killed guards, and their calls went through unjudged.
- **Stdin is bounded**: 4 MiB per hook route, 16 MiB for orchestration
  submit/standalone captures, buffered eagerly before async work — an oversized or
  hostile payload fails fast instead of accumulating toward OOM.
- **`handler-routes.ts`** is the closed routing table (`KNOWN_HANDLERS`); a route the
  table does not name is refused. Tests pin that the hooks-sync shims invoke only
  routes the table contains.
- **`runtime-compatibility.ts`** — Pi Runtime Revision: the extension hashes
  `engine/src/`, `pi/`, and package metadata when it loads. Mutating CLI routes
  re-hash the checkout before dynamic import; `StateManager` re-checks immediately
  before any chmod/lock/write. Skew refuses with a `/reload` diagnostic (status stays
  available). *Why:* prevents a fresh CLI writer from emitting state a stale
  in-memory extension cannot parse.
- **TaskGraph engine-revision pin (#205)** — the failure the Runtime Revision could not
  catch: the plugin path points at a checkout, and another session switching that checkout
  mid-orchestration made hooks run older engine code than the CLI, judging one TaskGraph by
  two sets of rules. Population now pins the graph to the running engine's content-addressed
  revision (`engine/src/core/engine-revision-pin.ts`; a project hosting the engine itself is
  recorded self-hosted, since every Wave changes its engine). The StateManager write boundary refuses to persist
  a graph pinned to any other revision, naming both. `helper orchestration
  adopt-engine-revision --reason` is the audited, quiescent, idempotent move that gives a
  pre-pin graph its first pin (append-only adoption chain, parser-checked); re-population
  keeps an existing pin — only adoption moves a graph between engines.
- **Materialized engines and refusal notes (#245, ADR-0115)** — the pin could only refuse:
  every pull of the dev checkout broke every live run, and a refused SubagentStop reached
  only the operator's terminal. Population and adoption now materialize the running package
  in the Engine Store (`engine-materialization.ts`: staged copy, `node_modules` hardlinked,
  runtime revision proved, marker last, one rename; 14-day retention), and the `cli.ts`
  launcher runs it for the pinned graph under Claude Code. The write boundary throws each
  refusal as a typed error; `cli-main.ts` runs every handler in a refusal scope that collects
  them even when the handler swallowed the throw, and after a harness hook publishes them as
  notes (one per Agent, latest wins) that
  `surface-stop-check-notes` renders on the orchestrator's next Task/Agent result, with both
  revisions and the exact adoption command. Pi is not redirected (#226, open); its refusals
  reach the parent in the subagent tool result as processing errors.

### 4.2 The spawn gates (PreToolUse on `Task|Agent|subagent`)

All five are fail-closed. Active only while a State File exists, with one exception: without one,
`validate-task-execution`'s shim still forwards any payload that names a spawn marker, because a
standalone review spawns its review requests with no State File at all. A security audit has none
either, so the shim sends a spawn of a role whose answer format the spawn states to
`state-answer-format`, which is no gate: it adds the format and refuses nothing (ADR-0214).

| Gate | Mechanism | Why it exists |
|---|---|---|
| `validate-phase-order` | Phase sequencing: refuses a phase agent whose prerequisite phase is incomplete; refuses decompose until the plan design review is accepted for the **plan's current bytes** (digest via the `ArtifactProbe.sha256` port) or skipped; while the **Decompose Capture** is refused, refuses a decompose-agent spawn whose prompt lacks its retry block verbatim (ADR-0129) | Order is authority: a phase completed out of order forges every later artifact's premise |
| `validate-task-execution` | Expands every spawn marker (a review request, then an implementation brief), appends the answer format of a role whose prompt the parent wrote (ADR-0214) and rewrites the call to carry that text, refuses a duplicate spawn of an issued request, checks Wave order + dependency order + path ownership, reclaims a reservation only when its agent is proven gone and records why (ADR-0123), writes skeletons, captures byte baselines, registers attempt + retry authority **atomically** | One hook owns the entire "may this Task spawn, and what exactly is it" decision |
| `validate-template-substitution` | Refuses a parent-assembled prompt still holding an unfilled **Loom template variable**: a `{name}` whose name one of `commands/templates/*.md` declares (`LOOM_TEMPLATE_VARIABLES` in `engine/src/core/validate-template-substitution.ts`, pinned to that corpus by a test). Any other `{word}` (a key pattern `ab:outcome:{incidentId}`, a URL or path template, JSX) is the prompt's own text. On Claude Code a spawn marker is judged as the request: the marker must expand, and the text it expands to is not re-judged. A brief is exempt because its renderer proved its template filled before splicing in protected Task, plan, Spec and rule text; a review request because its text is the extraction-only render of the issued request, composed by the engine with no parent-filled variable. In `validate-task-execution`'s veto composition this gate therefore receives the request, not the expanded prompt. On Pi the admission is told which tasks are briefs it just rendered; an expanded review request is judged as text, and its render holds no Loom template variable. Operator notes, the parent's only text in a brief, are checked at parse | An unsubstituted variable means the parent skipped protocol assembly — the child would act on a half-specified prompt. Protected text the engine rendered is not a variable anyone forgot to fill, and refusing it made the Task undispatchable, since protected plan context has no operator edit path |
| `validate-agent-model` | Model must match the Agent's LLM Profile | Model choice is policy, not improvisation; also blocks silently inheriting the (expensive) orchestrator model |
| `validate-agent-skill` | Prompt must name the agent's required Skill | Skill preload is part of the agent's contract |

**The implementation brief marker.** The parent sends only
`LOOM_IMPLEMENTATION_BRIEF: T5` (+ optional `LOOM_OPERATOR_NOTE:` lines). The gate
renders the full brief from protected state, runs every veto and the reservation on
it, and returns it as the call's `updatedInput`. Sibling gates expand the marker
themselves, because hooks on one matcher see only the original input. *Why:* the
parent model never authors the Task's prompt — the engine does, from protected state,
so scope and duties cannot drift between what was authorized and what the child reads.

**The review request marker (loom#258, ADR-0119).** Under a Claude Code parent the façade
prints a licensed review request as `LOOM_REVIEW_REQUEST: <request-id>`, and the orchestrator
spawns it with that one line. Every gate expands it through the one spawn-marker composition
(`engine/src/handlers/pre-tool-use/spawn-markers.ts`; the review request first, then a brief
marker): the request's issued text is recomposed from the run that issued it, and every
gate, the duplicate-spawn check and the reservation judge that text. `validate-task-execution`
returns it as `updatedInput`. A marker that is malformed, unknown to this session, ambiguous,
unresolvable, unsettled, a duplicate, spawned as another agent, unlicensed or incoherent is
blocked with its own reason. *Why:* the issued text never passes through the parent's context,
so it cannot be transcribed wrongly, and a second spawn of an attempt is refused before a
second child exists. Pi expands the same marker at spawn preparation; any other parent is
printed the full text. `/review-pr` step 4 is the one statement that the orchestrator passes
the printed `task` unchanged and never retypes request text; the protocol documents that defer
to it are the roster `SPAWN_PROTOCOL_DOCS` in `engine/tests/docs/protocol-spawn-text.test.ts`,
which also fails a governed doc that instructs copying request text.

**Phase placement by identity (#223).** The phase gate's `detectPhase` used to fall back
to regexes over the spawn prompt for any agent type it did not know — a general-purpose
agent whose brief happened to say "read rules/architecture.md" was refused mid-execute as
an "invalid phase transition", and the only workaround was rewording the brief to dodge
the gate. The gate now classifies the spawn's **identity** first (`classifyAgent`):
- `loom:<known>` — placed by its catalog phase, then judged by phase order;
- `foreign` (another plugin's namespace, or a bare name outside the catalog) — the phase
  order is not its business: allowed here, bounded by the direct-edit guard;
- `missing` (no agent type at all) — **blocked**;
- `unknown-loom` (a `loom:` name the catalog does not know) — **blocked** with the
  recognized-agent list.
Pi launches Loom agents by their bare names, so there `loom:<known>` never gets this far:
the batch parse refuses it, naming the bare name, before anything is reserved. An unknown
bare name cannot be told from a foreign agent, so a misspelled Loom agent passes this gate
and is still held by the direct-edit guard.

### 4.3 The edit gates (PreToolUse on `Edit|Write|MultiEdit`)

- **`block-direct-edits`** — during a run the orchestrating session cannot edit files
  directly: phase agents write only under their artifact roots; an implementation
  agent writes only once its exact Implementation Attempt is bound (pending ⇒
  retriable block, refused ⇒ hard block). The caller's own roster row decides, so a
  running implementer lends its authority to nobody. Scoped to the Orchestrated Repository
  (ADR-0046): writes entirely outside the root owning the live graph pass. *Why:*
  unattributed parent edits would make the evidence ledger's attribution — and hence
  every proof — meaningless. Since #218 (ADR-0085, "attestation is enforced, not
  instructed"), the same gate also refuses the Edit/Write of a Task **armed for
  attestation** (`core/attestation-writes.ts`): once a write is admitted, the gate asks
  the calling implementation Agent's Task write mode and blocks the armed Task's edit,
  naming the Task and telling the Agent to report instead of edit; a Task whose mode
  cannot be observed fails closed (Claude Code reads the Task from the caller's bound
  attempt and the session's TaskGraph; Pi uses what the child's write grant was bound
  to). Drift detection remains the backstop. *Why:* an attesting Task's next attempt
  verifies and changes nothing — that used to be a brief instruction, agents edited
  anyway, and each edit surfaced afterwards as terminal drift; now the guard refuses it
  up front. Since loom#323 (ADR-0127) the same mode also holds the attempt's Bash calls
  (§4.4), and its test runs count only over its attempt baseline (§4.6, Run Scope).
- **`enforce-phase-tools`** — the Guarded Skill Machine gate: deny-by-default within
  the machine's declared `enforcedTools`, judged against the **caller's own** machine
  (see 4.5 attribution).
- **`rules-gate`** — see 3.3.
- **`ready-attempt-worktree`** (ADR-0167, on `Read|Grep|Glob|LSP`) — makes the worktree of an isolated
  attempt ready before its agent's first read, so the agent never plans its change on the last commit
  while the main tree holds uncommitted work. The edit and Bash guards ask the same question
  (`claudeHookCallerAttempt`), so whichever call comes first prepares it and the others wait. It fails
  **closed**; a read that is no subagent's in `.claude/worktrees/agent-*` leaves the shim at once.
- **`confine-bash`** (ADR-0167, no hook: a script every shell reads first) — in an attempt's prepared
  worktree the shell starts again under bubblewrap or Seatbelt, with the main tree and the shared Git
  directory read-only. It guards by what is written, not by how the command is spelled, and leaves the
  command's text alone, so permission rules and evidence see the original. `core/bash-confinement.ts`
  decides the limits; `orchestration/bash-confinement.ts` finds the sandbox while preparing. In Claude
  Code the `confine-bash` start hook has the session's shells read it
  (`orchestration/session-bash-environment.ts`), and each spawn checks that they do.
- **`guard-red-then-green`** (ADR-0124, on `Edit|Write|MultiEdit|Bash`) — refuses the write that would
  be an implementation attempt's first write to a Task implementation file while its epoch records no
  qualifying red. After such a write no continuation of the epoch shows I6, so the refusal removes no
  path stop would accept; it names the failure kind stop would mint and the exact trusted run to make
  (`helper run-tests` over the Task's test files in an engine-run graph). The pending facts are the
  minting rule's own (`pendingWriteFacts`, the only producer of `PendingWrites`), so a Bash redirect or
  `tee` is guarded like a file tool; the epoch is the caller's binding by the recorder's attribution
  and the Task its sidecar names. The sequence is one shell entry, `guardCallOrder`, which both
  harnesses run: the Pi child's `tool_call` guard runs it for the Task its write grant names. It fails
  **open** through one rule: every unreadable input and fault is a `stand-down` naming why (a
  `systemMessage` on Claude Code, stderr on Pi), an unattributable caller and an unparseable session
  id included; stop stays the authority for the order the Task owes. Under a refactor reopening (ADR-0151) the same shell
  reads the order the Task's Proof owes (`OwedOrder`) and refuses its first implementation write while
  no bound green of the scope's test files is recorded (`decideRefactorWrite` over `readGreenBaseline`,
  the fold its verdict reads).

### 4.4 The Bash guards and the shared shell grammar

**`core/guard-state-file.ts`** — deny-by-default protection of the State File, the
subagent evidence/binding files, and machine definitions against Bash writers.
Since #219 its question is **"what does this line write?", not "what does it
mention?"** — a line naming guarded state was once judged by whether each segment's
head *looked* read-only, which a segment that rebound a command name could defeat
(`cat(){ rm "$1"; }; cat <state>`, `alias cat=rm`, `PATH=…`, `LD_PRELOAD=…` all rewrote
the State File through the old contract). Design, verified in source:

- A line that writes nothing it could name as guarded state passes untouched, whatever
  it mentions. A line that can is judged as a **pipe-chain**: segments split quote-aware
  on `&& || ; &` newline, with `|`-linked segments in ONE chain (a pipe carries data — a
  guarded path echoed into `xargs` becomes a write argument two segments later, so the
  chain is one trust unit).
- **Rebinding is the gate, not the exception** (`commandNamesRebound` in
  `shell-command-head.ts`, one rule both Bash guards apply): a segment whose command is
  rebound — a function definition, alias, hash, enable, source, trap, mapfile, an eval
  of runtime text (followed into its literal text), or a `PATH`/`BASH_CMDS`/`BASH_ALIASES`
  /`LD_*`/`DYLD_*` assignment — blocks a guarded line outright; the subagent authority
  guard trusts no head on it. Every segment is judged by the command it actually runs,
  as `analyzeCommandHead` resolves it — the review round that found literal-eval,
  backslash-, quote- and case-arm-hidden rebinders missed by a separator-only matcher
  was closed by deriving the judgment from the same resolution the head analyzer uses,
  not from text position.
- Admissions that write nothing (whatever they mention): **read-only git/gh** (#206 —
  `isReadOnlySubcommandInvocation` admits exactly `git`/`gh` with no environment prefix
  per the audited classifiers `read-only-git.ts` and `read-only-gh.ts`: listed verb
  tables that write no local file; no alias, extension, checkout or download),
  **sort/uniq/find and the text-filter/checksum family without their writing options**
  (`read-only-filters.ts`; `option-words.ts` shared so the classifiers cannot drift),
  **awk with only `-F`/`-v` and a program holding no `>`, lone `|`, `@` or `system`**
  (`read-only-awk.ts`, ADR-0113: the words are read by their literal value, so
  `'{print $1}'` is a program, and `-f`, `-i inplace`, `--source` and a runtime word are
  refused), `pgrep`/`pidof`, reserved words around a command (`do cat "$f"`,
  `if grep …; then`), bindings of names the shell does not read itself (`NAME=value`,
  `for`, `read` — a binding line is judged whole, so `$NAME` cannot carry a guarded path
  into a chain that never names it), a plain **`cd`/`pushd`/`popd`** (ADR-0113: a move
  that may lead toward guarded state — an unknown or climbing target, a guarded one, an
  ancestor such as `.claude`, a wrapped, escaped or `eval`'d move, or a `..` anywhere on
  the line — puts every chain of the line in scope, as a binding does, so `cd .claude && rm
  -rf state` is judged at the `rm`), and a read's redirect to a file whose ONE static,
  lexically-normalized spelling names no guarded state (runtime, glob, brace, `~` targets,
  `<>`, `>&file` and relative targets on a `cd` line stay blocked).
- A **whitelisted helper** (`WHITELISTED_HELPERS`, matched token-by-token at the segment head;
  a helper vouches only for its own segment and never for protected-dir writes) passes;
  sed, perl, xxd and base64 stay blocked, and so does awk outside the form above
  (their programs or options write).
- A **known heredoc word** (`"$(cat <<'EOF' … EOF)"` standing as a whole double-quoted
  word) is static text to the classifiers, so a `gh` comment body may mention a state path;
  its placeholder keeps the guarded class for every writer and redirect, and a word whose
  text starts with `-` stays opaque (it could be an option). Path views also fold `.` and
  `x/..` segments beside the unfolded spelling.
- Pattern tests run against a **quote-collapsed view** (`.cl'aude'/state/active_'task_graph'.json`
  still names the file) — collapse only errs fail-closed. A glob token is also tested cut at
  the word-ending metacharacters, beside the uncut token, so `(rm -rf .claude/stat*)` globs the
  state directory as its spaced spelling does (`globTokens`). A token that is only
  substitution output (`$(cat f)`, `./$(a)/$(b)`) carries no literal text and names nothing,
  as `$X` names nothing: `rm -rf $(cat f)` and `cd $(cat f) && rm -rf state` are out of
  scope, like their variable spellings. An output still reaches guarded state through the
  text it completes (`.claude/stat$(printf e)`, `$(cat f)/state`) and the text its body
  spells (`$(echo .loom)`) (ADR-0148).
- Every command text is judged **as written and in its plain spelling** (`plainReading`, ADR-0179), and refused
  when either is: the scanners below know quotes and little else, and a comment's apostrophe, a continued
  line or a quoted newline beside a here-document hid the command after it. Text bash may not parse is searched
  whole for a guarded name.
- **A text handed to a shell of its own is judged as a typed line** (`core/shell-nested-programs.ts`, ADR-0179): the
  program of a `bash -c`, `eval`, `xargs`, `find -exec` or `env -S`, a trap's action, a here-string, and literal text
  piped or printed to a shell, through a group, a loop or a branch too. It is judged at every depth, and whether or not
  the outer line names guarded state, since the quotes inside the text are the inner shell's. What `printf` and `echo`
  print is read as they print it, line breaks and escapes included. A text the guard cannot tell is refused where a shell
  gets it.
- **A text that no known route opened is judged too, on a line that holds a program known to run texts**
  (`core/shell-loose-texts.ts`, ADR-0179): what is printed, a here-document and a here-string, and beside a shell the value
  of a variable. Such a text is refused when it would be refused as a command, though no route is known, and so is a line
  nested too deeply to look for one in. The net is not whole: it leaves out the texts whose refusal cost too many harmless
  commands, such as what is only written to a file or kept as a Git or GitHub message, and it does not know every program.
  The refusal shows the text and says to write it to a file, or to give it a call of its own. The subagent authority guard
  has the same net, and its refusal names the rule that the text breaks as a command.
- **Brace expansion** is read one word at a time, as bash does it (`braceWords`), so a script full of object
  literals is not refused for its size, and a group inside a function body or a group command is expanded:
  `{ rm -rf .claude/sta{te,x}; }` names the state directory (ADR-0199). The plain spelling writes the words out
  (`core/shell-brace-expansion.ts`, ADR-0179), so a command's name and its operation are read from them too. A command
  of which some words are not known, because they are too many or because bash versions make different ones, is refused by
  every guard, whatever part of it they stand in.
- **One decision reads its command within one budget** (`ReadingBudget` in `core/shell-match-views.ts`, ADR-0199),
  in this guard and in the subagent authority guard. What a guard spells out, matches, places, parses, resolves or reads
  from a script is charged before it is done, as so many characters. A command that costs more is refused for its size:
  the refusal says that the guard could not read it all, and says to split it and to write long text with the Write tool.
  The authority guard's also shows how the command begins. A refusal found before the budget is spent stands.
- **Substitutions** (`$(…)`, backticks, `<(…)`, `>(…)`) are extracted and recursively
  judged depth-capped, then replaced by placeholders that preserve guarded-token
  status; unbalanced substitution syntax fails closed. A path segment that is such an output may be any
  number of parents (`.claude/a/$(echo ..)/state`), and every path the word may be is matched
  (`foldedPaths`, ADR-0179). A substitution's output is a
  word tag (`core/shell-word-parts.ts`, ADR-0117): a reserved noncharacter code unit
  that no outside text can spell. The command line, configured directories, scripts the
  guard reads and decoded `$'…'` escapes are read through `literalText` first, so a typed
  `∗` or `≡` is judged exactly as `é` is, and a refusal shows a tag as its glyph
  (ADR-0125, loom#314). The types enforce it: the guards' entries take only `LiteralText`,
  the configured locations and the subagent context are read by one walk (`literalFields`),
  and every refusal field is shown by one walk (`displayFields`) as `DisplayText`.
- **Heredocs** are data unless the owning group executes stdin (interpreter reading
  program from stdin, recursing into inline `-c` programs) or the body is unquoted
  with live substitutions. Prose in a quoted heredoc is never judged as a command.
- Everything unparseable or unbounded fails closed — including writers nobody
  enumerated (patch, rsync, shred, `git checkout --`), wrappers (`xargs`,
  `env`, `timeout`), and the indirection seeds of the earlier rounds (bare
  `VAR=<state-path>` where the shell reads the name itself).
- **One owner of engine path classes (#204).** #192/#196 were one bug in two observers
  that each kept their own engine-path list, and a third list had already drifted
  (remediation excluded Claude Code's state/review directories but not Pi's — a Pi
  remediation could stage Loom evidence). `core/engine-owned-paths.ts` now defines every
  path class the engine writes or protects and classifies a path
  (`engineOwnedPathClass`, `isEngineEvidencePath`); task scope, the workspace digest,
  defect accounting, remediation, config, populate and the manifest helpers all read it.
  *Why:* a second site for "which paths are the engine's" was the drift that shipped.

**The shell grammar — one walker per concern, shared by every guard.** This is the
single most important structural decision in the guard layer. Rounds 15–18 suffered
"twin-scanner drift": two copies of the quote scan had already diverged (two counted a
backtick as a quote opener, one didn't), so `` $(`a)b`) `` was read as closing early.
The fix was not another patch but a consolidation into pure modules both the guard and
the evidence ledger build on — the guard *sees* and the ledger *mints* the same spans:

| Module | Owns | Divergence it killed |
|---|---|---|
| `shell-quoting.ts` | THE one quote lexer (`lexShellQuotes`) and its unquoted projection (`scanUnquoted`): the segment splitter, env-prefix strip, fused-redirect split, redirect scans and the evidence word reader all walk it | backtick-as-opener drift (round 15–18 class); six later hand-copied loops |
| `shell-substitution.ts` | THE one substitution traversal (`scanSubstitutions`: quote state `'"/null`, `'` inside `"…"` literal, `$(…)`/backticks live in double quotes) | the round-20 double-quoted-apostrophe regression, round-21's incomplete fix |
| `shell-normalize.ts` | THE one word normalizer: quote stripping, backslash escapes, line continuation, ANSI-C decode (NUL truncates), `$"…"`, parameter expansion — including the **default** forms (`${x:-w}` yields `w`) and the **alternate** forms (`${x:+w}`/`${x+w}`: empty on unset, `w` on set — the round-24 fail-open). Two entry points: `normalizeShellSpan` (the evidence reader's redirect word, every variable unset) and `normalizeShellVariants` (the guard's matching view: every reveal/empty combination of the optional word forms, null past the bound) | guard vs evidence scanner disagreeing about what a word *is* |
| `shell-line-lexer.ts` | THE one walk that knows where in a whole text bash is (`plainReading`): it respells comments, continued lines, backticks, `${ …; }`, here-document delimiters and what else the scanners read otherwise, so none of them needs a rule for it; pinned against real bash (ADR-0179) | `# it's` read as an open quote by every scanner, and each of them fixed alone |
| `shell-ansi-c.ts` | shared `$'…'` decode | `\x2e`-spelled paths seen by one scanner and not the other |
| `shell-command.ts` / `shell-command-head.ts` | segment splitting (an `&` or `\|` binds to a redirect only after a `>` the walk read unquoted: `>&`, `>\|`, and an `&` after such a `<` too: `<&`; `readShellOperator` owns that walk for the splitter and the heredoc group walk alike), tokenizer (`( ) { }` standalone so compound syntax never hides a head), wrapper unwrap (`sudo env timeout …`), the read-only head | truncated-body analysis; `echo \>& rm <state>` read as one `echo` |
| `shell-redirects.ts` | THE one output-redirect scan (`redirectsOf`: file-write, fd-dup, stderr-discard, and the targets a guard cannot name — file-dup, read-write, process-substitution, missing-target); `hasOutputRedirect`, `outputRedirectTargets` and the evidence reader's `redirectTargetsOf` are its projections, each by an exhaustive per-kind table | `>\|` named to the guard, minted as nothing |
| `shell-heredoc.ts` | opener-line groups (compound-tracking), body data-vs-executed judgment; THE one answer to what a command does with its stdin (`stdinUse`), for a here-document and for every other route | the heredoc inline-program gap; a loop that reads and evals known to run a here-document, and not a here-string or a pipe |
| `shell-inline-program.ts` | THE one table of interpreters and the one reading of an invocation (`readInterpreter`): every program it may run (`ProgramSource`: inline, file, module, stdin), by its own option grammar (`InlineGrammar`; ADR-0150, ADR-0209); where shells or versions differ, each way is followed | `perl -lne`, `python3 -Sc`, `bash -ec`, `perl -e a -e b` read as no program: friction on a brace regex, and code never judged (#315); three lists of interpreters and a second flag scan for stdin (#388) |
| `shell-brace-expansion.ts` | the words bash makes of one word's braces, in bash's order (`braceExpansion`), for the plain spelling; both readings of a word of which bash 5.3 and older versions make different ones (ADR-0179) | an operation read from the word as typed, while a path was matched in every spelling of its braces |
| `shell-nested-programs.ts` | THE one answer to which texts a line hands to a program that runs them (`lineTexts`), each as that program receives it: per segment, from its words and on its stdin, and those no one segment runs (a trap's action, what passes through a group or a loop). `nestedShellTexts` is its projection for a guard to which places are nothing (ADR-0179) | a path split by quotes refused when typed and allowed inside `bash -c '…'`: one guard descended, the other read the text as words; then two lists of what a pipe or a here-string feeds a shell, and a shorter one for a compound than for a command |
| `shell-argument-commands.ts` | the commands that `xargs` and `find` start from their own words (`argumentCommands`), and whether the one `xargs` starts runs nothing of what it is given (`givesOnlyArguments`), which `stdinUse` asks for every route (ADR-0179) | `xargs grep` read as a program from a here-document and as data from a pipe |
| `shell-printed-text.ts` | what `echo` and `printf` print of their words (`printedBy`): a format is parsed into its pieces once and used again until no word is left; what it cannot tell is `unread` with the reason (ADR-0179) | the words of a `printf` joined with blanks where its format puts each on a line of its own |
| `shell-loose-texts.ts` | the net under the readings above (`looseTexts`): every text of a line that no reading opened, on a line where a program may run it (ADR-0179) | a list of routes to a shell that each review found one more of |
| `shell-match-views.ts` | reveal-monotonic matching views + glob intersection vs a directory, and the budget one decision reads within (`ReadingBudget`) | guards missing brace/class/parameter spellings of a path |
| `shell-path-pieces.ts` | where a path may hide in a word or a token of code, and whether the shell globs it there (`PieceExpansion`: a whole word is `globbed`, text inside one or code is `embedded`); the one text for every spelling of a path (`lexicalPath`) | a Javadoc `/**` inside a quoted script read as a glob reaching `/tmp` (#378) |
| `shell-write-targets.ts` | the ledger-side reader: redirect targets (`redirectTargetsOf`: by kind, valued by the normalizer), `tee`, `mv`/`git mv`/`cp` destinations (device streams never targets) | evidence missing writes the guard would see |

`tests/core/guard-state-file-walkers.test.ts` pins the walker contracts so any future
drift is caught by an independent reference expectation. **Why it works:** the guard's
matching view and the ledger's minting view are derived from the same normalization,
so "the guard taught X" can never again mean "the evidence scanner does not know X".
**Residual:** this is still text-level judgment of command strings, not an execution
graph — see §8.

**`core/subagent-authority.ts`** (ADR-0067 D6) — a subagent may not change audit or
orchestration authority: only read-only helper operations (the split **derived** from
each helper's operation table `subagent` trait, never a hand-copied list), read-only
harness entrypoints, `.git` mutations restricted through `read-only-git.ts`.
It reads text inside a word as bash does (ADR-0147). Each path piece carries its
`PieceExpansion` (`shell-path-pieces.ts`). A `globbed` piece is a whole word, a fused redirect target, a `NAME=`
value, or a part an unquoted metacharacter cuts off, and it reaches every directory it may
match. An `embedded` piece is a `--flag=` value, a piece of a quoted script or a code token.
It matches at or inside an authority root but never reaches an ancestor of one. A pattern
that code hands a known expanding call (`glob.glob("/t*")`, `code-pattern-expanders.ts`)
reaches as a globbed piece does (loom#418). A redirect
fused to the word before it is a write. A here-document is classified by what reads it
(`HeredocBody` in `shell-heredoc.ts`): shell text, an interpreter's code (its `program`
judged by `judgeCode`, never as shell lines), or data. Which commands are interpreters, their inline programs and whether
they run their stdin come from one table (`shell-inline-program.ts`, ADR-0209). Inline programs are judged as code, and their words are never path arguments of the segment.
A refusal names the rule that matched.
The sole bare `helper report-problem` invocation passes before any of this, since its quoted statement is
prose and no path (`isProblemReportCommand`, ADR-0178). Any other command that runs it, also through a wrapper,
a script or interpreter code, is refused as `composed-problem-report`: it would print a receipt nothing records.
A command that costs more to read than the budget of its decision holds is refused as `too-much-to-read` (ADR-0199). The
two other readings of the same walk answer for it as well: the Git pass refuses it, and Pi's check of a parent's
`verify --from` blocks it, because it may import a verification run.
Explicitly **defence in depth**: a ballot's authority rests on the capture-attestation
data path, not on this fence (see §8.5).

**The attested-scope pass** (ADR-0127, loom#323; `attestedBashRefusal` in
`core/attestation-writes.ts`, shell `handlers/attempt-bash-guard.ts`). An attesting
attempt whose Edit and Write were refused once used Bash instead. It copied its scope
away, reverted it, recorded a red engine run, restored the files `cmp`-identical and
recorded a green. For a caller whose write mode is attesting, the command is judged
again through the authority module's own protected-path entry point,
`decideProtectedPathWrite`: the attempt's scope (`attemptScope`: declared files, files
modified earlier, attempt-baseline artifacts, placed under the absolute project root
and in every spelling) is its only protected paths, and no audit run is set. Whatever
it refuses is blocked, naming the Task and, where the guard names one, the path. That
covers a write, a move, a deletion, a copy, a `git checkout`/`restore`, a redirect, or
a command on a directory above a scope file. There is no second classifier, and the
attestation pass never reads the guard's rule names.

Two commands are exempt, each only as the sole bare invocation the recorder mints from:
`helper run-tests` (`isEngineTestRunCommand`) and `helper report-problem`
(`isProblemReportCommand`, ADR-0178). An attesting attempt whose scope holds no file
runs no other command. The caller's attempt is read as the edit
gate reads it:
- Claude Code: `claudeHookCallerAttempt`, in `guard-subagent-authority` after the
  authority pass; a rostered implementation caller whose binding is pending or refused
  runs no command, as it makes no edit;
- Pi: the child's write grant (`childAttemptAuthority`), in `piAttemptBashDecision` after
  `bash-authority`; a child whose grant was rejected runs no command, as it makes no edit.

An unobservable mode or an unresolvable project root fails closed. *Why:* a guard
gives fast feedback but cannot see an interpreter or a script. The authority is the
Run Scope (§4.6).

**The shared-tree Git pass** (ADR-0221, loom#590; `decideSharedTreeGit` in
`core/shared-tree-git.ts`, same shell). Attempts in one tree share its index, stash and
`HEAD`, so one attempt's `git add`, `commit` or `stash` takes in or moves another's
half-written files. For every attempt, implementing or attesting, each Git command on
the line, found by the authority module's own walk (`gitInvocations`), is refused when it
writes the index, `HEAD`, a branch, the stash, the files or a shared record of the
project's repository (an existing tag or note, a reflog, a worktree's record, the
configuration, objects nothing refers to), or when the guard cannot tell. Plain `git apply`
and `git merge-file` are let through: they name the files they edit, as an Edit does. An
attesting attempt is asked this after its own rule. One map
(`GIT_SUBCOMMAND_JUDGMENTS`) says of each subcommand whether every form leaves that state
alone, writes it or runs a command, or that its words say which, since many have a form
that reads and a form that writes; `shared-tree-git-forms.test.ts` runs the allowed forms,
except those of the subcommands it lists as not run, each with its reason.
The options that run a command are one table (`GIT_COMMAND_OPTIONS` in
`core/read-only-git.ts`), shared with the classifier of read-only Git. A name the map
does not hold may be an alias and is refused. Another repository is free, judged by the
resolved directory (`isInRepositoryOf`); a linked worktree and a submodule are the
project's. A script file is refused only for a certain write, here or where the
repository could not be observed; one that cannot be read is allowed. The one exception
is a restore call of the brief's shape by an implementing attempt (`issuedRestoreRoot`):
over files its Task alone lists, from the Task's start commit or, where none was recorded,
from any full commit id, run from the attempt's own root. *Why:* no attempt needs a commit,
since the engine reads its files from disk. Git inside a program is not on the command
line; the wall against that is a worktree per attempt (ADR-0167), which is not the default.

### 4.5 Guarded Skill Machines and the evidence ledger

A **machine** is a phase diagram for one agent type; the agent's own attributed tool
calls are the events. The shipped machines (code-implementer, distill,
frontend, java-test, security, security-hunter, ts-test) share these mechanics:

- **Digest pins (ADR-0076).** The engine does not trust the `machines/` directory:
  `machine-pins.ts` compiles in the SHA-256 of every shipped definition; the loader
  admits only exact-byte matches, and the pin set (not the directory listing) says
  who is gated. Tampering can make a gate stricter, never weaker. `npm run
  pin-machines -- --check` and a byte-compare test keep pin and file in lockstep.
  *Honest residual:* the pin is engine source the user's account can write — see §8.4.
- **The evidence ledger** (`<session>.evidence.jsonl`) holds **facts only**, five
  kinds: `FileRead`, `FileWrite` (`via: tool|shell`), `TestRun` (two origins: an
  `agent-command` runner at head position with a parsed structured report, or an
  `engine-run` run minted from a `helper run-tests` receipt, §4.6), `SandboxRun`
  (nonce'd sandbox script), `ProblemReport` (that the agent ran `helper report-problem`,
  and what it said; no judgment reads it, §4.6). Judgments (trusted, passed, red-then-green) are **computed
  at read time, never stored**. Transcript text is never a fact.
- **One minting rule for both harnesses** (ADR-0027): Claude PostToolUse/Failure and
  Pi child tool_result both reduce to a `HarnessToolCall` → `extractEvidence` (pure)
  → append. A matrix test feeds identical fixtures through both adapters and asserts
  identical records — the harnesses cannot drift.
- **When a TestRun is trusted** — three rules, each closing a forgery class:
  1. *Freshness is call-scoped*: the PreToolUse Bash hook stamps call start
     (`<session>.callstart.json`); an artifact may vouch only within [call-start − 2s
     slack, +15 min cap]; missing stamp ⇒ artifact-backed sources rejected loudly,
     only call-scoped stdout reporter JSON can vouch.
  2. *An agent cannot author its own report*: an explicit `--outputFile` the agent
     wrote in this epoch (file tool or shell, including on the judged command line)
     is vetoed — `printf '{…}' > r.json; npx vitest --outputFile=r.json` does not pass.
  3. *Exit ownership must be provable*: the line's exit is credited only to a sole
     command or the last segment after `&&`/`;`/`&`/`|` (with backgrounded tests and
     `$(…)`/`<(…)` nested runners never owning it). `npm test || true` yields
     `exit: null` ⇒ untrusted.
  A zero-exit run counts as a pass only with a parsed report showing ≥ 1 executed test
  and no failures; zero executed tests (none declared, or all skipped, pending or todo)
  is a trusted **non-pass** (ADR-0100). A later file write demotes an
  earlier pass. Untrusted verdicts carry a label naming how weak they are
  (`low-trust`, `degraded`, `fallback`, `snapshot-read-failed`).
- **Attribution** (pure `attributeEvidence`): a call with `agent_id` records only
  under that agent's binding line; reserved/unsafe/duplicated ids record nothing —
  never credited to a sibling. Calls with no `agent_id` fall back to the
  **sole-active rule** (recorded only while exactly one subagent is active and one
  machine is bound; contention stands down). Pi children are exact by construction:
  each is its own process recording under its parent-issued write grant's epoch.
- **Binding liveness**: bindings carry a TTL (shared 60-minute constant with the
  SessionStart sweep); a gated agent dying without its stop hook cannot gate the
  session forever. The sweep deletes a session group only when everything idled past
  TTL, never the starting session, and never a session whose TaskGraph pointer still
  exists — an orchestration paused overnight keeps its ledger. A session whose run
  binding registry names an open run is kept for up to `OPEN_RUN_GRACE_MS` past the
  TTL (ADR-0101), so a standalone run's captures still bind after an idle wait.

### 4.6 Proof, attempts, and settlement

- **Implementation Attempt**: one engine-reserved execution of one Task under one
  semantic attempt ordinal and one **immutable byte baseline**. Only engine-issued
  attempt authority can settle it. A Task id inferred from ambient state is cleanup
  evidence, never completion authority.
- **Attempt lifecycle**: attempt 1 fails ⇒ exactly one attempt-2 retry is issued
  (typed admission, prompt/context authority in `implementation-retry.ts`); attempt 2
  fails ⇒ terminal escalation, published in status. There is no attempt 3.
- **Attempt Faults and the Environment Block Cap (ADR-0130)**: an attempt that cannot be
  settled on observed evidence settles a typed fault, classified once in
  `ATTEMPT_FAULT_TABLE` (`attempt-fault.ts`) as the agent's or the environment's, with no
  default arm. An agent fault (`unsafe-write-path`; on Pi `malformed-tool-call`) is a
  semantic failure on the attempt machine: it consumes the attempt and the retry appendix
  names it. Both harnesses read write paths through one seam, `transcriptWriteTargets`
  (`utils/repository-path.ts`), which sets an absolute write outside the repository aside
  rather than faulting it. `receiptFaultOf` is the one reader of a receipt's recorded
  faults. An environment fault settles `infrastructure-blocked` and records
  `environment-fault:<kind>`; the third consecutive one on a semantic attempt
  (`ENVIRONMENT_BLOCK_CAP`, `environment-block-cap.ts`) is a terminal escalation
  (`environment-blocks-exhausted`) that only `helper orchestration remediate` retires. The
  count is a pure fold over the receipts shared by the projection, the Oracle and the retro
  facts; a reclaim that reaches the cap at registration installs no replacement attempt.
  `settlement-remedy.ts` renders what follows every settlement, with the exact remediate
  command. *Why:* an agent's own defect cost nothing and could repeat for ever, and a broken
  environment re-dispatched without end. *Residual:* blocks minted before ADR-0130 count
  nothing, so an in-flight history may escalate up to three blocks late.
- **Proof obligations** (`proof-obligations.ts`): completion, required regression pass,
  required new tests, **test-first evidence where owed (I6)**, declared artifacts
  changed (engine-written skeleton bytes subtracted), completion conformance where the
  contract owes it. A Task's `verification_policy` carries independent
  `regression`/`new_tests` arms, each `required` or `waived` **with a typed reason** —
  no policy waives artifact proof or review.
- **I6 red-then-green**: did one attempt epoch show a behavioral red on the Task's own
  test files (frozen test-file classification per ADR-0025) before the first
  implementation write, then green? The judge (`red-then-green.ts`) reads the
  ledger epoch view and, under an engine-run graph, the Run Scope bytes too (ADR-0154):
  an admitted run whose scope observed an implementation file that every
  pre-implementation baseline records, at bytes none of them holds, witnesses the
  write. *Honest residual:* without engine-run scopes a write made
  through an interpreter or generator leaves no FileWrite, and even with them a write
  made and undone between runs is invisible — see §8.2.
  Since ADR-0124 the verdict is the last step of one fold, `readRedThenGreen`, which says
  where an epoch stands (`RedThenGreenProgress`: red-owed, implementation-open,
  order-broken, green-owed, shown, no-test-files). The in-flight feedback reads the same
  fold: `guard-red-then-green` refuses the write that would break the order, and
  `record-evidence` (Pi: the recorder's `tool_result`) tells the model at once when a
  green follows the red with no implementation write recorded. A property test pins that
  every refusal and notice names the failure kind the stop verdict gives at that event.
- **The Task Mutation Check (ADR-0071)**: while an implementer is still working,
  survivors of a mutation run over the Task's changed owner lines are named at the
  stop — via a record `helper mutation-check` wrote (the stop runs nothing), so the
  expensive run happens inside the attempt, off the stop path.
- **Stop checks** (`handlers/subagent-stop/stop-checks.ts`): one stop shell, one
  planner (`planStopChecks`, ADR-0024/0028) runs the Acceptance Stop Check then the
  Affected-Test Stop Check, with sequence/lock/budget/counter discipline. A changed
  Java fixture (a Test Support File) runs through the tests that reach it, never as
  a target (ADR-0111). The
  Acceptance Stop Check enforces what a claimant owes when its agent tries to stop
  with contract obligations open (skeleton conformance included).
- **Open Stop Checks (ADR-0171)**: what a stop let through without an answer (undecided,
  or failed at its cap) stays listed in `helper orchestration status` for the Wave, with how
  often the stops were held, on Claude Code and Pi. It blocks nothing and is not completion evidence.
- **A Pi child is held too (ADR-0216)**: from Pi 0.87.0 a child runs its stop checks, or judges
  the end of its phase, before it ends, and works on when they fail. The parent judges again.
- **Lint settles a Task (ADR-0164)**: the Wave Gate's full-tier lint also runs over a
  Task's changed files at its stop (blocks) and at its settlement (refuses), so the
  agent that wrote a violation fixes it, not a remediation after the Wave.
- **The Verification Manifest** (`.loom/verification-manifest.json`): the **operator's**
  file; the fixed Wave completion commands and optional settings. Population freezes
  it, so no Agent can ever supply command authority; absent file freezes engine
  defaults (reserved checks only). *Why:* "which commands decide done" is operator
  policy, and an agent-authored test command is a self-graded exam.
- **The completion suite**: the Wave Gate's frozen check bundle (acceptance runner,
  affected runner, owner verification, …) — everything enters one **suite digest**, so
  receipt reuse, workspace binding, and replay are uniform for every check. A check whose
  operator declared `unaffectedBy` is answered from its last clean pass while nothing else
  changed (ADR-0194). A check stopped at its time limit decided nothing: the gate blocks and
  a resume runs the suite again in the same run (ADR-0200). The operator can raise the limit of one
  check for the rest of the run (`orchestration raise-time-limit`); the manifest stays as frozen.
  While it runs, each check's start and end is told on stderr (`wave-suite-check-started`, …).
- **Population refuses unprovable rosters (#202, Cause 3a).** Graph invariants that used
  to surface only at settlement or a Wave Gate are checked at population: a Task owing
  red-then-green whose file list holds no file the frozen classification calls a test
  file (it could only ever fail no-test-files); a Task owing red-then-green under a
  manifest with no affectedRunner (no engine run could prove it); a completable
  Requirement no Task names in spec_anchors (every Wave Gate's spec-check would report
  it ownerless). Runner presets (`core/runner-presets.ts`) give known runners as
  `affectedRunner` presets at manifest time.
- **`orchestration rescope-task` (#203, Cause 3b).** A pending Task whose file list cannot
  satisfy its policy is repaired in place instead of re-populating every Task: pure
  decision under population's own file-list rules (same-Wave ownership, sealed paths,
  protected paths, frozen contract paths, export bindings, the I6 test file), Proof
  re-derived, attempt baseline cleared, idempotent; a population-baseline Task gains the
  added files as Git held them at its start SHA.
- **Regression attribution (ADR-0080, #210, Cause 1).** A trusted failing run no longer
  fails the settling Task when every failing file belongs to another not-yet-implemented
  Task of the same Wave, the run recorded per-file results, and at least one test outside
  those files ran and passed (`core/regression-attribution.ts`); the evidence label names
  each excused file and owner. A later FileWrite still demotes an attributed pass. *Why:*
  parallel Waves share test files mid-flight; failing a Task for a sibling's in-progress
  file was a false block the panel kept having to refute.
- **Roster liveness (#211/#207).** A Claude Code subagent that dies on an API error never
  fires SubagentStop, so its `.active` roster entry stayed forever and blocked
  adopt-engine-revision, reopen-task, rescope-task and sole-agent attribution until
  removed by hand. `core/roster-liveness.ts` judges a typed TranscriptObservation:
  never-started (no transcript past a grace period — #207 — or a transcript that holds no
  record and has gone quiet: a spawn interrupted before its first record), aborted (last
  transcript record is the API-error record and the transcript has gone quiet) or stopped
  (last record is the agent's SubagentStop hook record and the transcript has gone quiet:
  the agent finished but its line outlived the stop), so a dead entry is dead by evidence,
  and a retried, unblocked or resumed agent that writes again is alive. Every roster read
  and rewrite goes through one line codec that drops NUL bytes, so a line damaged by a run
  of NULs glued to its front still reads, matches its agent's removal and is persisted
  clean, instead of parsing as a placeholder no rule judges. #207 also fixed the
  CLI exiting before pipe output drained (`utils/exit-after-flush.ts`: an immediate exit
  delivered 128 KiB of 1 MiB under a paused reader) — set the code, let the process end.
- **Agent and Reservation Liveness (#301/#227, ADR-0123).** Every roster entry is judged
  by its own harness's evidence as live, gone with a reason, or unknown with what it lacks
  (`judgeAgentLiveness`): a Pi entry by the host process its `host:<pid>:<start>` column
  names (`machine/host-process.ts`), a Claude Code entry by its transcript (now also
  ending in the interrupt marker), anything else unknown until its session has been silent
  for an hour. A held implementation reservation follows the agent serving it
  (`core/reservation-liveness.ts`): a claimed one its claimant's liveness, an unclaimed one
  a 10-minute start window and then any live or unknown implementer on the graph. It is
  never reclaimed by age alone, and each reclaim records a typed Reclaim Reason
  (`core/reclaim-reason.ts`) that `helper retro-facts` tallies. *Why:* the 10-minute
  graph-wide TTL could reclaim a live claimant the graph scan did not see, held a dead
  agent's reservation while any sibling ran, never judged a Pi entry, and recorded no
  reason. Quiescence is one probe (`observeGraphActivity`, `core/graph-activity.ts`):
  the refusal and the holders it names come from one observation. Evidence that cannot
  be read fails closed and is never forged: an unreadable or unparseable bound roster
  and a sidecar whose file name keys no agent are Unjudgeable Evidence that holds until
  repaired, an unreadable session heartbeat is never taken for silence, a Pi host start
  time that could not be read is written `?` with a stderr note, and an unavailable
  observation holds every reservation with its reason in the refusal. Every judgment of
  one dispatch uses its observation's own instant.
- **Settlement**: the engine's single decision on one piece of submitted work, in one
  atomic transition. Late or duplicate evidence settles nothing.
- **Engine-run test evidence (loom#198 Cause 1, #201)** — the newest tier, which moves the
  test execution itself into the engine: `helper run-tests --files <path>…` runs the frozen
  Verification Manifest's `affectedRunner` over the test files the **agent names**, with the
  engine choosing the runner, its arguments, working directory, timeout and report path —
  all from the frozen manifest. The run prints a receipt line (`LOOM_TEST_RUN_RECEIPT {…}`)
  as the LAST stdout line after the runner has exited and its process tree is gone; the
  runner's own output goes to stderr before it, so a test printing a forged receipt line
  cannot reach the receipt slot even where a harness merges the streams (Pi). The receipt
  binds the run to the canonical repository root and the frozen manifest digest
  (`EngineRunBinding`, one parser for the receipt and the ledger's TestRun origin);
  settlement admits it only when both are its own TaskGraph's. In a graph that froze
  `test_evidence` engine-run mode, this is the **only** run that proves I6 — the evidence
  recorder mints an engine-run TestRun from the receipt and settlement admits only such
  runs; population freezes which mode the graph uses. A run whose report cannot be read
  back, is not UTF-8, or changed after the run prints no receipt and refuses, instead of
  becoming a runner-crash red; a run that did not finish (timed out, killed, could not
  start) proves nothing. The run holds the tree's runner lock the stop checks
  hold, so a stop check and this run never write the same report at once. For a Task that
  owes new tests, a green run of a test file it modified also runs that file at its
  `start_sha` bytes in an isolated worktree (the baseline arm, ADR-0118), and the receipt
  carries both runs' testcase identities, which settlement compares instead of reading the
  file's source text. *Why it works:*
  the agent keeps semantic judgment (which files to test) while every mechanical authority
  (what runs, where, how long, what report, which receipt) is the engine's — closing the
  agent-writable-report residual of §8.6 at its root for engine-run graphs.
  **Run Scope (ADR-0127, loom#323).** A receipt said what ran, not which bytes it ran
  over. An attestation child staged a red over reverted scope files and a green over the
  restored ones, and both counted. The run now snapshots every live attempt's scope
  (`attemptScope`, the set the Bash guard holds) while it holds the runner lock, just
  before the runner starts and just after it exits. The receipt (schema 3) and the
  TestRun's `engine-run` origin carry `steady`, `moved` (with the artifacts that held
  still) or `unobserved` with why (a failed snapshot, an older receipt, a ledger line
  from before Run Scopes). A run shows an artifact's bytes only when that artifact held
  still, so a sibling's write voids nothing of another Task's. Settlement then applies
  two rules:
  - an attesting attempt admits only a run that shows every artifact of its attempt
    baseline at its baseline bytes;
  - the qualifying I6 red (the first red before the first implementation write) counts
    only when it shows each implementation file at its attempt-baseline or
    proof-baseline bytes; a red after that write keeps its own order gap.
  `helper run-tests` says on stderr why a run counts for nothing: an unobserved scope
  with its reason, any attesting Task whose files the run did not show, and any Task
  whose recorded baseline cannot be read.
  **Residual:** a change made and undone while the runner runs is invisible to
  before/after snapshots. The Bash guard (§4.4) and the sole-invocation minting rule
  narrow it.
- **Reopening for named Findings (ADR-0176, loom#331).** `reopen-task --finding <task-id>:<finding-id>` must
  name an open Finding of a Task it reopens, and a named Task with open Findings that gets neither a
  `--finding` nor `--no-finding` is refused (`findings-unnamed`), so none is passed over in silence. The audit
  records them, the brief carries each as its reviewer reported it, and a deferral or dismissal recorded before the
  reopening stops standing (`standingDispositions`, by the audit's `dispositionsSeen`): the advisory is issued to the
  next review and holds approval until it is resolved or decided again.
- **Reopen scope (ADR-0093, #234, loom#213 Cause 3; ADR-0149).** `reopen-task --needs
  implementation|tests|comments` (default `implementation`) records what the Finding needs before the
  re-dispatch. Under `tests`, each named Task carries a protected `reopen_scope`
  (`core/reopen-scope.ts`: the `TestsOnlyScope` — the frozen Test-File Classification's test
  and implementation lists plus the reopening's audit position) and its Proof is derived
  once from that scope: `test-files-changed`, `implementation-files-unchanged` and
  regression — no `new-tests`, no I6 order, no declared-artifact proof, so a matrix-row fix
  needs no cosmetic production write. Settlement judges the declared paths whose bytes differ
  from the reopen baseline (`reopenScopeChangedPaths`); an implementation file that changed
  fails by name, a test file that did not change fails, a registered attempt with no captured
  baseline is refused. Typed refusals cover Distill Tasks, contract Tasks, waived regression,
  unclassified lists and no-test-files lists; a repeat reopening is idempotent; conflicting
  `--needs` on the same awaiting Tasks are refused. The scope ends when the lineage settles
  terminally: `implemented` keeps the satisfied Proof as the record, escalation drops it and
  re-derives the default pending Proof, any return to revalidation drops it. A graph that
  never names `--needs` is unchanged byte for byte.
  Under `comments` (ADR-0149, `--runs-root` required) the scope is a `CommentsOnlyScope`: each
  implementation file with its comment fingerprint in the Task's Review Basis, read from the
  basis run and proven to be the basis, and the test files. The Proof is `task-completed`,
  regression (or `test-files-pass` under a waiver) and `implementation-changes-comment-only`:
  settlement fingerprints each implementation file and fails one whose change since the basis
  is code (`implementation-changes-beyond-comments`), by the same classifier the re-review's
  roster narrowing uses, so the Proof and the re-review judge the same bytes. No I6 is owed,
  so the red-then-green guard admits the write. A reopening over files already changed beyond
  comments is refused (`comments-only-code-changed`). `rescope-reopening` re-scopes a
  pending full reopening (or a scoped one whose scope ended by escalation, ADR-0159) to
  comments under the quiescence protocol, keeping attempt history,
  and is audited in `reopening_rescope_history`, which the State File checks against the
  reopening it cites.
  Under `refactor` (ADR-0151, no `--runs-root`) the scope is a `RefactorScope`: the frozen
  classification's implementation and test files, both non-empty, measured from `reopen_baseline`
  as a tests-only scope is. The Proof is `task-completed`, regression (or `test-files-pass`
  under a waiver), `implementation-changed` and `green-before-implementation-write`: the
  green-baseline judge (`core/green-baseline.ts`) reads the epoch through I6's
  `readImplementationEpoch` and `isGreenRun` and requires a green over the pre-change bytes
  (ADR-0127) before the first implementation write; a red before the write is no baseline. Its
  gaps mint `proof:green-baseline-unproven:<gap>`, and the in-flight guard refuses the write that
  would break the order. Distill Tasks, contract writers, unclassified graphs and file lists
  with no test or no implementation file are refused; `rescope-reopening --needs refactor`
  recovers a full reopening stuck on I6, or restores a refactor scope an escalation ended
  (ADR-0159), and the State File proves the scope by the audit or a re-scope that recorded
  `needs: "refactor"`, bounding re-grants by the Task's escalations.
  `rescope-reopening --needs implementation` widens a scope in force to a full re-implementation
  (ADR-0189): no attempt is spent, the audit is what ended the scope, and the State File refuses a
  widening of no scope and a scope that outlives its widening.
- **Red distill baseline (ADR-0177, loom#331 C5).** A Distill Task's `behaviour-preserved` is
  judged first by the code the pass started from: `judgeDistillBaseline` reads the epoch as the
  green-baseline judge does and fails the pass when its runs before the first scope write leave a
  Wave-declared test file red, when the last of them reports any other file failing, or when the last
  of them exited non-zero with no per-file results. Pending acceptance files never count. It fails an
  unchanged and a restored scope alike, and the settlement remedy names the files, their declarers and
  `reopen-task`. The retry after it owes a baseline run, and one that decides each red file its
  receipt names that a Task of the Wave still declares, so it cannot leave the red file out.
  **Residual:** a pass that runs no test before its first edit leaves nothing to judge.
- **Problem Reports (ADR-0178, loom#331 C5).** An implementation agent that finds a bug it may not fix, a file
  outside its list that must change, or a wrong frozen acceptance test runs `helper report-problem`. The recorder
  mints a `ProblemReport` fact from its receipt, as it mints an engine run (where the call is attributed to an agent, that
  agent is told when either was not recorded and why, `core/unread-receipt.ts`), and the settlement copies the attempt's
  own reports to `problem_reports`, whatever the outcome (`withProblemReports`). No Proof or outcome reads one. An
  open report is a failed start prerequisite of its Wave's gate (`openProblemReportsReason`), and status names it
  with its recovery and its command until the operator runs `helper orchestration answer-report`. A repeat adds
  nothing while the report is open, dismissed or filed; a later attempt that repeats one answered `fixed` opens it
  again, shown with the fix that did not hold.
  `helper orchestration hand-report` hands an open one to a pending Task that lists its file: it then holds that Task's
  Wave instead. It is in the Task's brief while it is open, and in its reviewers' packets unless it is handed on, dismissed
  or filed (`core/problem-report-holds.ts`, ADR-0193). `withdraw-task` refuses such a Task.
  Only the bare command is recorded; any other form is refused before it runs. A ledger that could not be read, and a
  report made for another Task or attempt, are said in the settlement message.
  **Residual:** an agent that reports only in prose is not heard, and an attempt whose ledger no settlement read
  loses its reports.

### 4.7 Review authority

- **Finding identity** is `(agent, emission ordinal)` — never model-chosen (an
  agent-chosen id collides across runs, and a k-of-n vote needs an item two verifiers
  can agree they are discussing). A reviewer-emitted item is a *draft finding* until
  attribution gives it identity. Malformed output is a **failed review**, never a
  finding.
- **Review Packet**: immutable snapshot binding Task ↔ base/head revisions ↔ exact
  path scope ↔ diffs ↔ postimages ↔ plan context ↔ proof obligations. Scope covers
  Git-visible leaves at either revision (deleted included, ignored excluded, symlinks
  by target); every scoped path must cover ≥ 1 artifact; **empty scope fails rather
  than broadening to the Wave**. Self-hashes prove integrity; **registration in
  protected state proves issuance** — a caller-authored file with recomputed hashes is
  not authority.
- **Review Generation**: monotonic per-Task implementation revision. Any byte change
  increments it and invalidates in-progress review runs — late evidence for older
  bytes cannot mutate current review state.
- **Review Run**: packet + generation + exact reviewer roster + **ordered active
  Finding ids** frozen at creation. Every expected reviewer's slot carries one verdict
  per prior Finding before atomic finalization, which resolves old findings and
  activates new ones together or not at all. That **Prior Assessment Ledger** binds
  only the reviewer's own answers (ADR-0128, #299): since Wave v5 a payload keys `prior_findings` by
  the issued IDs and the request's schema requires each one, an omission is refused on
  every attempt, and a final attempt's omission fails the slot `prior-unassessed`,
  blocking the gate until `orchestration restart` re-issues it. *Why:* the "clean
  rerun erases the old blocker by omission" failure stays structurally impossible, and
  no stored vote is one the reviewer never cast (ADR-0110's `not_assessed` default
  is gone; stored ones still load and never retire a Finding).
- **Typed citations** (ADR-0182, #331 A4 and A10): under Reviewer Protocol v6 a verdict
  and a critical's references are typed citations, checked against the bytes and the
  specification IDs its request was issued. A place outside the scope, an `unanchored`
  source and a requirement ID without an issued list are checked by form only, and a
  verdict's place outside the scope may name only the prior Finding's own file, when the
  frozen source has no entry for it. A file is absent only when the snapshot recorded that.
  A citation that does not hold refuses the payload, naming the Finding and the citation.
  *Why:* a dissent whose prose missed a pattern was dropped in silence, an invented path counted, and a critical retired on prose alone.
- **Rejected-Attempt Findings** (ADR-0110, #247, #276 item 4): a current refusal
  names every finding the refused attempt reported, in the one diagnostic both the
  attempt-2 retry and `review_error` read. *Why:* a refused payload is never partially
  admitted, so before this a real finding could live only in a refused transcript
  that nothing reads. An answer that is not JSON is read and quoted too, and a finished run
  reports what a refused attempt said and its retry left out (`unansweredFindings`, #433).
- **Batch Tree** (ADR-0181, #481): the engine keeps a digest of every repository file as it
  prints a batch, and the run's next action names each file that differs since
  (`treeChanges`), with the requests that were out. *Why:* a reviewer has a shell, and a
  file it left made the next gate refuse as stale without saying which file. It reports and
  never refuses: an operator may work in the same tree.
- **Resolved ≠ refuted**: resolved requires every expected reviewer to verify the fix
  against one immutable packet; refuted requires panel adjudication (or audited manual
  override). Both retained forever — a wrong refutation is a shipped bug, and a
  silently dropped critical is indistinguishable from one never found.
- **Wire Contract**: the exact machine-readable output a reviewer must emit, fixed by
  protocol version, generated and **stamped** into reviewer definitions
  (`scripts/stamp-wire-contract.ts`) — never hand-edited. Versioned (ADR-0009); runs
  started under an older protocol finish under it. **Protocol v6 (ADR-0182)** is what a
  fresh Wave Gate and a fresh **standalone** review register now: one descriptor, with a
  Wave arm keyed by the issued prior IDs and a standalone arm without them. Since
  **v4 (#214, ADR-0084)** a Wave payload carries no packet identity: the engine binds the
  Review Packet ID and Review Generation from the issued subject, so a mistyped hash can
  no longer exhaust a final attempt, and a payload still carrying packetId or generation
  is refused, naming the envelope it was issued. A run registered under v2, v4 or v5
  keeps that version until it ends; a restart or orphan replacement of a Wave Gate
  issues v6. v3 is not a fresh protocol but the explicit-successor descriptor (ADR-0010).
- **Restart carry (ADR-0089, #222, Cause 1b).** After a restart of an exhausted Wave
  Gate, the replacement run issues only spec-check and the exhausted reviewer slots;
  accepted reviewer slots carry by reference (original slot, request and context
  identity plus `carried_from` provenance, never re-minted), and a Task whose whole
  roster was accepted is not reissued. Carry is admissible only under the same reviewer
  protocol, Review Generation, prior Finding IDs, roster and workspace scope/head —
  otherwise the Task resets as before. The carry plan is decided once under the restart
  lock (`core/wave-review-carry.ts`, pure) and recorded in protected state.
- **Advisory dispositions (ADR-0090, #224, Cause 4).** The operator's advisory decisions are
  recorded on the TaskGraph itself: `advisory_dispositions`, an append-only list written by
  `helper orchestration disposition` (`core/advisory-disposition-wire.ts` builds and parses the record,
  `advisory-anchor.ts` computes its anchor, `advisory-disposition.ts` derives what it means,
  `advisory-disposition-record.ts` appends it),
  the latest record per advisory being its standing decision. The record is a union on `decision`:
  `fixed` has neither anchor nor target, `deferred` has an anchor and an optional target Wave/Task,
  `dismissed` has an anchor and no target; every record carries a reason. The anchor is a sha256 over
  the reviewed bytes the advisory anchors to (its own file when that file is one of the Task's reviewed
  artifacts, otherwise the Task's whole reviewed artifact set), computed by the shell from the same
  reviewed-workspace observer the gate uses. Abandoning the gate run no longer loses the decisions —
  the operation is allowed while the gate is paused on its advisories and after the run is abandoned —
  and one prior selector (`waveReviewPriorFindings` → `issuedPriorFindings`) is the only site that
  turns records into a review's prior Findings: a `deferred`/`dismissed` advisory is omitted from a
  fresh review's priors exactly while its anchor equals the anchor of the bytes now reviewed, so an
  edited file puts the advisory back in front of reviewers, and so does a reopening that names it (ADR-0176). Approval is refused, naming each advisory,
  while any advisory the pending decision request issues has no closing decision (see the ADR-0131 bullet below).
- **Typed advisory decisions (ADR-0131, #330 A1/A6/A7/D7, #249, #319).** Version 2 of the record
  types every reference: `advisory` is a Task Finding or a spec-check HIGH claim, a deferral's `target`
  is a pending Task of a later Wave or `after-run` (resolved under the lock; prose and phantom Tasks are
  refused), and the anchor of a Task Finding is its line and two lines either side when that window is
  unique in its file (else the whole file), held while the window appears anywhere in its file; a legacy
  claim defers only `after-run`. `waveAdvisories` is the one derivation the decision request, the
  operation, approval and the counts read: own advisories, then deferrals routed to the Wave's Tasks,
  then the Wave's spec-check HIGH lines. `openAdvisories` is the closure rule approval refuses on:
  undecided, `fixed` but still active, a version 1 deferral, or a routed deferral not yet decided again in
  this Wave. A routed deferral reaches its target Task's brief (`{deferred_advisories}`, with its own
  `fixed` advisories) and every reviewer packet of that Task (`core/decided-advisories-section.ts`, bound
  to the records the Review Run was installed with by `dispositions_seen`). A new Finding with the same
  Task, file and claim inherits a standing decision. `withdraw-task` refuses a targeted Task, and
  `complete-orchestration` exports leftover deferrals beside the archive. Spec-check capture requires
  `SPEC_CHECK_MEDIUM_COUNT` and refuses an Agent `CRITICAL:` line that names no Requirement id the
  settled floor recorded. A security deferral carries a closed `--cause`; `publish` refuses a run whose
  deferred unit names none, instead of inferring one.
- **Succession carry (ADR-0091, #225, Cause 5).** A fresh Wave Gate start after an abandon (or a
  completed-Wave reopen) succeeds the Wave's latest retired run and carries every reviewed Task whose
  accepted review still judges its unchanged subject. The subject is bound by a **Subject Digest**
  sealed into the acceptance at finalisation (`core/review-subject.ts`): protocol, roster, description,
  agent, plan context, Requirement anchors and contributions, declared and modified files, Review
  Generation, proof, test result, owner-map obligations, contract surfaces, plan file and the reviewed
  workspace scope and head; the seal binds the Task's active and refuted Finding IDs, which a Refutation
  Panel may move between without breaking it. Retired runs become protected provenance
  (`core/retired-wave-review-runs.ts`): retiring an abandoned run's tombstone no longer drops the
  acceptances it recorded. The succession is planned at start and frozen into the registration
  (`prepareWaveGateFacadeStart` → `planSuccessorCarry`; `core/wave-review-carry-plan.ts` reads it),
  the install re-checks each carried acceptance against the observed bytes and Subject Digest, and
  completion admits a carried acceptance only from the registration's lineage. A legacy acceptance
  without a digest is reviewed in full once. The digest covers the plan's path; the plan's path and
  bytes are sealed beside it (`sealed_plan`, #237), so an edit to the plan refuses every Task's carry
  and every narrowed roster (ADR-0094), at a start, at a restart and at the batch install, with a
  reason that names the plan (`planChangeSince`, `core/review-subject.ts`). An advisory disposition
  never breaks a carried acceptance (the digest covers what packets present apart from Findings) —
  the two mechanisms compose.
  `start wave-gate --fresh-review` plans nothing and issues every reviewed Task in full.
- **Standalone read coverage (ADR-0022)**: a standalone reviewer is admitted only
  after the engine observed it read the whole frozen diff. Coverage is **per-attempt**
  and engine-verified; **retries reset coverage to zero** and unread pages are always
  refused.
- **Standalone lineage (ADR-0010)**: advisory publication records the parent's
  complete ordered decisions immediately (policy declared, not observed); a successor
  review joins one exact predecessor result + policy revision, conserves every
  original Finding (id, assertion, severity, evidence, votes), and only new criticals
  or evidence-bound reopenings reach a fresh panel. No automatic predecessor,
  similarity merge, or severity override — a digest or a formally phrased claim is not
  semantic proof.
- **Stop-check notes** surface to the orchestrating session via PostToolUse so agent
  left-notes (#121) cannot vanish.

### 4.8 Panels

- **`panel-kernel.ts`** — the primitives every adversarial panel shares: exact
  candidate/criterion/verifier **slots**, each slot's identity binding its lens or
  criterion (caller prose cannot swap it), **complete-roster parsing** (aggregation
  cannot accept a partial roster), retries, ranking, verdict validation.
- **Refutation panel** (Wave Gate step): N verifiers, each committed to one of five
  **refutation lenses** (`reproduction`, `intent`, `blast-radius`, `security`,
  `test-coverage`; baseline selection always includes reproduction + intent), each
  covering ALL critical Findings, trying to **refute**. Strict majority refutes; ties
  keep the Finding (a false positive costs a cycle; a false negative ships a bug).
  Refuted findings are recorded with lenses and reasoning, never deleted.
- **Architecture panel** (`/loom --panel`): N designers × 5 **design lenses**
  (`simplicity-first`, `type-driven-fp`, `risk-security-first`, `performance-first`,
  `codebase-conventionist`), judges the `architecture-panel` program issues
  (ADR-0213) score every candidate per criterion, engine aggregates, **the user chooses** — ranking is advice. One normal architecture plan
  comes out.
- **Durability**: the architecture panel's parent replays its `spawn-outcome`/
  `engine-outcome` journal through `helper panel-program architecture` (ADR-0096);
  refutation panels persist as a checkpoint whose event prefix must replay exactly
  and is **re-proved on every read**.

### 4.9 The Wave Gate

`wave-gate-machine.ts` is the LC-1 reducer with **proof-carrying authority**:
readiness snapshots and next-action proofs are cross-checked (completion needs the
readiness proof; readiness binds a lifecycle checkpoint and next-action proof) and can
be minted only inside the module — everything else recognises them by identity. Stages
(docs + code): preparing → review issuance → awaiting-review-results → refutation
panel (when criticals) → advisory decision (user) → completion suite (frozen checks +
full-tier lint) → ready-to-complete → **done** (one protected commit stamping the
Acceptance Freeze from the archived suite receipt).

Supporting machinery, each in its own module: membership (whether a request/capture
belongs to this gate), registration (one decision over fresh vs existing runs),
replacement (two pure protected-state transitions), preparation, status facts
(`loom-status.ts` is the canonical read model), and orphan recovery (`recover-orphan`
— a run whose directory is missing is orphaned, never fresh). A fresh start also
plans its succession (ADR-0091): the carry from the Wave's latest retired run is
decided at registration and frozen into it; `start wave-gate --fresh-review`
plans nothing.

A fresh start also narrows what it re-reviews (ADR-0094, #233, loom#213 Cause 5b): a
changed Task is issued only the reviewers its change needs, judged against its **Review
Basis** — the current-protocol accepted review, or the `review_basis` a reopening kept
(`core/review-narrowing.ts` owns the two spellings and the one conversion). The shell reads
the basis run's frozen packet bytes; the core proves them against the accepted head and
classifies the change (`core/review-change.ts`): `unchanged`, `scope-changed`,
`context-changed`, or per-file `comment`/`doc`/`test`/`code` classes — comment-only verdicts
come from a conservative lexer (`core/comment-lexer.ts`, property-tested against the
TypeScript parser; C-family only, so anything unreadable counts as code). The role table
(`core/wave-review-roles.ts`): comment- or doc-only → `comment-analyzer`; test-only →
`code-reviewer` + `pr-test-analyzer`; any code or context change → the full derived roster,
as is a basis not sealed to the current plan, which the start reports as reason `plan`;
`architecture-tech-lead` rides the full roster or owns an issued prior Finding. The selection
is frozen into the registration (`narrowedReviews`, absent when nothing narrowed, so such a
registration is byte-identical to before), enforced by the locked install (a narrowed Task
that lost its basis is refused, never silently widened), held to the files it was decided over
(`judgedHeadSha`, loom#551: a restart drops it and reports why as `narrowing-lapsed`, the first
batch install refuses it, both through `narrowingLapse` in `core/review-narrowing.ts`), recorded on the Review Run and its
acceptance, and reported per Task on stderr (`wave-gate-start-roster`). A narrowing that no
longer fits the derived roster widens to the whole roster — loudly, never silently. A carried
Task (above) is never narrowed.

A first review follows the same file classes (ADR-0114, loom#285): `reviewedFileClass`
(`core/reviewed-file.ts`) is the one classifier the Change Class and the derived roster both
ask — a test file by the frozen Test-File Classification, then a document by suffix, else
source (config included). `reviewedScopeClassOf` and `reviewChangeOf`
(`core/wave-review-authority.ts`) are its only graph-bound callers, so both read the same frozen
suffixes. A Task whose whole review scope is documents derives the base five without
`pr-test-analyzer`; tests-only, source and mixed scopes keep all five. Every roster is the one
ordered role table filtered by the reasons the Task holds. The Subject
Digest, both carries and narrowing read that derived roster, so nothing else changes; a
Review Run installed before the rule keeps its roster and settles as issued.

### 4.10 Acceptance Contracts and Skeletons

A plan's `CT-N` declaration becomes **executable before implementation**:

- a declarations-only types file (or none, with a typed reason) and dedicated
  acceptance test files, written by the contract's Task, **frozen once observed
  failing** (red);
- each testcase named after the Requirement it decides; the only attribution is
  a declared id of its file immediately followed by a colon, anywhere in the name
  (`anchor-rule.ts`, one rule). The contract Task's brief states it with each file's
  anchors, its stop blocks on a testcase that breaks it (affected stop check), and the
  gate's `acceptance-testcase-unanchored` diagnostic names the anchors and the form (loom#320);
- claimant Tasks must turn the frozen tests green; claimants may not write the frozen
  paths (the freeze is checked, with advisories pre-freeze via `freeze-notice.ts`);
- **Skeletons**: engine-written files at not-yet-existing paths a plan binds to a
  contract — every bound export declared with its frozen type, body throwing
  unimplemented. Completion refuses a bound export that is deleted, renamed, retyped,
  or still unimplemented (**conformance judge**, `engine/src/core/skeleton/conformance.ts` — with a
  restricted pure TS lexer and a Java surface);
- the writer is **no-clobber** (`skeleton-writer.ts`); "contract stubs" are the
  skeletons written at the contract Task's stop;
- **Contract Revision** is the one operator path that changes a frozen contract,
  resetting exactly what a reset must reset. It takes the change as a patch limited
  to the contract's frozen paths, checks it before it writes, and puts the files back
  when a step fails (`contract-patch.ts`, `revision-writes.ts`, ADR-0215); no subagent
  may run it. Code that completed Waves settled is judged by the new types before a
  gate freezes them (ADR-0197). When the types changed and the plan declares a
  lifecycle, the revision and status name the contract review that compares the two
  (`owed-contract-review.ts`, ADR-0222); it blocks nothing.

*Why it works:* "the tests were green" stops being a claim — the tests existed, were
observed red, were frozen, and a specific Task was named to make them green, with the
types file enforced by the compiler.

### 4.11 Owner verification

For a plan-declared invariant **owned** by one function with sibling entry points:

- obligations are **stamped at TaskGraph population** (ADR-0032); the gate re-reads
  the plan under the lock and fails closed on drift (`plan-integrity.ts`) — one
  selection owner (`engine/src/core/owner-verification/obligations.ts`) answers "what does this
  Wave/Task owe", with absent-stamp and empty-list never confused;
- **sibling coverage**: the matrix test's import graph (parsed with the TypeScript
  compiler API, closed under re-exports) must reach the owner module and every
  declared sibling entry point;
- **mutation**: a deterministic plan over the owner's changed head lines (vs the Wave
  base) runs each mutant in a **detached worktree** (isolated, ADR-0038), via the
  frozen affected runner with the matrix test as its only file — no command text ever
  comes from the plan;
- **outcome classification reads only the structured report** and never throws:
  unreadable file, missing report, unparseable owner, missing base, changed real
  workspace — each a named infrastructure result, never a kill and never a pass
  (ADR-0037);
- the check is part of the completion-suite digest, and a Task touching an owned
  family earns the `owner-map` packet section + `architecture-tech-lead` + brief duties.

*Why it works:* "the invariant holds" becomes "a generated matrix test imports the
owner through every sibling, and every mutant of the owner's changed lines was
killed" — both engine-observed.

### 4.12 Standalone programs

- **`/review-pr`** — freezes changed files, runs the applicable reviewer roster,
  refutes criticals, publishes `result.json`. Never touches a feature TaskGraph.
  Roster completion proof, aggregation, and result custody live in
  `standalone-review.ts` (the one owner of source, disposition, and successor
  preparation).
- **Advisory disposition** — a standalone-disposition program records accepted/
  deferred/dismissed decisions **without Agents**; corrections name the exact earlier
  publication.
- **`/review-and-fix`** — the remediation machine: scope authority, **excluded
  evidence paths** (state/review evidence can never enter a commit), an **audited
  temporary Git index**, witness recheck, install of exactly the verified changes;
  push optional, **force-push forbidden**.
- **`/security-audit`** (ADR-0067) — the deepest program:
  - a **coverage-ledger state machine** (`security-coverage.ts`): the one place
    coverage is assigned; hunters are issued **per coverage unit** across the vendored
    security lenses; "we looked at everything" is replaced by enumerated cells;
  - **entries name only what exists** (ADR-0203): attack classes and lens blocks are
    parsed against the vendored lenses (`security-lens-index.ts`), every stack signal is
    asked for by name, a submit's fingerprints and units are checked in both directions
    before anything is recorded (`security-submission.ts`), and a `not_applicable` cell
    stays open until the critic confirms it;
  - **complete only on the critic's current answer** (ADR-0218): `critic.json` keeps the
    last answer and the hunts it judged, one function (`security-critic-standing.ts`)
    says what it is worth now, and a run without one publishes only as `incomplete`
    over a recorded waiver. The answer states the id of the brief `critic-brief`
    printed, so a hunt that settles while the critic works is never counted as judged;
  - **one projection of a run's standing** (`security-run-report.ts`): an open run is
    told what blocks it and what to do; a published run is told facts only;
  - hunters run Read/Glob/Grep/Bash only, with **sandboxed** impact proof
    (`scripts/security-sandbox.sh`; the sandbox contract is typed in
    `security-sandbox.ts`): a receipt says the limits held, bound to the artifact by
    nonce — evidence the run happened, not that production is exploitable;
  - **verifier panel** on a different model profile: ballots bound to issued spawns;
    captures attested by the harness into a protected store; a same-profile ballot is
    worthless (INV-S3);
  - **adjudication** (`security-adjudication.ts`): which candidate becomes a
    published finding, on what vote;
  - the report **refuses to publish** over unsettled coverage; publication blockers,
    budget, and calibration are explicit stages; handoff to `/review-and-fix` is a
    typed disposition record.

### 4.13 Persistence

**The State File.** `state-manager.ts` + `state-file-wire.ts` (pure
`(unknown → LineParseResult)` wire parsers — the whole graph is parsed before use,
"parse, do not cast"):

1. mode `0444` at rest;
2. deny-by-default Bash guard (4.4);
3. `StateManager` lock + **stage-temp-then-rename** writes through an anchored parent
   capability (retained parent descriptor on Linux; `O_NOFOLLOW_ANY`-proven real path
   on darwin);
4. narrow hook/helper ownership of mutations (the whitelisted helpers, each vouching
   only for its own segment); the lock re-checks Runtime Revision immediately before
   any chmod/lock/write.

`core/` never imports `config.ts`: guarded locations arrive as `GuardedLocations`
domain values resolved by the shells — env facts stay out of the pure core.

**Run Directories.** `run-directory-handle.ts` anchors every access:
direct-child relation verified, unsafe identity/path shapes rejected, path components
reopened **no-follow**; authority/abandonment/request/context/blob/transcript/event/
receipt slots are immutable and exclusive; duplicate publication or mismatched run
identity fails closed; no arbitrary-path write API exists. Durability is the
**append-only journal of dedup-keyed events** (ADR-0029); checkpoints are projections
re-proved on read; an append is idempotent on its dedup key, so a crash between
publishing an artifact and journalling resumes by republishing the same bytes and
journalling once. Retired runs get `abandoned.json` — written once, deleting nothing,
deliberately not a program event. One engine call works on a run at a time: `call.json` names
it, and a second is refused while its process runs, or a command it left behind
(`orchestration/run-call.ts`, ADR-0201). A signal that ends a call ends its command first, and
nothing of that command is recorded (`orchestration/call-end.ts`). While a command may still run, the record stays, however the call ended. Only `handlers/helpers/one-run-call.ts` makes the `Claimed` run the façade's operations work on.

**Context Packets.** Content-addressed immutable collections: the packet file lists
section identity (label, length, digest); section bytes live once in `blobs/<digest>`;
every read re-hashes through one resolver. A frozen Wave source shared by a Task's
reviewers and their retries is one blob, not a copy per packet (a 34 MB run stores
1.9 MB). *Why:* children read scope and protocol prose from bytes the engine minted,
not from a parent model's reconstruction.

**Effects.** Reducers emit typed effect intents; `effect-runner.ts` executes and
records receipts; on resume an already-receipted effect is **reconciled, not rerun**.
"The domain authorizes this effect" and "the shell performed it" are separate facts.

### 4.14 Model policy and the Pi adapter

- **Model profiles** (`model-profiles.ts`): every agent's model is explicit and
  pinned; Pi renders agent definitions with explicit provider/model/thinking bindings
  (`scripts/sync-pi-agents.sh`) — a byte-copy would preserve Claude aliases and let
  children silently inherit the orchestrator's expensive model, both forbidden.
  `model-routing.json` can authorize binding children to the parent's (e.g. local)
  model; a malformed config degrades to declared bindings.
- **Pi runs local models unless the routing config says otherwise, fails closed on an
  unreachable route, releases emission per route** (ADR-0023, ADR-0180): `route-reachability.ts` gates spawning before a
  parent spawns into a dead route; `served-model-probe.ts` observes what each routing
  target actually serves; `backend-availability.ts` and `backend-observation.ts` decide
  which backend of a `firstAvailable` list a child launches on; `session-backends.ts` reads
  what the operator chose for the session, by kind of work and by Agent (ADR-0191).
- **Emission** (the Pi child-launch system): a model-**initiated** launch request is
  issued a capability; child readiness is a **launcher barrier, not a notification**
  (ADR-0014 — the launcher proves the child's readiness command exists and answers
  before any Task prompt is delivered; the seam was proven by a frozen probe under
  `probes/emission-readiness/`); the batch's capabilities — staged launches, issued
  write grants, rewritten child prompts, bound review runs — live in one **claims
  ledger** (`pi/spawn-claims.ts`) released by two orchestrators; **write grants** are
  one-time, scoped, and enforced per write; a child without a valid grant records no
  evidence and says so on stderr; `reserved-results.ts` treats a short return as
  missing, never as success.
- **Session shutdown** releases every capability a session still holds.
- **Interactive phase agents** run as RPC children, or on a CLI program (ADR-0198), with relayed dialogs; no
  `ctx.ui.custom()` there (documented limit).

### 4.15 The linter

Two tiers, **both fail closed**: the immediate tier (regex + immediate programmatic
rules) runs after every edit (`lint-file.sh`) and returns a **block** carrying the
violations (or the engine error) — the edit has landed, but the model is told at once
and the run cannot treat it as clean; the full tier runs at every Task's stop and
settlement (ADR-0164), in the Change Gate (ADR-0162), at the Wave Gate
(`lint-wave-gate`), and in whole-project scans (`lint-project`). At Task stop, settlement,
and the Wave Gate a refusal carries **lint runtime skew** detection (whether the
branch's rule files differ from those of the runtime that judged it).

Scoping model — "everything is linted; exclusions are explicit and reasoned":

- every lintable extension, tests and declaration files included, plus `docReferences`-
  governed Markdown; exclusions are a parsed, validated list (`exclude-pattern.ts`:
  suffix vs directory entries; an entry that would not mean what its author wrote is
  **refused by name** — empty, bare `/`, `.`/`..` segments, byte-for-byte globs);
- every subtracting list is **decay-checked by `lint-project`**: an exclusion, root,
  shell, boundary, capability grant, external name, or baseline entry that names nothing
  fails the run
  (ADR-0079: a word that lives outside the source is listed as an external name);
- every opt-in rule family (`boundaries`, `pureModules`, `requireGovernance`,
  `docReferences`) is configured or declined-with-reason; neither is a coverage gap
  that fails the full tier (ADR-0075), and each session in an undecided project starts
  with a reminder until decided or silenced per-repository.

Rules: the shipped regex rules (hygiene: `lint-rules/no-any-type.json`, `lint-rules/no-console-log.json`,
`no-star-import`, `no-non-null-assertion`, …), plus programmatic rules including the
engine's own governance: `no-cross-boundary-imports` (every `engine/src` directory must
be named by a boundary — an ungoverned file is a violation), `no-io-in-pure-modules`
(with `machine-purity.test.ts` walking the whole declared core's import closure),
`switch-totality`, `exhaustive-discriminant-branching`, `no-duplicate-block`,
`no-wire-cast`, `no-unread-failure`, `no-dangling-doc-reference` (every reference in a governed doc/code
resolves), `fugue-generated-integrity`, `max-function-lines`, `prefer-array-methods`,
`no-nested-ternary`. Grandfathered violations live in **baselines** that a full-tier
`lint-project` run decay-checks.

**ReDoS safety (ADR-0002)**: static regex analysis plus a runtime timeout wrapper —
a project-supplied regex rule cannot hang the edit loop.

*Honest residual:* the programmatic rules are pattern/AST-hybrid; `no-io-in-pure-modules`
matches known I/O spellings, so exotic indirection can evade the regex list — but the
machine core's import closure is provably walked by a test, which is the stronger
guarantee where it matters most.

### 4.16 Parsers and transcript anti-corruption

`parsers/` + `core/claude-transcript-*.ts`: JSONL transcripts are read only once
settled (`read-settled-jsonl`: the final record is fully written), with retries; the
Claude transcript projection is an explicit anti-corruption boundary; test output is
extracted only from real Bash tool_use/tool_result pairs; phase artifacts are derived
from completed agent output; the decompose payload, plans (`parse-plan-models.ts`:
lifecycles, pipelines, invariants **with ownership**, contracts), and specs
(`parse-spec.ts`, branded `SpecEntryId<"FR">`-style ids) all enter through exact
parsers. `plain-record.ts` is the shared exact-parse kernel for untrusted JSON wire
input. Proven non-empty lists (`nonEmptyOf`) replace every `as NonEmpty` cast.

**Decompose Admission (ADR-0129, ADR-0133, ADR-0134, loom#328, loom#300, loom#346, loom#340).** The decompose payload is admitted
where it is produced: the decompose agent's stop (Claude `advance-phase` → `decompose-capture-stop`;
Pi `applyDecomposePiResult`) runs `admitDecomposition` and records the outcome as the TaskGraph's
`decompose_capture`. Admission parses the reply once, observes in the shell the run's recorded plan and,
once for all its rules, the repository (`observeRepository`: one listing, each file read at most once, loom#349), and
decides in the pure `decompose-admission.ts`. Every field of every
Task is required and no other is admitted (`DECOMPOSE_TASK_FIELDS`); a verification waiver must
agree with each path's class; every plan `AD-N` needs its ADR Task and every pipeline node its Task
(`plan-obligations.ts`); each declared file a test references travels with one of those tests or a
typed waiver (`pinning-tests.ts`). Every Task answers
`deleted_files`, the declared paths it removes from the repository (`declared-deletions.ts`, ADR-0134), and `may_change_files`, the declared paths it may rightly leave unchanged, never all of them (`may-change-files.ts`, ADR-0174). Every
Removal (a symbol or string literal in `removed_symbols`, or a Declared Deletion) holds every file that references
it, in its own `file_list`, a pending dependency's (one that already ran answers nothing, ADR-0145), or declared deleted by a Task of its Wave or an earlier one; a named removal may waive a reference with a reason,
a deleted file may not (`removals.ts`, ADR-0133, ADR-0143). An import that a config Loom cannot read may resolve is
told as a notice, for a pin and for a Declared Deletion (`unreadImportNotices`). Every type or function a Task reshapes (`reshaped_types`: a type's new case, constructor component or required member, or a function whose callers must change) holds
the files that depend on that shape, or spell that function, in the Task's own `file_list`, declared deleted by a Task of its Wave or an earlier one, or in a typed waiver; a dependency answers nothing
(`type-reshapes.ts` over the same files, ADR-0168). Population stores the declaration, and registering the Task's first attempt
judges it again over the files earlier Waves wrote (`reshape-start.ts`); its refusal carries the `rescope-task` command that answers it. `rescope-task` and `withdraw-task`
apply the Removal rule to the graph they would write, refusing only what the edit introduces
(`plan-edit-removals.ts`). A reply admitted so far, and an `add-task` or `rescope-task` edit, is then asked about its test
files: a Task that must show each of them run is refused when the affected runner does not collect one
(`test-collection.ts` over `test-collection-probe`, ADR-0175). A refused reply blocks a
live Claude agent with every defect (dispatch returns the block before cleanup); a settled refusal,
bound to the digest of the plan it judged, must reach the re-spawn verbatim while that plan stands.
`populate-task-graph` installs only a payload whose digest is the admitted capture, re-checks it
under the lock, and refuses `--fix`; `validate-task-graph --decompose-payload` runs the same
admission read-only and prints the capture digest. *Why:* the engine never answers for the agent:
no default, no stripped key, no repair, no stderr-only warning.

### 4.17 Active-run mutation surfaces (the #212–#222 campaign)

A live TaskGraph used to be frozen against repair: a wrong file list, a missing dependency,
a drifting spec or plan could only be suffered until the Wave ended. The campaign gave the
operator **audited mutation operations** instead — each one a pure decision core, an audit
record, and a helper:

- **Audited active-Wave plan edits (ADR-0081, #212).** Same-Wave dependencies are now
  satisfiable: a `dependency` dispatch hold withholds a Task until its same-Wave
  dependencies settle (`core/task-dependency-edit.ts` shares the hold rule with status,
  registration and the brief). `helper orchestration add-dependency --task --on --reason`
  records a `dependency-added` WavePlanEdit; a cycle is refused with the cycle named; the
  State File admits a same-Wave edge only when an audit records it. All plan edits
  accumulate in the graph's `wave_plan_edits` audit (`core/wave-plan-edit.ts`).
- **Coupled file sets (ADR-0082, #212).** A package manifest and the lockfiles beside it
  belong to one Task (`core/coupled-file-sets.ts`); population, rescope-task and add-task
  refuse a split — a Task that edits a manifest without its lockfile can
  never produce coherent evidence. The set owes one change, not one per member
  (ADR-0137): an unchanged member's `declared-artifact-changed` is satisfied
  with `basis: coupled-set-changed` when another declared member changed. A May-Change File
  (`may_change_files`, ADR-0174) owes none: unchanged, it is satisfied with `basis: may-stay-unchanged`.
  `rescope-task --may-change-file` marks one on a pending Task, and `settlement-remedy.ts` prints that
  command when an attempt failed only for files it left as they were.
- **Task addition/withdrawal through plan edits (ADR-0086, #217/#212).** Forward Fix is
  retired: `helper orchestration add-task` appends a Task to the active Wave as a
  `task-added` plan edit (`core/task-addition.ts` — sealed paths named with
  `--sealed-file`, `--depends-on` edges, `--before` makes pending Wave Tasks wait for
  it; `withdraw-task` removes a never-dispatched added Task with every edge). No held
  Task has to fail first, and a Task the plan missed needs no sealed path; a cycle is
  refused at write time. The forward-fix dispatch hold is gone — an older State File's
  forward-fix audit reads as its held Tasks depending on the fix Task, so a paused run
  resumes on this engine without a migration; one mechanism instead of two. An added
  Task follows the red-window rule population applies (`redWindowPolicy`, ADR-0146):
  inside a contract's red window it carries `acceptance-red-window`, and
  `adopt-red-window-waivers` brings one an older engine added under the rule.
- **Spec amendment (ADR-0087, #220).** `helper amend-spec --from <proposed> --reason`
  changes the specification's text while the run is live: it records a spec-amended audit
  (both Spec Index observations, rewritten/added/withdrawn ids, the completed claims owed
  a re-judgement), re-anchors open claims to the new text, retires the Wave's review
  authority and spec-check, then writes the new bytes. Withdrawing an id an open Task
  still claims is refused; a rewritten completed claim is re-judged by the next Wave
  Gate's spec-check (`core/spec-rejudgement.ts`); a crash after the commit is finished by
  re-running the command.
- **Runtime seams (ADR-0088, #221, Cause 5).** A contract may declare **Runtime seams:** —
  the production symbols a request passes through (a host's checkpoint encoder, a response
  serializer). The contract persists them; the Acceptance Freeze, a Contract Revision and
  the re-stamp after it are refused while any acceptance file, read with the support modules
  it imports from its own test directory (ADR-0109), does not reference a declared seam;
  plan alignment reports SEAM-N gaps
  for a route whose contract declares no seams or whose harness bypasses them, and
  spec-check reports a bypassing harness as HIGH. *Why:* an acceptance test that green-lights
  a path the production harness never takes is a tested lie.
- **Retrospectives (ADR-0083, #215, #200).** Every Wave's friction is recorded as facts,
  not narrative: `core/retro-facts.ts` digests attempt receipts, escalations and
  remediations, reopenings, plan edits, Wave Gate runs (abandoned runs as their audits
  name them), Finding counts, and the Tasks with friction and their failure kinds.
  `retro-triggers` names when a digest is worth a retro (terminal escalation, a second
  Wave Gate run, a plan change, repeated reopenings, the engine moved under the run). The
  status document carries a never-blocking `retro` report; `helper record-retro` audits
  that the retrospective happened, and the `retro` skill reads the facts first.

---

## 5. The determinism catalog

Every row is a prompt-only failure mode Loom observed, and the mechanism that replaced
it. Expanded from docs/architecture.md "Guarantees and honest limits" with the
per-mechanism *why it works* and *what remains*.

| # | Prompt-only failure | Mechanism | Why it works | Residual |
|---|---|---|---|---|
| 1 | Agent says "done" | Engine-derived proof obligations (§4.6) | Completion is a pure derivation from evidence the engine minted, not a claim | Semantic correctness of the work is still the model's |
| 2 | Transcript *looks* green | Ledger TestRun facts + structured reports + trust rules (§4.5) | Ground truth (report bytes + call-scoped freshness + exit ownership) outranks prose | Ledger covers logged facts only (§8.2) |
| 3 | `npm test \|\| true` grades itself | Exit-ownership rule at real head position | Runner inside `$(…)`, after `\|\| true`, or backgrounded never owns the exit | Unclassified spellings (e.g. `npm --prefix <dir> run verify`) fall to untrusted, the safe side — §8.1 |
| 4 | Test-first skipped | I6 red-then-green over the attempt epoch, held in flight by `guard-red-then-green` (ADR-0124) | The red run must precede the first implementation write (a ledger write, or a run whose Run Scope shows an implementation file at new bytes); a ledger write that would break the order is refused before it lands | A write made and undone between runs, or any unlogged write without engine-run scopes, is invisible (§8.2) |
| 5 | Agent authors its own test report | Self-author veto + artifact freshness window | A report the agent wrote this epoch cannot vouch for itself | Same-call forgery residuals documented; sandbox receipts bind artifact, don't authenticate author (§8.6) |
| 6 | Review rerun omits the old blocker | Review Generation + packet + mandatory prior-id assessments | Omission is structurally impossible: every reviewer must assess every prior id | — |
| 7 | Caller swaps/skips panel verdicts | Exact slots + complete-roster parser | A partial or foreign roster has no representation | — |
| 8 | Parent improvises retries | Typed attempt-1/attempt-2 lifecycle, terminal escalation; typed Attempt Faults and the Environment Block Cap (ADR-0130) | The reducer owns transitions; no attempt 3 exists; an agent's own fault consumes its attempt, and the third consecutive environment block escalates with a named remedy | A Pi child process that fails counts as an environment block, not a semantic failure (the cap bounds it) |
| 9 | Markdown "sequence" drifts | Reducer state/event algebras (LC-1, LC-2, remediation, disposition) | Illegal transitions unrepresentable; terminal states explicit | — |
| 10 | Parent copies output into "transcripts" | Harness captures exact bytes into fixed slots | Capture is the harness's, request-bound, attested | Parent session is trusted (§8.5) |
| 11 | Agent edits the state JSON | 0444 + Bash guard + StateManager lock/rename + narrow writer ownership | Four independent layers; guard fails closed on unparseable input | Text-level judgment (§8.3); coordinated machine+pin rewrite (§8.4) |
| 12 | Prompt chooses output paths | Anchored fixed-layout RunDirHandle, no-follow | No arbitrary-path write API exists to misuse | — |
| 13 | Broad `git add` | Audited temporary index + witness recheck, force-push forbidden | What enters the commit is exactly what was verified | — |
| 14 | "We looked at everything" | Security coverage ledger, enumerated cells, publication refusal | Publishing with unsettled coverage is not a representable state | Coverage only as good as seeded cells (§8.7) |
| 15 | Reviewer "remembers" the invariant | Owner verification: matrix test + mutation kill (§4.11) | Engine-observed import closure + mutant kills | Report-artifact residuals (§8.6) |
| 16 | Invariant enforced "in prose" | Executable-models policy: lint rule or honest advisory | A model in a plan either executes or does not exist | — |
| 17 | Generated pipeline drifts | Fugue stamp + `fugue-generated-integrity` lint | Regeneration without the stamp fails the full tier | — |
| 18 | Gated agent rewrites its own gate | Machine digest pins (ADR-0076) | Loader admits only exact bytes; tampering only tightens | OS-level rewrite of engine source (§8.4) |
| 19 | Unsubstituted template ships | Substitution gate over the Loom template vocabulary; engine-rendered briefs exempt by provenance | Prompt cannot reach a child half-specified | Vocabulary is a constant pinned to `commands/templates/` by a test, so it cannot drift silently (§8.9) |
| 20 | Stale CLI writes state a live extension can't parse | Runtime Revision hash + pre-write re-check | Skew refuses at the write boundary | — |
| 21 | Crash fails a gate open | FAIL_CLOSED_ROUTES exit-2 polarity from argv | Polarity decided before anything can throw | — |
| 22 | Harness adapters drift apart | One minting rule + dual-harness matrix tests; one rules-gate core; one lint-coverage shell | Shared core, thin adapters | — |
| 23 | "Roster complete" asserted | `parseCompleteRoster` et al: complete rosters are parser-produced | Aggregation cannot accept a partial roster | — |
| 24 | Duplicate/late evidence mutates state | Settlement: exactly one outcome, one atomic transition; dedup-keyed journal | Late evidence settles nothing; replays dedup | — |
| 25 | Checkpoint lies about history | Append-only journal is the record; checkpoint re-proved on read | Projection cannot outrun its event prefix | — |
| 26 | Agent runs its own tests, names its own runner | Engine-run test evidence: `helper run-tests` receipt (engine picks runner/report/timeout from the frozen manifest; receipt is the last stdout line, root+manifest-digest bound) (§4.6) | The agent names files; the engine owns execution and the receipt's slot | Legacy `agent-command` graphs keep the §8.6 residuals; engine-run graphs close them |
| 27 | Roster unprovable at birth surfaces at settlement | Population refuses unprovable rosters (#202) | no-test-files, no-runner and ownerless-requirement graphs are rejected when authored | — |
| 28 | Guard trusts a rebound head (`cat(){ rm; }; cat <state>`) | Write-based guard; `commandNamesRebound` one rule both Bash guards apply (#219) | Each segment judged by the command the head analyzer resolves; literal eval text followed | — |
| 29 | "Don't edit while attesting" as brief prose | Attestation enforced by the edit guard (#218, ADR-0085) and by the attested-scope Bash pass (loom#323, ADR-0127) | Armed Task's writes refused up front, by file tool or shell; unobservable mode fails closed | Interpreter and script writes pass the guard; the Run Scope (row 44) refuses their runs |
| 30 | Sibling's in-flight test file fails my Task | Regression attribution (ADR-0080, #210) | Per-file results + in-flight owner check; the label names each excusal | Pi verdicts stay untrusted by design |
| 31 | Reviewer payload asserts its own packet identity | Protocol v4: engine binds packet id + generation (#214, ADR-0084) | A mistyped hash can no longer exhaust a final attempt | — |
| 32 | Restart re-runs reviewers who already passed | Carry plan decided once under the restart lock (ADR-0089, #222) | Accepted slots carry by reference; admissibility pre-checked | — |
| 33 | Dead roster entry blocks operators forever | Roster liveness judged from each harness's own evidence (#211, #207, #227, ADR-0123) | Transcript endings and Pi host processes are typed observations, not guesses; an unrecognised entry is released after an hour of session silence; refusals name the roster | Pi entries written before the host column wait out the silence horizon |
| 34 | Two observers keep two engine-path lists (#192/#196) | `engine-owned-paths.ts` is the one owner (#204) | Every consumer reads one classifier; a second site is the bug | — |
| 35 | Engine switches under a live run | TaskGraph engine-revision pin + audited adoption (#205) | Write boundary refuses a foreign pin; adoption chain is append-only and parser-checked | Self-hosted graphs exempt by design |
| 36 | A live TaskGraph cannot be repaired, only suffered | Audited mutation operations: add-dependency, rescope-task, add-task/withdraw-task, amend-spec, amend-export-binding, relocate-phase-artifacts (#212/#203/#217/#220, ADR-0105, ADR-0107) | Each is a pure decision core + an audit record; cycles and illegal edits refused at write time | — |
| 37 | Acceptance green on a path production never takes | Runtime seams declared, enforced at the freeze and at every Contract Revision (ADR-0088, ADR-0109, #221) | Freeze and revision refuse acceptance files that, with their support modules, reference no declared seam | — |
| 38 | Retro = vibes | Friction facts + triggers + audited record (ADR-0083, #215) | Facts digested from protected state; the retro report never blocks | — |
| 39 | Advisory decisions die with the gate run | Advisory dispositions recorded on the TaskGraph, anchored to reviewed bytes (ADR-0090, #224) | Abandon loses nothing; a decided advisory is reissued only when its bytes change | — |
| 40 | A fresh start re-reviews every accepted Task | Succession carry by a Subject Digest sealed into the acceptance (ADR-0091, #225) | Carries only when the whole review subject is unchanged; `--fresh-review` opts out | Pre-digest acceptances reviewed in full once |
| 41 | A test-row fix pays for a full re-implementation | Reopen scope: `reopen-task --needs tests` derives a tests-only Proof (ADR-0093, #234) | Implementation files unchanged is proven, not instructed; no cosmetic write can satisfy it | A graph that never names `--needs` is byte-identical |
| 42 | A one-line comment fix re-issues five reviewers | Roster narrowing against the Review Basis (ADR-0094, #233) | Comment/doc/test classes issued only the roles they need; selection frozen into the registration | Unreadable or missing basis ⇒ full roster; JSX/TSX and comments outside the C family and Lua count as code |
| 43 | A document-only Task is issued `pr-test-analyzer` on its first review | The derived roster follows the review scope's file classes (ADR-0114, #285) | One classifier shared with the Change Class; only `pr-test-analyzer` drops, and only for an all-document scope | Config and unrecognised files count as source; pre-rule acceptances of documents Tasks are re-reviewed once (Subject Digest drift) |
| 44 | Agent stages a red or green over bytes it puts back (loom#323) | Run Scope on every engine run: live attempts' scope bytes snapshotted before and after the runner (ADR-0127) | An attesting attempt counts only runs over its attempt baseline; an I6 red counts only over pre-implementation bytes | A change made and undone while the runner runs; agent-command graphs record no Run Scope |
| 45 | A comment fix cannot satisfy I6, and a tests-only reopening forbids it | Reopen scope `comments`, measured from the Review Basis; `rescope-reopening` recovers a stuck full reopening (ADR-0149) | Comment-only change proven per file by the ADR-0094 classifier; a code change fails by name; attempt history kept | No Review Basis or unreadable basis run ⇒ refused; files no lexer reads must stay byte-identical |
| 46 | A behaviour-preserving fix cannot show I6's red, so it fakes one or is attested (loom#380) | Reopen scope `refactor`: a green baseline before the first implementation write, held in flight; `rescope-reopening --needs refactor` recovers a stuck full reopening (ADR-0151) | I6's own epoch reading, green rule and byte binding, inverted; a red suite turned green fails as no baseline | A Task with no test file of its own cannot be scoped; a retry's green runs over the previous attempt's bytes |
| 47 | A bug or a scope need is reported only in a final message, and lost (loom#331) | Problem Reports: a typed receipt, a ledger fact, a protected record, one operator answer (ADR-0178) | The Wave Gate cannot start while an open report holds its Wave, and status names each with its command | An agent that says it only in prose is not heard |
| 48 | A reviewer's cited place does not exist, or its dissent is dropped unread (loom#331) | Reviewer Protocol v6: typed citations checked at admission (ADR-0182) | A citation the frozen bytes refute refuses the payload and reaches the retry; retirement reads the type, not the prose | A place outside the scope, an `unanchored` source and a requirement ID without an issued list are checked by form only; successor reviews (v3) keep free text |
| 49 | An implementer commits, stages or stashes in the tree its siblings share (loom#590) | The shared-tree Git pass on every Bash call of an attempt, implementing or attesting (ADR-0221) | A Git write in the project's repository, or one the guard cannot tell from it, is refused, in a script file only a certain write; a restore call of the brief's shape passes | Git started by a program is not seen; the wall is a worktree per attempt (ADR-0167), which is not the default |

---

## 6. Guardrail inventory (every guard, one line)

| Guard | Layer | Fail-closed? | Protects |
|---|---|---|---|
| `validate-phase-order` | spawn | crash ⇒ block (exit 2) | phase sequence; decompose vs plan-design gate |
| `validate-task-execution` | spawn | crash ⇒ block | wave/dependency order, path ownership, reservations, attempt authority |
| `validate-template-substitution` | spawn | crash ⇒ block | prompt completeness |
| `validate-agent-model` | spawn | crash ⇒ block | model policy |
| `validate-agent-skill` | spawn | crash ⇒ block | skill preload contract |
| `block-direct-edits` | edit | crash ⇒ block | orchestrator/agent write scope, attempt binding |
| `enforce-phase-tools` | edit | crash ⇒ block | machine tool availability per phase |
| `rules-gate` | edit+bash | crash ⇒ block | rules/skills in context before code |
| `guard-red-then-green` | edit+bash | fails open (stop judges I6) | red-then-green order: the first implementation write waits for a red (ADR-0124) |
| `ready-attempt-worktree` | read (isolated agents) | crash ⇒ block | an attempt reads its own worktree only once it holds the main tree's uncommitted work (ADR-0167) |
| `guard-state-file` | bash | crash ⇒ block | State File, evidence/bindings, machine defs |
| `guard-subagent-authority` | bash (subagents) | crash ⇒ block | audit/orchestration authority; an attesting attempt's scope; an implementation attempt's Git writes in the project |
| `record-evidence` | post | never blocks | ledger facts; the in-flight I6 notice (ADR-0124) |
| `lint-file` | post | blocks on a violation, an engine error or a dead engine (immediate tier) | edit-time rule enforcement; the full tier runs at Task stop/settlement (ADR-0164), in the Change Gate (ADR-0162), and at the Wave Gate |
| `type-diagnostics` | post | advisory | type-check feedback in-loop |
| `mark-subagent-active` | start | records | machine binding, attempt binding |
| `record-orchestration-spawn` | post | records | correlator ↔ request authority |
| `surface-stop-check-notes` | post | records | agent notes reach the orchestrator |
| `dispatch` (stop) | stop | routes | settlement of every agent kind |
| `cleanup-*` / sweep | lifecycle | best-effort | stale binding/TTL hygiene |
| `resume-after-clear` | session | injective | context restoration after `/clear` |
| `lint-coverage` | session | never blocks | family on-or-declined reminder (ADR-0075) |

Plus the **non-hook guards**: StateManager (mode/lock/rename/no-follow/Runtime
Revision), RunDirHandle (anchoring/exclusivity), effect receipts, capture
attestations, sandbox contract, coverage-ledger publication refusal, remediation
exclusions, digest pins, route-reachability gate, emission readiness barrier, write
grants, claims ledger, reserved-slot authority, stdin caps, ReDoS wrapper, decay
checks — plus, since the #201–#223 wave: the TaskGraph engine-revision pin, the
per-tree runner lock, the restart carry plan, and the population-time
roster-provability checks.

---

## 7. How Loom tests its own determinism

- **Executed test files** — most under `engine/tests/`, in directories that follow the
  source they test (core, by far the largest, then handlers, pi, orchestration, linter,
  utils, machine) or name a concern (acceptance, security, docs, …). The Vitest include
  set adds those under `calibration/` and `probes/` (`*.test.ts` plus the probes'
  `*.test.mjs`). A run prints how many there are.
- **Matrix tests** lock "every caller is a row": owner-obligations callers, walker
  contracts, dual-harness evidence fixtures.
- **Property tests** (fast-check) over the shell grammar and parsers — the class of
  bug that killed rounds 15–24 is now mechanically explored, not just exemplified.
- **Byte-compare pins**: machine pins, generated modules, wire-contract stamps.
- **Doc tests**: the ADR index has one row per ADR file, each with the status that file
  states (`adr-index.test.ts`); every module Appendices A to C list by a file name or a hyphenated
  name has a file (`guard-map-modules.test.ts`); wire examples in docs are validated against the real schemas (`doc-wire-examples.test.ts`).
- **Smoke suites**: panel mode, orchestration facades, Pi resources, task-graph
  validation — real CLI processes, not mocks.
- **Probes** are frozen evidence: the emission-readiness barrier's feasibility proof
  (counting provider substitute, negative controls) is retained and re-runnable.
- **Calibration**: a corpus + preregistration/window/blinded-assessment discipline for
  measuring model-route behavior; release decisions are recorded per route with
  guardrails, and **a window is never re-run to obtain a more favourable result**.
- **The verify chain**: `npm run verify` runs the Verify Slice (`LOOM_VERIFY_SLICE`)
  through `scripts/verify.ts` — pure step plan, spawning shell; tests run with
  `env -u PI_CODING_AGENT` so an ambient Pi session's environment can't skew results.
- **Engine-run evidence test**: `helper run-tests` (`#201`) — the engine executes the
  frozen manifest's runner over agent-named files and prints a root-and-digest-bound
  receipt the ledger mints into an engine-run TestRun; in engine-run graphs it is the
  only run settlement counts (§4.6).

---

## 8. What doesn't work — verified residuals and weak spots

Everything in this section was checked against the code at a28b6d6a and, for the wave
that followed it, at deb8c369. The engine's own "Honest limits" documentation is
unusually candid; this section adds what the scans found beyond it.

### 8.1 Test-command classification gap (still open, narrower)

`PACKAGE_RUN_HEADS` matches **bare heads** (`npm run <script>`, `yarn run`, `pnpm run`,
`bun run`; plus `npm test` / `npm run test` / `npm run verify` in
`TEST_COMMAND_PATTERNS`). The `npx --prefix <dir> vitest` form **is** classified now
(`NPX_PREFIX_OPTION` in `machine/extract-evidence.ts` strips the option so the runner
after it classifies; a quoted or substituted directory never matches). But
`npm --prefix <dir> run verify` — the exact invocation loom's own root `package.json`
prints — is **still not classified**: the head starts with `npm --prefix`, which
matches neither a bare `npm run` head nor a test pattern. Under Claude Code its pass is
therefore untrusted (`untrusted-regression-pass`); under Pi it proves no test result at
all (`test-result-missing` — the Pi path has no regex fallback). Safe-side by design
(unclassified ⇒ untrusted or absent), and engine-run graphs sidestep it entirely
on both harnesses: their settlement reads only the ledger's engine-run facts (§4.6); the agent-command path
still cannot mint trusted evidence from that spelling.

### 8.2 The evidence ledger sees only what command text names

A file written through `dd of=`, a `$VAR` destination, an interpreter
(`python -c 'open(…).write(…)'`), a generator, or a build step leaves **no** FileWrite.
Every judgment over the ledger inherits this: the self-author veto, pass demotion,
changed-files derivations and, without an engine-run test run, I6. Under an
`engine-run` graph (ADR-0127) a TestRun's Run Scope captures each implementation
file's bytes before and after the runner, recording the bytes it ran over or that
the file moved, and an admitted run whose scope observed an implementation file
that every pre-implementation baseline records, at bytes none holds, witnesses the
write as well (ADR-0154). What remains
invisible is what neither fact holds: a write made and
undone between runs, and any unlogged write in a graph without engine-run scopes. Deliberate
trade-off (text-level observability, no FS watcher), honestly documented; the effect
is that the honest path is the cheap one, and cheating is a *deliberate unlogged
write* — visible in shell-write ledger records but not prevented.

### 8.3 The shell guard judges text, not an execution graph

Guards are reveal-monotonic and fail closed on the unparseable, but "parseable yet
wrong" remained the bug class of rounds 13–24 (indirection via `VAR=`; twin-scanner
divergence; double-quoted apostrophe; heredoc inline programs; alternate-form
parameter expansion). #219 extended the class with **command rebinding** —
`cat(){ rm "$1"; }; cat <state>`, `alias cat=rm`, `PATH=…`, `LD_PRELOAD=…` all rewrote
the State File through a guard that trusted the head's *name* — and its own review
round then found rebinders hidden in literal eval strings, behind backslashes, quotes,
assignment prefixes and case arms. The fix pattern held both times: the judgment moved
into the one module that already resolves what a command IS (`commandNamesRebound`
judging each segment as `analyzeCommandHead` does), the semantics moved from
"what the line mentions" to "what the line writes", and the old contract's tests were
restated for the new one. The epistemic status is unchanged and honest: the guard is as
good as its grammar, bash's grammar is bottomless, and new spellings will occasionally
require new rules — but the walker tests and the shared resolution are what keep the
fix count converging.

Two residuals added by #219 this section must carry verbatim, both
added by #219: the guard **cannot see a symlink** (a read redirected to an unguarded
name is allowed even if an earlier command made that name a link into guarded state —
making the link needs a command that names the state path, which the guard blocks, or
one no text guard can see), and a **working-directory walk** (`cd .claude; cd state; rm
*.json`) never names a guarded path, though the single-hop form is blocked and a read's
relative redirect target on a `cd` line is never trusted. Since ADR-0113 the single-hop
form is blocked at its writer, not at the `cd`: a move toward guarded state (into it, to
an ancestor such as `.claude`, to an unknown target, or with a `..` anywhere on the line)
puts every chain of the line in scope.

### 8.4 The pin boundary is the user account

Machine digest pins, Runtime Revision hashes, and Fugue integrity stamps are engine
**source files**. Code an agent gets executed indirectly (a Git hook, a package
script) could rewrite a machine and its pin **together**. Pinning converts silent
drift into a coordinated, auditable change of shipped code — a real improvement — but
only OS isolation (a read-only install root) closes it. Documented in
docs/architecture.md; no mechanism beyond documentation exists.

### 8.5 The parent session is trusted (security audit)

Every write and capture hook runs in the parent session, so an operator (or a fully
compromised parent) is outside the threat model. Against **subagents**, the authority
guard is a fence with known bypass classes: a subagent that evades the shell-string
guards can still write *files* (a transcript into a verification run, a ballot into
`verdicts.json`) — but it cannot produce an **attested capture**, so neither is ever
counted. The residual is exactly: "a subagent that evades every Bash guard and writes
a canonical attestation into the protected store by hand would be believed." The
guards are what stand between a subagent and that write; their strength is the
strength of §8.3's text-level grammar.

### 8.6 Report artifacts live in an agent-writable environment

Report files (JUnit/JSON) are written by the runner into the shared filesystem, with
documented same-call forgery residuals (a "test" script that prints runner-shaped
JSON, or one that stages a report during the judged call, can still vouch for itself).
The freshness window (call-start − 2s), the self-author veto, and exit-ownership narrow
the surface, and the sandbox receipt's nonce binds it to its artifact path but does not
authenticate the artifact against a hunter that writes the artifact itself. A security
ballot is bound to its issued verifier spawn, but the capture file of a run whose
subagent evades the shell-string guard stays writable (no attestation backs it, so
neither harness counts such a slot).

**Qualification (§4.6):** in a graph that froze engine-run test evidence, the engine
writes the report at the manifest's path and mints the TestRun from its own receipt, so
the agent-writable-report residual is closed at the root there; `agent-command` graphs
(and the pre-#201 history they represent) keep it.

### 8.7 Coverage is only as good as the seeded cells

The security audit's publication refusal guarantees *no unaccounted* coverage — not
*good* coverage. An attack class nobody seeded is unaudited and the report says so
only by omission from the table. Structural honesty, not a strength guarantee.

### 8.8 Attribution gaps in contended sessions

A tool call with no `agent_id` in a session with multiple active subagents is neither
recorded nor gated (sole-active stands down). Pi children run **without the live
phase gate** — Pi cannot name a tool call's caller — so their gating is via write
grants and evidence grants only. An implementation result without engine-minted
attempt authority settles nothing: every executing Task carries an attempt
(ADR-0098), so no Task is ever guessed from the executing set.

Narrowed since the first scan: a trusted failing run whose every failing file belongs
to another in-flight Task of the same Wave is now attributed to that owner instead of
failing the settling Task (ADR-0080, #210 — with per-file results and one passing test
outside them required); and dead roster entries (never-started, aborted on an API
error, or stopped with the line left behind) no longer stand attribution and quiescence checks forever (#211/#207). The
no-`agent_id`-under-contention stand-down itself is unchanged.

### 8.9 Small drift-prone surfaces

- **The repo's own vocabulary drifted from the code it describes**: `CONTEXT.md`'s
  Judged Path entry still ends "the fallback is a Forward Fix", while #217 (ADR-0086)
  deleted forward-fix.ts and made the fallback an added Task through a plan edit.
  The mechanism is retired; the ubiquitous-language file was not updated in the wave.
  (Found by this re-audit; closed since: CONTEXT.md's Judged Path entry now names the
  audited plan-edit fallback and lists Forward Fix as retired.)
- The template gate's FALSE_POSITIVES set was hand-maintained and drifted between
  checkouts once (the `{system}` incident), and every new domain placeholder in a plan
  (`{builtAt}`, `{hot}`, then Redis key patterns such as `ab:outcome:{incidentId}`) meant
  another entry or an undispatchable Task. (Closed since: the set is gone. The gate flags
  only names Loom's templates declare, a vocabulary a test pins to
  `commands/templates/`, and never re-judges an engine-rendered brief.)
- `parseLoomPackageRoot` admits `..`/`//` segments despite the normalized-path brand —
  harmless for its callers (package self-naming), but the brand overstates what the
  parse proves.
- Interactive RPC children support standard relayed dialogs but not `ctx.ui.custom()`.
- GitHub Actions reusable workflows need explicit `secrets: inherit` — operational
  gotcha, not a code defect.

### 8.10 Fixed-and-instructive history (rounds 13–24)

Worth keeping visible because the *fix pattern* is the lesson: every incident was
closed by giving one module sole ownership of a judgment and pinning it with tests —
not by patching the incident's spelling. Round-24 (`${x:+w}` fail-open) is now
encoded as the `alternate` form in `shell-normalize.ts` with the mirror semantics
documented and tested; round-20/21 (double-quoted apostrophe) died with the single
`scanSubstitutions` walker.

### 8.11 Resolved since earlier scans (for the record)

- `installedLoomPackageRoot`'s fail-at-import refusals (relative path, trailing
  separator, control character) **are now tested**
  (`engine/tests/utils/loom-package-root.test.ts`).
- The exclude-pattern list-parsing triplication **is consolidated**:
  `parseExcludePatternListOrThrow` serves both the regex-rule loader and the
  programmatic config.
- The state-file guard's **rebinding hole** is closed: one rule (`commandNamesRebound`)
  both guards apply, judged from the command each segment runs (#219).
- **Owner verification could never verify a JavaScript sibling** in an allowJs project
  (extension ladder tried only TypeScript) — fixed (#208).
- The phase gate's **prompt-regex fallback** (a general-purpose agent refused for what
  its brief happened to say) is replaced by identity-based placement (#223).
- The CLI **exiting before pipe output drained** (128 KiB of 1 MiB lost under a paused
  reader) — `exit-after-flush.ts` (#207).
- Read-only `git`/`gh` invocations mentioning state (e.g. `git log -- <state>`) are
  admitted instead of refused (#206).

---

## 9. Verification record of this scan

- Full unit suite executed at scan time via `npm run test:unit` (Vitest; result
  recorded in §10). Re-run at deb8c369 after the #201–#223 wave; verdict in §10.
- Delta pass (#201–#223): every PR's diff read — new module headers, commit
  messages, and the guard/wave/spec changes verified against
  `guard-state-file.ts`, `shell-command-head.ts`, `attestation-writes.ts`,
  `engine-revision-pin.ts` + `docs/reference/recovery.md`, `task-addition.ts`,
  `coupled-file-sets.ts`, `regression-attribution.ts`, `roster-liveness.ts`,
  `wave-review-carry.ts`, `spec-amendment.ts`, `engine-test-run.ts`,
  `test-evidence-policy.ts`, and ADR-0079–ADR-0089 titles.
- Delta pass (#224/#225): both PR diffs read — the new modules
  `advisory-disposition.ts` / `advisory-disposition-record.ts` /
  `advisory-disposition-shape.ts`, `review-subject.ts`,
  `retired-wave-review-runs.ts` and `wave-review-carry-audit.ts`, plus the changes
  to `wave-review-carry.ts` / `wave-review-carry-plan.ts`,
  `wave-review-issuance.ts`, `wave-review-authority.ts`,
  `wave-gate-registration.ts`, `wave-gate-program.ts`, `wave-gate-start.ts` and
  `state-file-wire.ts`, verified against ADR-0089 (as amended), ADR-0090 and
  ADR-0091; the `--fresh-review` flag checked in `commands/wave-gate.md`; the
  §4.7/§4.9/§5/Appendix A additions and the README's Wave Gate claims written
  from those sources. No new full-suite verdict was taken for 98a9852c; §10's
  standing verdict remains the deb8c369 run.
- Delta pass (#233/#234): both PR diffs read — the new modules `comment-lexer.ts`,
  `reopen-scope.ts`, `review-change.ts`, `review-narrowing.ts` and
  `wave-review-roles.ts`, the changes to `proof-obligations.ts`,
  `implementation-application.ts` / `implementation-brief.ts` /
  `implementation-completion.ts`, `findings.ts` / `findings-shape.ts`,
  `wave-review-authority.ts` / `wave-review-issuance.ts`, the wave-review-carry
  trio, `wave-gate-registration.ts` / `wave-gate-program.ts` /
  `wave-gate-membership.ts`, `wave-gate-start.ts`, `state-file-wire.ts` and
  `contract-revision.ts`, verified against ADR-0093 and ADR-0094 and their spec
  fragments (`.claude/plans/2026-11-18-213-cause3-test-only-reopen.md`,
  `.claude/plans/2026-11-18-213-cause5-rereview-scaling.md`); the §4.6/§4.9 additions, catalog
  rows 41–42 and Appendix A rows written from those sources. A fresh full-suite
  verdict was taken at a585eb27 for this update (§10).
- Code-verified claims: routing table + fail-closed polarity (cli.ts,
  handler-routes.ts); guard policy + helper list + walker map (guard-state-file.ts);
  walker one-owner structure (shell-*.ts headers); machine pins (machines/README +
  machine-pins.ts); ledger fact kinds + trust rules + attribution (machines/README,
  machine/*, evidence.ts); proof obligations, manifest freeze, mutation check,
  distill task (core modules); review identity/packet/generation/run machinery
  (findings.ts, review-packet.ts, wave-review-authority.ts, standalone-review.ts);
  panel kernel; LC-1 proofs; acceptance contracts + skeletons; owner verification;
  remediation; security-audit program + honest limits; StateManager + wire;
  RunDirHandle; journals/effects; context packets; model policy + Pi adapter; linter
  scoping + programmatic rules + ReDoS safety; test inventory and scripts.
- Claims marked *(docs)* rest on documentation current at a28b6d6a and, where the wave
  changed them, at deb8c369; the #224/#225 additions were checked at 98a9852c.

---

## 10. Standing suite verdict

**Latest — full unit suite executed 2026-11-18 at revision a585eb27 (main at the time of
this update, #233/#234 included; run from the docs worktree with both locks installed via
`bun install --frozen-lockfile`): 21,360 tests passed, 2 skipped, 0 failed, across 821
test files (8.6 min), smoke 23/23.** Run with the
`LOOM_PI_*`/`PI_*` ambient markers explicitly unset (see the gotcha below); exit code 0.

**Prior — deb8c369, 2026-11-18: 21,061 tests passed, 2 skipped, 0 failed, across 811 test
files (7.8 min).**

**Earlier — a28b6d6a, 2026-11-17: 20,132 tests across 775 files — 20,125 passed, 5 failed,
2 skipped.**

The 5 failures were proven environmental, not a code defect. They fall in exactly the
Pi-marker-sensitive paths (`tests/pi-extension-review-events.test.ts` ×2,
`tests/pi/rules-gate-registration.test.ts` ×2, `tests/pi/subagent-authority-gate.test.ts` ×1),
which assert that an unmarked headless process behaves as a *parent*. The scan session
itself ran inside a live Pi session whose ambient environment (`LOOM_PI_PARENT_PID`,
`LOOM_PI_PARENT_SESSION`, `LOOM_PI_EXTENSION_RUNTIME_REVISION`, `PI_SESSION_*`, …)
leaked into the spawned vitest process — npm's `env -u PI_CODING_AGENT` strips only the
one variable. Re-running the same 3 files with the `LOOM_PI_*`/`PI_*` ambient stripped:
**232/232 passed**.

Operational gotcha for this map's next re-scan: run loom's suite outside a live Pi
session, or with the `LOOM_PI_*` marker set explicitly unset.

Scope note: the a28b6d6a verdict's provenance is the scan session; the deb8c369 verdict is
that re-audit's; the a585eb27 verdict is this update's. The first two ran from the main
checkout; the a585eb27 run came from the docs worktree.

---

## Appendix A — `engine/src/core/` file-by-file (one-liners from source headers)

advisory-anchor.ts — the reviewed region an advisory Finding is decided over, and whether it still holds; the only mint of AnchorDigest (ADR-0131) ·
advisory-fix-round.ts — the review round a Wave is in, when its advisories default to deferred, and the Task each default deferral goes to (ADR-0190) ·
advisory-disposition.ts / advisory-disposition-record.ts / advisory-disposition-shape.ts / advisory-disposition-wire.ts — advisory dispositions on the TaskGraph: what they mean, the append, the shape, and the one constructor and parser (ADR-0090, ADR-0131) ·
affected-stop-check.ts — Affected-test stop check's pure core (I7, AD-10) ·
affected-stop-check-types.ts — CT-2 types file: the surface of I7 ·
agent-catalog-projections.ts — every agent set, phase map, classification ·
agy-quota.ts — whether a failed agy run was the account's quota, from `agy usage --json` ·
agy-child-tools.ts — the tool calls, results and stream of a writing `agy` in the words of Pi's events (ADR-0186) ·
agy-worker-receipt.ts — fail-closed agy worker hook receipt verifier (lifecycle, tool policy, token and conversation binding) ·
agent-skills.ts — parse block- or flow-style skills from already-read agent markdown ·
agent-tools.ts — Agent tool declarations written once, in Claude Code's vocabulary ·
answer-formats.ts — where each catalog role is told the format of the answer the engine parses, and that format (ADR-0214) ·
answer-shape.ts — an answer's shape as text, walked from the zod schema its parser runs (ADR-0214) ·
artifact-baseline.ts — persisted shape shared by file and directory artifacts ·
accepted-source.ts — where a captured answer came from, a tool call or the final message, and its record (ADR-0212) ·
artifact-write-scope.ts — write policy for non-implementation loom-owned agents, one policy/two harnesses ·
audit-run-authority.ts — security-audit run directory entry names + who may write them ·
bash-code-mutation.ts — pure recognizer: Bash commands that mutate implementation-code files ·
comment-lexer.ts — the conservative C-family comment lexer behind a comment-only Change Class (ADR-0094) ·
block-direct-edits.ts — block Edit/Write/MultiEdit from the main agent during orchestration ·
capture-attestation.ts — persisted proof that a harness wrote a capture (ADR-0067) ·
changed-files.ts — the one derivation of a Task's changed files at stop (INV-7) ·
claude-record-kind.ts — the one classification of a Claude transcript record ·
claude-transcript-integrity.ts — anti-corruption boundary for Claude JSONL transcripts ·
claude-transcript-projection.ts — everything the engine reads out of one transcript ·
claude-child-tools.ts — the tool calls, results and stream of a writing `claude` in the words of Pi's events (ADR-0184) ·
claude-worker-stream.ts — what a headless `claude` run prints, and when it says the backend is out (ADR-0183) ·
cli-child-dialect.ts — what a CLI program that writes has to say and hear, in Pi's words; one translation per program (ADR-0184, ADR-0186) ·
cli-child-record.ts — whether the hooks and the stream of such a program agree on what it did, and that as Pi messages (ADR-0184) ·
cli-child-report.ts — what passes between Pi and the process that judges such a program (ADR-0184) ·
cli-backend.ts — the two CLI backends, the issued roles they can settle, their efforts and outages (ADR-0183) ·
cli-machine.ts — what a run on a CLI backend needs of this machine, and why one cannot run there (ADR-0183) ·
cited-source.ts — the files a request's findings are about, and whether a worker is shown them (ADR-0183) ·
cli-worker-request.ts — whether a CLI backend can do a task, and the schema its answer must fit (ADR-0183) ·
cli-flag-token.ts — the value-is-a-flag rule every engine CLI grammar shares ·
code-pattern-expanders.ts — the patterns a program's own calls expand (`glob.glob`, `globSync`, `Dir[…]`), which the subagent guard judges as globbed words (loom#418, ADR-0147) ·
compiler-diagnostic-policy.ts — what compiler diagnostics mean to the gate ·
completion-check-passes.ts — which completion checks a suite may answer from an earlier run's pass (ADR-0194) ·
completion-time-limits.ts / raise-time-limit.ts — the raised time limits of a run's Wave checks: the field's parser, the limit in force, and the operator's raise (ADR-0200) ·
completion-suite.ts — pure completion-suite kernel (frozen checks, digest, receipts) ·
context-packet-decoder.ts — which decoder reads a stored packet, named and never guessed ·
context-packet-projection.ts — read-model projection of a packet's sections (expected identity supplied by delivery) ·
context-read-refusal.ts — whose fault a refused packet read is, and what the agent is told (ADR-0187) ·
context-reader-arguments.ts — the command lines of the two packet readers (ADR-0187) ·
context-packets.ts — immutable, byte-aware context packets ·
contract-patch.ts — the patch a Contract Revision applies, limited to the contract's frozen paths (loom#259, ADR-0215) ·
contract-revision.ts — the one operator path that changes a frozen contract ·
settled-claimants.ts — what completed Waves settled that a revised contract judges again, and its repair (ADR-0197) ·
file-repair.ts — which Task of the current Wave changes a file, or the command that adds one (ADR-0178, ADR-0197) ·
revision-collection.ts — whether a revised contract's acceptance tests load, over the repository or over their own stubs (loom#376, ADR-0185) ·
contract-status.ts/-types.ts — CT-1 status view of contracts in a TaskGraph ·
contract-surface-section.ts — contract-surface lens of a Contract Task's wave review (ADR-0069) ·
decompose-admission.ts — the pure decision of decompose admission over the shell's observations (ADR-0129) ·
decompose-capture.ts — the decompose stop's decision, the capture record, its digest and plan binding (ADR-0129) ·
decompose-payload.ts — the agent-authored JSON populate-task-graph reads: exact Task fields, every one answered ·
declared-deletions.ts — a Task's Declared Deletions: the decompose and stored parses of `deleted_files`, the files a Task keeps, and the two branded readings a classification takes (declared as gone, observed absent) (loom#340, ADR-0134) ·
reopening-findings.ts — the Findings a reopening is for: the operator's answer per Task, its refusals, and which named Findings still stand (loom#331, ADR-0176) ·
reopening-findings-section.ts — the brief's section showing each named Finding as its reviewer reported it (loom#331, ADR-0176) ·
file-list-subset.ts — the one rule for a Task field that names some of its `file_list` (`deleted_files`, `may_change_files`), at decompose and on load (ADR-0174) ·
may-change-files.ts — a Task's May-Change Files: the two parses of `may_change_files`, and why a list cannot stand (loom#366, ADR-0174) ·
test-collection.ts — whether the affected runner collects each declared test file: the reading of its runs over unloadable files, and the refusal or notice the roster makes of it (loom#367, ADR-0175) ·
defect-family-accounting.ts — pure defect-family accounting kernel ·
digest.ts — SHA-256 over bytes as the branded ArtifactDigest ·
dispatch-holds.ts — the one hold rule shared by status, registration, and the brief ·
disposition-count.ts — a Review Run's dispositions_seen, the only mint of DispositionCount (ADR-0131) ·
distill-baseline.ts — whether a distill pass started from red code, judged from its own runs, and the receipt and message of each gap (loom#331, ADR-0177) ·
distill-baseline-question.ts — what that judge is asked of one pass, read from the TaskGraph (ADR-0177) ·
distill-pass-setting.ts — the operator's distill-pass switch (ADR-0068) ·
distill-snapshot.ts — the bytes a Distill Task attempt's scope froze ·
scope-tree.ts — declared paths as one Git tree ·
attempt-installation.ts — which of an attempt's files reach the main tree ·
backend-availability.ts — which backends a `firstAvailable` routing target may use (ADR-0180) ·
session-backends.ts — the backends the operator chose for a session, by kind of work and by Agent, and how they layer on a list (ADR-0191) ·
missing-report.ts — what is at a report's path instead of a new report, and the one remedy every diagnostic gives (loom#240) ·
model-reference.ts — a model by provider and id, and the thinking levels Pi runs one at ·
attempt-worktree.ts — an attempt's name in Git's locks and refs, and what claiming or sweeping its worktree does ·
distill-task.ts — the one engine-added Task a Wave carries (ADR-0068) ·
emission-* (ingestion/observation/tool) — the emission vocabulary and frozen registry ·
engine-runtime-paths.ts — repository paths the engine writes while an attempt is live ·
exact-data.ts — exact own-data snapshots of untrusted JSON-shaped values ·
failure-sign.ts — what a failed testcase shows of why it failed: an assertion, a stub's marker, no stated cause, or something else (loom#250) ·
family-sites.ts — the family-site metric (counting raw second sites) ·
file-reference.ts — File References: whether one repository file references another (a path spelled, a TS/JS import resolved as TypeScript maps it, a JVM class or Rust module name), shared by the Pinning Test and Removal rules (ADR-0143) ·
findings.ts/findings-shape.ts — Finding identity (agent, ordinal) and shape ·
frozen.ts — genuinely immutable collection singletons ·
frozen-source-file.ts — one file of a frozen-source section, the entry the Wave and the standalone section codecs share (ADR-0182) ·
git-sha.ts — exact lowercase Git object id grammar for SHA-1 and SHA-256 repositories ·
grandfathered-spawn-model.ts — grandfathered spawn-model authorization ·
guarded-locations.ts — the guarded directories as one domain value ·
guard-state-file.ts — the deny-by-default state-path Bash policy ·
harness-capture/-resources/-tool-call.ts — capture rules, resource rendering, tool-call adapters ·
i6-restore-scope.ts — the I6 repair: its plan (which implementation files it restores from the start commit, deletes or leaves alone, decided from the proof baseline), its one Bash call and the brief's words for it (ADR-0158), and which files hold an unsettled predecessor's work (ADR-0210) ·
implementation-* (application/binding/brief/completion/evidence/lifecycle/retry/window) — the attempt lifecycle: binding, briefs, completion aggregate, evidence precedence, retry admission, window policy ·
invariant-id.ts — the branded Invariant id (INV-3) ·
issued-emission-capability.ts — the emission capability contract ·
issued-request-task.ts — the one composition of an issued request's task text: instruction, Task/Wave binding line, retry appendix (loom#258) ·
json-escaped-bytes.ts — how many bytes text takes once JSON escapes it, and its cut to a budget ·
judged-paths.ts — decompose-time rule: a judge never runs after its subject's Wave ·
ledger-epoch-view.ts — one epoch's facts rendered for I6 ·
lint-coverage-ignore.ts — the user's silenced-repository list ·
lint-runtime-skew.ts — did the full-tier lint judge the current bytes ·
loom-cli-command.ts — every command/path the engine prints that names itself ·
loom-status.ts — the canonical status read model ·
machine-integrity.ts/machine-pins.ts — ADR-0076 digest pins (generated) ·
model-calibration.ts — pure deterministic calibration scoring ·
model-profiles.ts/model-routing.ts — loom-owned model policy and Pi routing ·
orchestration-completion.ts — finish conditions for a finished TaskGraph ·
open-stop-checks.ts — what an attempt's last stop let through unanswered: the record, its parser, the status report (ADR-0171) ·
ordering.ts — deterministic ordering primitives ·
owner-check-authority.ts — the owner check's authority, named by suite + gate ·
panel-* (authority/contract/judging/kernel/program) — the panel machinery ·
parse-plan-models.ts/parse-spec.ts — executable-model and spec parsers ·
path-coverage.ts — the one "is this path inside that scope" rule ·
persistent-panel*.ts — the durable, re-proved refutation panel program ·
phases.ts, phase-* (artifact-paths/policy) — phase vocabulary and policy constants ·
pi-agent-directory/-config-value/-spawn-input/-write-grant-plan.ts — Pi-side resolution and parsing ·
pi-write-grant-marker.ts — the line by which a child's task carries its write grant (ADR-0196) ·
pinning-tests.ts — a declared file travels with the test that pins it, or a typed waiver (loom#300) ·
plain-record.ts — the shared exact-parse kernel for untrusted JSON ·
plan-design-review.ts — ADR-0070 record + gate decision ·
contract-review.ts — which contracts are written, which one a contract review names, and what its reviewers are asked (loom#250, ADR-0170) ·
contract-lifecycles.ts — the plan's lifecycles as a contract review shows them, and what is said when they cannot be (loom#250, ADR-0222) ·
owed-contract-review.ts — the contract reviews a run owes, before the first freeze and after a revision of a lifecycle's types, and the line that says so (loom#250, ADR-0170, ADR-0222) ·
plan-edit-removals.ts — a plan edit keeps every Removal's references in scope, refusing only what it introduces; a dependency that ran answers nothing (loom#365, loom#373, ADR-0143, ADR-0145) ·
plan-obligations.ts — every plan AD-N and pipeline node has its Task (ADR-0129) ·
plan-path-match.ts/plan-paths.ts — plan-declared path roles and matching ·
predecessor-archive/-output.ts — retained predecessor records ·
proof-boundary-observation.ts — compact record of TaskGraph proof state ·
proof-obligations.ts — what a Task must discharge to become implemented ·
problem-report.ts — a Problem Report's content, its one parser, and the receipt `helper report-problem` prints (loom#331, ADR-0178) ·
authority-digest.ts — the digest that identifies one implementation attempt, and its parser (ADR-0178) ·
problem-report-holds.ts — which reports are open, which Wave's gate each holds, and what a Task handed one reads (ADR-0193) ·
problem-report-handover.ts — handing an open report to the pending Task that repairs it, or why it cannot be (ADR-0193) ·
rescope-offer.ts — the `rescope-task` command that gives a Task files it does not list (ADR-0193) ·
outside-tests.ts — the failing test files a Task may not change, named at its stop and its settlement (loom#530, ADR-0178) ·
deferral-scope.ts — the files deferred advisories name that their Task does not list, as status shows them (ADR-0193) ·
problem-report-brief.ts — what an implementation brief says of Problem Reports: the command, when to use it, what is none (ADR-0178) ·
problem-report-collection.ts — how a settlement copies its attempt's reports from the ledger into the graph (ADR-0178) ·
problem-report-record.ts — the stored report and its answer: the derived id and the State File parsers (ADR-0178) ·
problem-report-state.ts — which reports are open, what answers one, which hold a Wave Gate, and the recovery status shows (ADR-0178) ·
process-group-members.ts — the number of a command's process group, and whether the group is still the command's own once its leader has ended (loom#279) ·
project-command-environment.ts — the environment one project command runs under, as the harness set it ·
provider-key.ts — which key Pi would send to a custom provider ·
read-only-git.ts — which git invocations write nothing outside .git ·
receipt-line.ts — the one reader of the receipt an engine helper prints as its last output line ·
red-then-green*.ts — the I6 judge, its surface, its progress fold, the in-flight decisions (refusal, notice) and
red-then-green-wording.ts, the one spelling of red the brief and the feedback share ·
refutation-verifiers.ts — refutation panel verifier authority ·
remediation-machine.ts — scope authority, exclusions, audit/stage/install lifecycle ·
removals.ts — a Removal (symbol, string literal, Declared Deletion) travels with every file that references it, or a typed waiver for a named one (loom#346, loom#365, loom#373, ADR-0133, ADR-0143, ADR-0145) ·
repository-view.ts — a rule's question to the repository: what it needs, held with how it answers, and asked together with the others from one view (loom#349) ·
reopen-scope.ts — the Reopen Scope: what a Task Reopening says the Finding needs (ADR-0093) ·
reopen-scope-standing.ts — how the scope a reopening granted a Task stands: none, in force, ended by escalation, or unaccounted, by the one rule that pairs each ended grant no widening ended with an escalation of its reopening's lineage, which the State File applies too (ADR-0159, ADR-0189) ·
reopen-scope-end.ts — a Task without its reopen scope and the Proof it then owes, for a terminal settlement and a widening (ADR-0189) ·
report-file-attribution.ts/report-run-root.ts — reported↔declared attribution; report root reading ·
repository-path.ts — host-native path → canonical repo-relative ·
request-attempt.ts — the Request Attempt Claim: which child answers one issued request attempt, and whether a spawn duplicates it (ADR-0119) ·
reshape-start.ts — a Task's Reshapes judged again before its first attempt, and the `rescope-task` command a refusal carries (loom#375, ADR-0168) ·
requirement-coverage.ts — spec index × task claims join ·
run-memory.ts — when an engine-run command is stopped for the machine's memory ·
retired-wave-review-runs.ts — retired Wave review runs as protected provenance (ADR-0091) ·
retry-appendix-frame.ts — one retry appendix's fixed frame around its single diagnostic ·
request-emission-route.ts — which payload an issued request owes through a tool, and its claim (ADR-0212) ·
review-* (authority-receipt/change/narrowing/output/packet/panel), reviewed-workspace.ts, reviewer-* (protocol/retry) — review authority machinery; change classification and the Review Basis (ADR-0094) ·
review-citation.ts/citable-source.ts — whether a v6 reviewer's citations hold, and what its packet issued to check them against (ADR-0182) ·
review-request-marker.ts — `LOOM_REVIEW_REQUEST: <request-id>`: its one writer and reader (lint rule inv-12), its licence and the emission projection (ADR-0119) ·
review-subject.ts — the Subject Digest of a Wave review and its seal on an acceptance (ADR-0091) ·
reviewer-contract.ts — reviewer wire definitions only: no issuance, Findings behavior, or shell authority ·
roster-waves.ts — the Wave rules a stored graph and a decompose roster share: no Wave gap, ADR Tasks last ·
rules-gate.ts — the shared rules-gate decision core ·
route-reachability.ts — the fail-closed gate before a Pi parent spawns children on a route ·
call-end.ts — which signals end an engine call, and with what exit status (ADR-0201) ·
run-call.ts — the one engine call that works on a run: its record, and whether another may take the run (ADR-0201) ·
run-inspection.ts — what a run's own files say about it ·
attempt-backend.ts — which model answered an attempt, as its harness reported it (ADR-0195) ·
review-comparison.ts — reviews compared by the model that did them, from what panels said of their criticals (ADR-0195) ·
runtime-baseline-restore.ts — restoration rules for implementation settlement ·
safe-io-cause.ts — bounded diagnostic classification: never echo paths, messages, stacks or arbitrary thrown data ·
scope-classification.ts — standalone-review scope policy ·
security-* (adjudication/audit-contract/audit-start/coverage/disposition/findings/lenses/lens-select/reports/sandbox/verification) — the audit program's pure machinery ·
served-model.ts — which model a provider serves right now, decided from what the shell observed ·
served-model-cause.ts — why a `served` routing target's model is unknown, as one closed union ·
settled-types-notice.ts — the types files that replaced the plan's sketch of them, said to implementers, Wave reviewers and their verifiers alike (ADR-0169) ·
phase-end-refusal.ts — a refused phase end: hold the agent open up to the cap, then settle and tell the orchestrator (ADR-0202) ·
set-phase.ts — the `set-phase` move: back is the loop-back, always allowed; forward only past documents the later phase's parser accepts (ADR-0202); optionally dropping one artifact ·
sibling-entry-point.ts — the one plan shape the plan model and the owner-verification core share, in a dependency-free leaf ·
spawn-admission.ts — the pure decision that accepts or blocks one Pi subagent spawn batch before any state mutation ·
spawn-emission-gate.ts — the façade's emission gate: the verdict on a Pi parent's spawn batch ·
spawn-request-authority.ts — an emitted spawn batch's request authorities, parsed once as the stored-request parser admits them ·
spawn-task-text.ts — engine-issued spawn task text: authority markers, packet path, Skill marker, emission descriptor, delivery bootstrap; `parseIssuedTaskIdentity`, the one reader of the two authority markers for both harnesses (ADR-0099) ·
spec-check-footer.ts — the spec-check footer's markers, for its parser, its refusals and the request that states them (ADR-0214) ·
spec-check.ts/spec-trace*.ts — requirement trace and its amendment/migration ·
standalone-* — the standalone review program: kinds, scope, frozen-source section, rosters, read coverage, attempt admission, transcripts, records, lineage, disposition, refutation, successor, checkpoint ·
stop-check-*.ts — the stop-check planner and note surface ·
structured-test-report.ts — one test file as its structured report lists it ·
subagent-authority.ts — which Bash a subagent may not run (ADR-0067 D6) ·
task-* (artifact-expectation/dependencies/graph-population/id/implementation-dispatch/mutation-check/reopening/revalidation) — task lifecycle machinery ·
test-evidence.ts/test-file-classification.ts — evidence precedence; the one test-file classifier: test, Test Support File or implementation (INV-2, ADR-0152) ·
test-support-reach.ts — Test Support Files and the tests that reach them (#264, ADR-0111) ·
tool-vocabulary.ts — tool and test-runner vocabulary (TEST_COMMAND_PATTERNS, FILE_MODIFYING_TOOLS, SUBAGENT_SPAWN_TOOLS) ·
type-reshapes.ts — a type that gains a case, a constructor component or a required member, or a function whose callers must change, travels with the files that depend on it (loom#375, loom#530, ADR-0168) ·
type-diagnostics.ts — compiler-in-the-loop advisory diagnostics ·
unified-diff.ts — deterministic line-based diff ·
unread-receipt.ts — a helper call the recorder has no fact of, why, and the one text that tells the agent (ADR-0178) ·
user-decision.ts — the decision input `decide` reads ·
validate-* (phase-order/task-execution/template-substitution) — the spawn-gate cores ·
verification-* (manifest/manifest-install/policy), verified-claim-hashes.ts — manifest freeze and waivers; hash re-anchoring ·
test-evidence-{mode,policy,authority}.ts / engine-test-run.ts — the frozen test-evidence mode (#198), the engine-run receipt and its admission (#201) ·
verify-slice.ts — which part of `npm run verify` one invocation runs ·
worker-result.ts — backend-neutral WorkerResult envelope, evidence capability marker and exact wire parser ·
wave-* — the Wave Gate: model, machine (LC-1), checks, lint scope, membership, registration/replacement, preparation, completion-suite readiness, frozen source, spec-check document, review authority/issuance/roles, carry, transcripts, status facts ·
wire-contract.ts — the Wire Contract's stamping seam ·
skeleton/* — generation, resolution, conformance, records, refresh, status; pure TS/Java surfaces ·
shell-* — the shared bash grammar (see §4.4) ·
owner-verification/* — obligations, coverage, import graph, per-language readers (Java syntax and reach), a file's syntax problem, mutation plan, outcome, verdict, integrity ·
acceptance-contract/* — model, tasks, binding, anchor rule, gate, freeze, wire, stop checks, the acceptance trend, late contracts ·
orchestration-contract/* — the shared kernel: identity, rosters, artifacts, effects, publication, actions

**Added between a28b6d6a and deb8c369** (read from their own source headers, not the
original sweep):

attestation-writes.ts — attestation enforced, not instructed (ADR-0085) ·
attempt-fault.ts — the Attempt Fault table: every fault kind's party, guidance or fix (ADR-0130) ·
coupled-file-sets.ts — manifest+lockfile belong to one Task (ADR-0082) ·
engine-owned-paths.ts — every engine path class in one place (#204) ·
engine-revision-pin.ts — the TaskGraph's engine-revision pin and adoption (#205) ·
environment-block-cap.ts — the Environment Block Cap: the consecutive-block fold over receipts (ADR-0130) ·
option-words.ts — shared option-word reading for the read-only classifiers ·
read-only-filters.ts / read-only-gh.ts — audited read-only classifiers for sort/uniq/find and gh (#206) ·
read-only-awk.ts — audited read-only classifier for awk programs and options (ADR-0113) ·
regression-attribution.ts — sibling in-flight test failures attributed to their owner (ADR-0080) ·
retro-facts/-record/-status/-triggers.ts — friction facts, audit, report, triggers (ADR-0083) ·
roster-liveness.ts — Agent Liveness: live, gone or unknown from each harness's evidence (#211, ADR-0123) ·
reservation-liveness.ts / reclaim-reason.ts — a reservation follows its agent; typed Reclaim Reasons (ADR-0123) ·
runner-presets.ts — known runners as affectedRunner presets (#202) ·
shared-tree-git.ts — which Git commands an implementation attempt may not run (ADR-0221) ·
settlement-remedy.ts — what follows each settlement, rendered on both harnesses (ADR-0130) ·
spec-amendment.ts / spec-rejudgement.ts — audited spec amendment and claim re-judgement (ADR-0087) ·
attestation-mode.ts — the one entry to and exit from attestation mode, which gives a Task back the policy attest replaced (ADR-0188) ·
task-pending-proof.ts — the pending Proof a Task owes as it stands, for every return to a fresh attempt ·
task-addition.ts — add/withdraw a Task through an audited plan edit (ADR-0086) ·
task-dependency-edit.ts / task-rescope.ts / task-scope-rules.ts — the audited active-Wave mutation cores (ADR-0081/#202/#203) ·
wave-plan-edit.ts — the wave_plan_edits audit ·
wave-suite-progress.ts — the order a completion suite runs in, and its progress lines (loom#257) ·
wave-review-carry.ts / wave-review-carry-plan.ts / wave-review-carry-audit.ts — restart and succession carry of accepted reviewer slots (ADR-0089, ADR-0091)

## Appendix B — other engine directories (file-by-file)

**handlers/** — implementation-binding, lint-coverage-shell, pi-adapter (pure post-edit
lint + advisory type functions), write-order-feedback (the in-flight order-feedback shell both harnesses
share, ADR-0124), task-execution, type-diagnostics-{edit,runner,run-slot};
**pre-tool-use/** — the gates of §4.2–4.4 plus payload parse (`pre-tool-use-input`),
spawn-marker expansion (`spawn-markers`: the review request marker, then the brief
marker), state-answer-format (adds a role's answer format to a spawn and refuses nothing, ADR-0214), spawn vetoes, transcript events, subagent-authority operations;
**post-tool-use/** — lint-file, record-evidence, record-orchestration-spawn,
surface-stop-check-notes, type-diagnostics;
**subagent-stop/** — dispatch, capture-orchestration-result, advance-phase, phase-end-hold (the block, count and note of a refused phase end, ADR-0202), decompose-capture-stop (the decompose agent's admitted capture, both harnesses),
update-task-status, store-reviewer-findings, store-spec-check-findings, stop-checks
(one shell, both checks), acceptance-stop-check (shared I/O), stop-block-counters (how often a stop was blocked, per agent and check), java-test-tree (the bounded test-root read, ADR-0111), cleanup-subagent-flag;
**session-start/** — cleanup-stale-subagents, confine-bash, lint-coverage, resume-after-clear;
**subagent-start/** — mark-subagent-active (binding + machine + attempt, four jobs).

**machine/** — advance (pure reducer), evidence (identity brands, attribution,
SessionRegistry port), extract-evidence (pure; PACKAGE_RUN_HEADS and
NPX_PREFIX_OPTION live here), harness-tool-call-types, ledger
(shell), tool-evidence-recorder (the one minting shell; also the pending write facts a guard
reads before a call), report-discovery,
session-registry (adapter), test-report (trust judgment), parse-machine, mermaid,
task-graph-pointer, types.

**parsers/** — parse-transcript, parse-bash-test-output, parse-files-modified
(Claude Code JSONL only; a Pi session file reads as harness records and attributes
nothing), parse-phase-artifacts, parse-subagent-lifecycle-input.

**orchestration/** — run-directory-handle (anchored handle), program-journal,
effect-runner, foreign-paths (what a search of the project leaves out, ADR-0196), harness-capture-runtime, capture-source-store (where each captured answer came from, ADR-0212), attempt-backend-store and run-reviews (who answered, and what became of it, ADR-0195), capture-attestation-store,
protected-entry-store, security-audit-run-registry, owner-verification-runner,
mutation-run-steps, owner-mutation-workspace, test-collection-probe (the affected runner over unloadable test files in an isolated copy, ADR-0175), revision-collection-probe (the acceptance runner over a revised contract's tests, ADR-0185), revision-writes (what a revision writes, and how it is put back, ADR-0215), isolated-copy-files (writes that never leave such a copy), task-mutation-{record,runner},
skeleton-{materialization,observation,refresh,revision,writer},
frozen-{path,surface}-observation, artifact-probe, spec-index-observation,
context/stored-context-packets, context-reader-command, standalone-{panel-context,read-coverage-evidence},
completion-check-runner, call-end (a signal ends the call and the command it runs), run-memory-watch (what a command holds, looked at while it runs), process-group-look (who is in a command's group), process-group-probe (whether a command's group is gone, and a signal to it), process-listing (every process, from /proc or ps), git-remediation, claude-run-authority,
claude-transcript-file, distill-snapshot (git adapter), scope-tree-store (paths as a Git tree), main-tree-copy (a worktree holding what the main tree holds), attempt-base (what an attempt started from), attempt-installer (an attempt into the main tree), attempt-worktree (prepare and sweep), implementation-brief (shell),
repository-leaf, session-run-bindings, wave-spec-check-documents,
contract-{conformance-observation,stub-materialization}, remediation-candidate.

**linter/** — exclude-pattern, executor, formatter, index, lint-coverage, loader,
markdown, positive-int, project-{root,scope,walk}, rule-sources, safety (ReDoS),
script-bindings, script-flow, script-text, source-segments, starter-config, types; **programmatic/** — baseline{,-config},
config, exhaustive-discriminant-branching, fugue-generated-integrity,
max-function-lines, no-cross-boundary-imports, no-dangling-doc-reference,
no-duplicate-block, no-io-in-pure-modules, no-nested-ternary, no-unread-failure,
no-wire-cast, own-failure, prefer-array-methods, result-tag, switch-totality, unread-results, value-use.

**utils/** — no-follow-fs (anchored fs primitives, lowest shell layer), lock, path-presence
(ENOENT-only absence), git* (command scope, execution policy, leaves, probe, spawn
outcome), declared-artifact-snapshot, repository-change-baseline,
workspace-digest, agent-definition, agent-transcript-path, backend-observation, child-launch-route, cli-machine,
claude-config-dir, emission-environment, find-file, frontmatter, hook-diagnostic,
loom-package-root, model-routing-context, persisted-output, pi-auth-store,
read-settled-jsonl, read-transcript-with-retry, render-pi-agent, route-endpoint,
secret-json-file, served-model-probe, strip-namespace, describe-cause, extract-task-id,
file-absence, runtime-baseline-restore, repository-files (the one repository observation admission's rules share: one listing, each needed file read at most once, fail closed),
removal-scan (the same observation for a plan edit or a Task's start alone: the repository files a declared Removal can break: its families' sources, or every text file once a file is deleted, never a binary file, an engine-owned path or an Orchestration Record), declared-deletion-observation (which Declared Deletions are gone, by `lstat` under the absence rule, and a Task's files as settlement and the I6 feedback both judge them, ADR-0134).

**handlers/helpers/** — the façades: orchestration (status/brief/inspect/start/resume/
restart/… plus the audited mutations `add-task`, `withdraw-task`, add-dependency,
rescope-task, amend-export-binding, relocate-phase-artifacts, adopt-engine-revision, adopt-engine-run-tests, raise-time-limit, adopt-red-window-waivers, refresh-skeletons, answer-report, hand-report), programs/ (the
per-program drivers), security-audit, populate-task-graph, wave-gate-observers,
wave-suite-follower (writes a running suite's progress lines), complete-orchestration, accept-plan-design-review, mutation-check,
store-*-findings, validate-task-graph, decompose-admission, population-authority, write-verification-manifest, run-tests, report-problem,
amend-spec, suggest-affected-runner, suggest-verification-manifest, retro-facts, record-retro, review-backends,
phase-end-judgement (whether a phase may end, for both harnesses and set-phase, ADR-0202), phase-artifact-check (what an agent left, and the later parser's verdict on it),
task-addition-operations, plan-edit-removals (the repository read a plan edit owes for its Removals), plan-edit-collection (the collection question it owes for the test files it adds), and the rest of the whitelisted-helper surface
(handlers/ also gained attestation-mode.ts for the enforced-attestation read).

## Appendix C — `pi/` module-by-module

extension.ts (registration shell); child-end-report (ADR-0211); CLI backends (ADR-0183: cli-worker-port,
cli-worker, cli-worker-brief, cli-process, run-clock, run-folder, process-end — the port the `subagent` launcher runs them through, and what ends a run and clears up after it;
claude-task, claude-worker; agy-task, agy-worker, agy-worker-boundary, agy-worker-search.mjs,
agy-worker-receipt, agy-workspace — isolated worktree, read-only launch and fail-closed hook receipt;
ADR-0184, ADR-0186, ADR-0192: cli-task-run, cli-child, cli-child-host — the process in which a `claude` or `agy` stands in for a Pi implementer or reviewer,
cli-child-program, claude-child-program, agy-child-program — how each is started and how its end reads,
cli-child-session — this extension in Pi's own runner, cli-child-bridge, cli-child-ask.mjs, cli-child-hook.mjs — each call judged by it,
cli-child-end-hook.mjs — and the end of a `claude`, ADR-0216); spawn machinery (spawn-{claims,
claim-shell, graph, lifecycle, marker-expansion, preparation, reservation},
reserved-{slot,results},
subagent-{process,result,result-batch,result-route,settlement,stop}); emission
machinery (emission-{tool,readiness,readiness-gate,readiness-protocol,
readiness-sequence,launch-bridge}, interactive-{rpc,subagent}); questions to the user (user-questions —
their rules and dialogs, ask-user-question — the Pi tool; ADR-0198: cli-interview, question-desk, question-server.mjs —
the same for a CLI program); capability machinery
(write-grant, child-write-grant, cleanup-actions, session-shutdown); evidence
(evidence-recorder — child → parent ledger under its grant's epoch; child-hold — a child's own stop checks and
phase end, which hold it open, ADR-0216; child-stop-record — what it tells its parent of them; write-order-feedback —
the in-flight refusal and notice of the order the grant's attempt owes, ADR-0124, ADR-0151); review machinery
(review-capture, review-run-authority, trusted-review-witness); adapters
(review-request-expansion and implementation-brief-expansion — spawn preparation expands
both markers, in that order, in one all-or-nothing stage (spawn-marker-expansion) before
admission, over the one Spawn Mode the admission parses; answer-format-expansion — the same stage then
adds the answer format of a role whose prompt the parent wrote, ADR-0214;
rules-gate — twin of the Claude hook over one core,
lint-coverage — twin over one shell, resources, session-model-env,
tool-input, transcript-adapter — the one Pi transcript projection: messages →
`HarnessToolCall`s paired with results through core/harness-tool-call's Pi vocabulary,
folded into write targets and structured test evidence; no regex fallback).
