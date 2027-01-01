# Loom

<<<<<<< HEAD
**Loom is an orchestration engine for AI coding agents.** You give it a feature request; it runs a phase pipeline to an architecture, decomposes the work into dependency-ordered Waves of parallel agents, and refuses to advance a Wave until evidence — not claims — says the work is done. It ships as a Claude Code plugin and a native Pi package over one harness-neutral TypeScript engine, and on Pi can route work across local models, `claude`, and `agy` by kind of work.
=======
**Loom is an orchestration engine for AI coding agents.** You give it a feature request; it runs a phase pipeline to an architecture, decomposes the work into dependency-ordered Waves of parallel agents, and refuses to advance a Wave until evidence — not claims — says the work is done. It ships as a Claude Code plugin, a native Pi package, and a native Antigravity CLI (`agy`) plugin over one harness-neutral TypeScript engine.
>>>>>>> af45a7f58 (feat(agy): add native Antigravity CLI parent harness support (ADR-0233))

Agents do semantic work. The engine owns deterministic mechanics: state, scope, request identity, model and Skill routing, retries, transcripts, aggregation, state transitions, Git staging, publication — all code-owned and auditable. Users make the real choices.

## Why Loom exists

A multi-agent coding session left to its own devices fails in familiar ways. Each failure below is answered by a mechanism, not a plea in a prompt:

| What goes wrong | What Loom does instead |
|---|---|
| The agent grades its own homework — runs its own tests, reports green | Where the plan requires it, only tests the **engine itself executed** count as proof: `helper run-tests` runs the frozen manifest's runner, snapshots the Task's scope bytes before and after ([ADR-0127](docs/adr/ADR-0127-a-test-run-is-evidence-only-for-the-bytes-it-ran-over.md)), and issues a receipt bound to the repository root and manifest digest. The agent names files; the engine owns execution and the receipt's slot. |
| Run state lives in the chat — a `/clear`, a crash or a restart loses it | The **State File** (also called the TaskGraph) is the protected record of the run, mode `0444`, written by the engine in atomic transitions. Harness hooks make the guards unavoidable: they run before, after and around every tool call, never start a runtime in an untrusted repository ([ADR-0229](docs/adr/ADR-0229-a-hook-starts-no-runtime-in-the-repository.md)), and refuse the call if a guard dies without a verdict ([ADR-0226](docs/adr/ADR-0226-a-guard-that-reaches-no-verdict-refuses-the-call.md)). |
| Parallel Tasks break each other's build and proof in a shared tree | With `attemptWorktrees` enabled ([ADR-0167](docs/adr/ADR-0167-each-task-attempt-works-in-its-own-worktree.md)), each implementation attempt runs in its own Git worktree; where bubblewrap (Linux) or Seatbelt (macOS) works, Bash is confined so the main tree and shared `.git` are read-only, and declared files install only when the Task settles. |
| Nobody can say who wrote what | During a run the parent session **cannot edit files directly**; changes go through attributed Agents, and every fact in the evidence ledger carries its origin. |
| "Done" is prose | A Task reaches `implemented` only when the engine's **proof obligations** pass — completion (changed-file full-tier lint fails `task-completed` with `changed-files-fail-lint`, [ADR-0164](docs/adr/ADR-0164-a-task-settles-only-when-its-changed-files-pass-lint.md)), regression, observed new tests, changed declared artifacts, and red-then-green test-first evidence where owed. Up to five stop checks hold the agent open before it settles on both Claude Code and Pi 0.87+ ([ADR-0216](docs/adr/ADR-0216-a-pi-child-is-held-open-by-the-same-stop-checks.md)); none of them is completion evidence. |
| Agents silently swallow errors, cast raw JSON, or violate architecture boundaries | Immediate-tier regex and programmatic lint rules (`no-wire-cast`, `no-unread-failure`, `no-cross-boundary-imports`, `no-io-in-pure-modules`, `switch-totality`, `no-duplicate-block`, `no-dangling-doc-reference`) report a block at the edit itself (the edit has landed; the run cannot treat it as clean), beside advisory incremental `tsc` diagnostics. |
| Small changes and fixes outside `/loom` skip every gate | The **Change Gate** (`helper change-check`, [ADR-0162](docs/adr/ADR-0162-the-change-gate-checks-any-diff-without-a-taskgraph.md)) runs full-tier lint, whole-project typecheck, affected tests, changed-line mutation testing, and — when the change declares a fix (`--fix`, or a pull request title whose first word is fix, fixes or fixed) — fix-proof over any diff with no TaskGraph; required before `/review-and-fix` installs changes ([ADR-0163](docs/adr/ADR-0163-a-remediation-installs-only-what-the-change-gate-judged.md)) and on pull requests ([ADR-0165](docs/adr/ADR-0165-every-pull-request-passes-the-change-gate.md)). |
| Reviewers hallucinate line numbers or drop old blockers on rerun | **Reviewer Protocol v6** types every place, heading and requirement citation and checks each one against what the review was issued — in-scope lines, absent files, removed code and headings against frozen bytes, requirement IDs against the issued Spec Index; a citation that does not hold refuses the payload ([ADR-0182](docs/adr/ADR-0182-a-reviewers-citation-is-typed-and-checked-at-admission.md)) — and refuses any response that omits an issued prior Finding ID ([ADR-0128](docs/adr/ADR-0128-an-issued-prior-closes-only-on-an-admitted-answer-and-exhaustion-blocks.md)). |
| Review loops re-run everything for one-line fixes and churn forever | A fresh Wave Gate **carries unchanged Tasks' accepted reviews** ([ADR-0091](docs/adr/ADR-0091-a-fresh-wave-gate-carries-unchanged-tasks-accepted-reviews.md)), narrows re-reviews to only the roles the change needs ([ADR-0094](docs/adr/ADR-0094-a-re-reviewed-tasks-roster-follows-what-changed.md)), defers advisories by default in later rounds ([ADR-0190](docs/adr/ADR-0190-a-later-wave-gate-round-defers-its-advisories.md)), and skips unaffected completion checks ([ADR-0194](docs/adr/ADR-0194-a-completion-check-is-not-repeated-for-paths-that-cannot-affect-it.md)). Outside `/loom`, `/review-and-fix` stops at the noise floor ([ADR-0157](docs/adr/ADR-0157-fix-rounds-stop-at-the-noise-floor.md)) and verifies repairs with a two-reviewer Fix Review ([ADR-0166](docs/adr/ADR-0166-a-branch-is-reviewed-when-its-present-bytes-were-read.md)). |
| Late or duplicate evidence silently overwrites outcomes | Settlement is exactly one outcome in one atomic transition; late evidence for older bytes settles nothing, and decided questions stay decided until their bytes change. |

Under all of it sits a **fail-closed** rule: when the engine cannot tell whether a gate ran — a crash, a missing runtime, an unobservable state — it blocks, it does not pass.

## The idea, in four rules

1. **One protected state.** The State File is created before planning starts, so phase order and artifact prerequisites are enforced from the first hook. Agents never write it; the engine's transitions do.
2. **Evidence over claims.** Every test run, file write and review lands in an append-only ledger with provable origin. What cannot be evidenced is not proof.
3. **Judgment stays with agents, choice stays with you.** Agents decide *how*; the engine decides *what counts*; the user decides *what the architecture is* and *what happens to each advisory Finding*.
4. **Everything auditable.** Guards, gates, reviews, mutations and recoveries are engine code with recorded decisions — see the [Feature & Guard Map](docs/feature-guard-map.md), which maps every mechanism to its enforcement and names what honestly remains open.

## Quick start

### Prerequisites

- Linux or macOS 13+ (older Darwin kernels are refused at startup)
- [Bun](https://bun.sh/)
- Git. `/loom` pushes nothing and opens no pull request; `/review-and-fix` commits its fixes and pushes them, unless you pass `--no-push`
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Pi](https://github.com/earendil-works/pi-coding-agent), or Antigravity CLI (`agy`)
- GitHub CLI (`gh`) for the tracking issue `/loom` creates and the issues `/retro` searches, opens and extends

### Claude Code

The repository is its own plugin marketplace (`.claude-plugin/marketplace.json` lists one plugin, `loom`, sourced from the repository root). Add the marketplace, then install the plugin from it:

```text
/plugin marketplace add /absolute/path/to/loom
/plugin install loom@loom
```

`/plugin marketplace add` also accepts a GitHub repository (`peterstorm/loom`).

### Pi

```bash
pi install /absolute/path/to/loom
cd /absolute/path/to/loom
bash scripts/sync-pi-agents.sh
```

Then run `/reload` in Pi. Git and npm install forms, `/backends` routing, and CLI backends are documented in [Using Loom with Pi](docs/pi-usage.md).

### Antigravity CLI (`agy`)

```bash
cd /absolute/path/to/loom
bash scripts/sync-agy-plugin.sh
```

This installs Loom globally under `~/.gemini/config/plugins/loom/` with zero MCP servers (preserving Pi's `agy` worker isolation, [ADR-0232](docs/adr/ADR-0232-global-agy-plugins-without-mcp-do-not-stop-agy-subagents.md)). Workspace installs and model-routing overrides are documented in [Using Loom with Antigravity CLI](docs/agy-usage.md).

### First run

```text
/loom "Add email/password authentication"
```

That one command drives the whole pipeline below. `/loom --status` shows where a run stands; `/retro` writes its retrospective at the end. For standalone changes without a TaskGraph, run `/review-pr`, `/review-and-fix`, `/security-audit`, or the Change Gate (`helper change-check`, see [Verification](docs/verification.md#the-change-gate)).

## A run, end to end

```text
Feature request
     |
     v
Brainstorm → Spec → Clarify? → Architecture → Plan alignment → Plan design review → Decompose
                                  |                                                     |
                                  | --panel                                             v
                                  | interview → designers                           TaskGraph
                                  |            → judges                                 |
                                  |            → user choice                            v
                                  +------------------------------------------------ Wave 1 Tasks
                                                                                        |
                                                                                   /wave-gate
                                                                                        |
                                                                                Wave 2 ... done
```

| Phase | Agent | Primary artifact |
|---|---|---|
| Brainstorm | `brainstorm-agent` | `.claude/specs/<slug>/brainstorm.md` |
| Specify | `specify-agent` | `.claude/specs/<slug>/spec.md` |
| Clarify | `clarify-agent` | updated spec + clarification log |
| Architecture | `architecture-agent` | `.claude/plans/<slug>.md` |
| Plan alignment | `plan-alignment-agent` | `.claude/specs/<slug>/plan-alignment.md` |
| Plan design review (a gate, not a phase) | `code-reviewer`, `type-design-analyzer`, `architecture-tech-lead` | `plan_design_review` in protected state, bound to the plan's SHA-256 |
| Decompose | `decompose-agent` | validated Tasks/Waves installed in protected state |

A phase ends when its document is on disk, and where a later phase parses that document — the spec, the plan, a rule file — only when that parser accepts it ([ADR-0202](docs/adr/ADR-0202-a-phase-ends-only-when-the-later-phases-parser-accepts-its-artifact.md)); on Claude Code and Pi 0.87+ the same agent is held open up to three times to fix defects, while on an older Pi or a `claude`/`agy` child the phase is refused at once and the orchestrator is told what to fix. At decompose, Decompose Admission ([ADR-0129](docs/adr/ADR-0129-a-decomposition-is-admitted-only-when-every-obligation-is-answered.md)) verifies every Task field, pinning tests, callers of removed symbols and reshaped types ([ADR-0133](docs/adr/ADR-0133-a-task-that-removes-a-symbol-holds-its-callers.md), [ADR-0168](docs/adr/ADR-0168-a-reshaped-type-travels-with-the-files-that-depend-on-its-shape.md)), declared deletions, runner collection of declared tests ([ADR-0175](docs/adr/ADR-0175-a-declared-test-file-must-be-one-the-runner-collects.md)), and written reasons for any contract built across two or more Waves before a gate can test it ([ADR-0227](docs/adr/ADR-0227-a-contract-built-untested-for-two-waves-needs-a-reason.md)). Each phase is described in [Workflows](docs/workflows.md).

### The architecture phase, with or without a panel

The default architecture phase is one architect agent producing one plan. `/loom --panel` replaces it with a competition: **3 designers** each produce one candidate through one of the catalog's **5 lenses** (`simplicity-first`, `type-driven-fp`, `risk-security-first`, `performance-first`, `codebase-conventionist`), **3 judges** score every candidate against one criterion each inside the registered `architecture-panel` program ([ADR-0213](docs/adr/ADR-0213-the-architecture-panels-judges-are-an-issued-program.md)), and the engine aggregates. The ranking is advice; the user chooses, and one normal architecture plan comes out.

### Execution: Waves

Decompose produces dependency-ordered Tasks grouped into Waves. Tasks in one Wave run in parallel; Waves advance one at a time. Six mechanisms shape an agent's life inside a Wave:

- **Proof, five stop checks, and changed-file lint.** Before a Task settles, up to five stop checks run and hold the agent open on both Claude Code and Pi 0.87+ ([ADR-0216](docs/adr/ADR-0216-a-pi-child-is-held-open-by-the-same-stop-checks.md)): Acceptance Stop Check, Affected-Test Stop Check, Task Mutation Check (mutating changed lines in TS, JS, and Java), Task Owner Check, and full-tier lint of changed files. Changed-file lint is also a settlement requirement ([ADR-0164](docs/adr/ADR-0164-a-task-settles-only-when-its-changed-files-pass-lint.md)). A failed semantic attempt gets exactly one retry with engine-published failure context before terminal escalation — there is no attempt 3.
- **Engine-run test evidence and multi-toolchain runners.** When the frozen Verification Manifest declares an `affectedRunner`, only tests the engine executed (`helper run-tests`) count as proof, with Run Scopes snapshotting before and after so stale or out-of-tool writes cannot fake test-first order ([ADR-0127](docs/adr/ADR-0127-a-test-run-is-evidence-only-for-the-bytes-it-ran-over.md), [ADR-0154](docs/adr/ADR-0154-the-first-implementation-write-is-witnessed-by-the-bytes-too.md)). Polyglot repositories can declare per-directory `toolchains` with separate suffixes and runners ([ADR-0207](docs/adr/ADR-0207-each-directory-may-name-its-own-test-runner.md)).
- **Per-Task worktree isolation and OS sandbox.** Projects that opt into `attemptWorktrees` ([ADR-0167](docs/adr/ADR-0167-each-task-attempt-works-in-its-own-worktree.md)) run each attempt in its own Git worktree; where bubblewrap (Linux) or Seatbelt (macOS) works, Bash is confined so the main tree and shared `.git` stay read-only, otherwise containment is off and the spawn reports it (on Pi, a shell that does not read `BASH_ENV` is reported the same way — its settings may name another shell, and without bash it falls back to `sh`), and declared files install only when the Task settles. Even in a shared tree, implementation attempts are refused Git state writes ([ADR-0221](docs/adr/ADR-0221-an-implementation-attempt-writes-no-git-state.md)).
- **Typed Problem Reports.** When an implementer discovers a bug, a missing file in scope, or a bad frozen contract test outside its files, it files a typed report via `helper report-problem` ([ADR-0178](docs/adr/ADR-0178-an-agents-problem-report-is-typed-and-answered.md)). An open report holds its Wave's gate; handed to a repairing Task, it holds that Task's Wave instead, and only the operator's answer closes it ([ADR-0193](docs/adr/ADR-0193-a-problem-report-is-handed-to-the-task-that-repairs-it.md)).
- **The Distill Task.** Every Wave with implementation files carries one engine-added Distill Task ([ADR-0068](docs/adr/ADR-0068-the-distill-pass-is-an-engine-added-task-per-wave.md)): once every other Task has settled, a fresh `distill-agent` simplifies the Wave's implemented code. It fails over a red baseline ([ADR-0177](docs/adr/ADR-0177-a-distill-pass-fails-over-a-red-baseline.md)) and automatically restores files if it cannot prove behaviour preserved. The Wave Gate cannot start before it runs; it is exempt from review, and the other Tasks' Review Packets read the distilled bytes.
- **Executable models, owned invariants, and Acceptance Contracts.** A plan may declare **owned invariants** verified at Task stop and Wave Gate through import-graph sibling coverage and up to 24 deterministic owner mutants, and **Acceptance Contracts** whose declarations-only types and acceptance tests freeze on behavioural red, every test named after the Requirement it decides. Before the Wave Gate — and again after a types-changing Contract Revision — status prompts an advisory contract review of the contract's types and acceptance tests against the plan's lifecycles ([ADR-0170](docs/adr/ADR-0170-a-contract-is-reviewed-before-its-wave-gate.md), [ADR-0222](docs/adr/ADR-0222-a-contract-review-compares-the-types-with-the-plans-lifecycles.md)); engine-generated skeletons bind consumer-facing signatures before implementers run; acceptance tests must pass through declared runtime seams; and frozen contracts change only through an audited, locked `helper revise-contract` (optionally with `--apply <patch>`) ([ADR-0197](docs/adr/ADR-0197-a-revised-contract-judges-what-completed-waves-settled.md), [ADR-0215](docs/adr/ADR-0215-a-contract-revision-can-apply-the-patch-it-records.md)).

## The Wave Gate

`/wave-gate` is a registered, resumable program — the gate a Wave passes before the next one opens. In one pass it:

1. creates an **immutable Review Packet per Task** — the exact bytes, plan context, settled contract types, and Requirement trace the reviewers will see;
2. issues the reviewers and collects their verdicts;
3. runs one **Wave-level spec check** against the requirements;
4. routes critical Findings to a **Refutation Panel**;
5. pauses for the user to dispose of advisory Findings — every decision recorded on the TaskGraph, anchored to the reviewed bytes;
6. runs the project's frozen checks (skipping unaffected ones via `unaffectedBy`), full-tier lint, and owner verification;
7. advances the Wave and stamps any Acceptance Freeze in **one protected write**.

Each Task is reviewed by `code-reviewer`, `silent-failure-hunter`, `pr-test-analyzer`, `type-design-analyzer` and `comment-analyzer`; `pr-test-analyzer` is left out for a Task whose files are all documents ([ADR-0114](docs/adr/ADR-0114-a-first-reviews-roster-follows-what-the-tasks-scope-holds.md)), and `architecture-tech-lead` joins for a Task that touches an owned Invariant's family or writes an Acceptance Contract's types file. A re-reviewed Task is issued only the reviewers its change needs, judged against its last accepted review ([Feature & Guard Map](docs/feature-guard-map.md) §4.9). Reopenings can also scope a Task to exactly what a Finding needs — `--needs tests`, `--needs comments`, or `--needs refactor` — and widen in place without spending an attempt if the code must change ([ADR-0093](docs/adr/ADR-0093-a-reopen-names-what-the-finding-needs.md), [ADR-0149](docs/adr/ADR-0149-a-comments-only-reopening-owes-comment-only-implementation-changes.md), [ADR-0151](docs/adr/ADR-0151-a-refactor-reopening-owes-a-green-baseline-not-a-red.md), [ADR-0189](docs/adr/ADR-0189-a-scoped-reopening-widens-without-spending-an-attempt.md)).

Reviewers return one JSON object. The engine assigns Finding ids and counts; a critical must state its evidence. Malformed output is recorded as a failed review, never as a Finding, and any findings a refused attempt reported are quoted to its retry and tracked if unanswered. The reviewer protocol is versioned and machine-stamped into the reviewer definitions: a Wave Gate or a fresh standalone review registered now issues protocol v6, in which every place, rule and specification ID a reviewer cites is a typed value. Where the engine holds the frozen bytes or the issued ID list, it checks the citation, and a citation that does not hold refuses the payload; a place outside the scope and an unanchored source are not verified. In a Wave Gate the engine itself binds the Review Packet ID and Review Generation (a mistyped hash can no longer exhaust a final attempt). A run started under an older protocol finishes under it. Details: [standalone review → Reviewer Protocol](docs/standalone-review.md#reviewer-protocol).

**The Refutation Panel** adjudicates critical Findings. Default panel size is 3; every verifier applies one assigned lens to every critical. The refutation-lens catalog is `reproduction`, `intent`, `blast-radius`, `security`, and `test-coverage`; baseline selection always includes reproduction and intent. A strict majority must refute; ties keep the Finding. A clean rerun cannot erase an old blocker by omission: every reviewer must assess every earlier Finding before it can be resolved.

**Decisions survive the gate, and Waves converge.** The advisory pause records fixed, deferred or dismissed — always with a reason — on the TaskGraph, so abandoning the gate run to act on one advisory loses nothing, and a decided advisory returns to reviewers only when its bytes change. After a first fix round with no critical open, advisories default to deferred so Waves converge ([ADR-0190](docs/adr/ADR-0190-a-later-wave-gate-round-defers-its-advisories.md)). A restarted or fresh Wave Gate carries unchanged Tasks' accepted reviews instead of re-issuing the full roster; a fresh start binds the carry to a Subject Digest sealed into each acceptance, and `start wave-gate --fresh-review` forces a full re-review.

## Finishing a run

After the final Wave Gate, `/retro` reads what the engine recorded — gate runs, abandoned gates, reopenings, retries, escalations, Findings — and writes the run's retrospective into the project's retros directory under .claude (created on first write). Per-Wave retro suggestions never block a gate; `helper complete-orchestration` archives the TaskGraph and lifts the guards only after the whole-run retro (or an explicit `record-retro --skip --reason`) is recorded. `/loom --complete` and `--abort` are **not** implemented lifecycle flags; the guarded cleanup helper is only for deliberately abandoning an unfinished run. See [Operations](docs/operations.md).

Skip flags exist for explicit lifecycle bypasses:

```text
/loom --skip-brainstorm "..."
/loom --skip-specify "..."          # requires an existing spec
/loom --skip-clarify "..."
/loom --skip-plan-alignment "..."
/loom --skip-plan-design-review "..."   # no design review of the plan before decompose
```

## Standalone workflows and deterministic gates

Loom's verification, review, security, and lint engines also work on ordinary branches with no TaskGraph:

| Entry point | What it does |
|---|---|
| `helper change-check [--fix]` | **The Change Gate** ([ADR-0162](docs/adr/ADR-0162-the-change-gate-checks-any-diff-without-a-taskgraph.md)): runs full-tier lint, whole-project typecheck, affected tests, changed-line mutation testing (trying quick changed tests and importing tests first, [ADR-0208](docs/adr/ADR-0208-a-mutant-meets-the-tests-that-import-its-file-before-the-whole-affected-run.md)), and an optional fix-proof in an isolated worktree over any diff. Required on pull requests and before `/review-and-fix` installs changes. |
| `helper branch-review` | Checks whether every changed file on the branch was read at its present bytes with no unanswered criticals ([ADR-0166](docs/adr/ADR-0166-a-branch-is-reviewed-when-its-present-bytes-were-read.md)). Prints exact start inputs for a focused two-reviewer Fix Review or splits oversized branches along module imports with `crossing-imports` context ([ADR-0217](docs/adr/ADR-0217-parts-of-a-split-review-are-cut-along-imports.md), [ADR-0219](docs/adr/ADR-0219-a-reviewer-of-a-part-is-shown-the-imports-that-leave-it.md)). |
| `/review-pr [aspect]` | Freezes the changed files, enforces full diff read coverage, runs the applicable reviewers, refutes criticals, and publishes `result.json`. Aspects: `code`, `errors`, `tests`, `types`, `comments`, `architecture`, `simplify`, `all`. Does not touch a feature TaskGraph. |
| `/review-and-fix` | Runs that review, checks Fix Round convergence to stop at the noise floor ([ADR-0157](docs/adr/ADR-0157-fix-rounds-stop-at-the-noise-floor.md)), accounts for every surviving critical, fixes what it dispositions as repaired, proves the diff through the Change Gate, installs exactly the verified changes into the Git index, and runs a Fix Review on its repairs. Push is optional; force-push is forbidden. |
| `/security-audit` | Runs a coverage-accounted security audit: hunters per coverage unit demonstrating exploits in a Linux `unshare` sandbox with nonce-bound receipts, independent verification on a separate model profile with harness-captured attestations, a coverage critic, and a report that refuses to publish over unsettled coverage. See [Running a security audit](docs/security-audit.md). |
| `/brainstorming`, `/specify`, `/clarify` | Idea exploration, WHAT/WHY requirements, and ambiguity resolution, without starting a full run. |
| `/spec-check` | Read-only audit of the implementation against each requirement. |
| `/lint-project` | Sets up and runs Loom's two-tier linter over a project, with baseline management and rule-family coverage checks ([ADR-0075](docs/adr/ADR-0075-every-rule-family-is-on-or-declined.md)). |
| `/retro [--wave N]` | Retrospective of one Wave, a whole run, or any session, inside or outside Loom. |

### Two-tier linter and edit-time feedback

After every edit, Loom runs immediate-tier regex rules (TypeScript, JavaScript, Java) **and** immediate-tier programmatic rules (import boundaries, purity, switch totality, copied blocks, wire values, unread failures, doc references), followed by advisory incremental `tsc` diagnostics for TypeScript files. The full tier runs every rule at every Task's stop and settlement, in the Change Gate, at the Wave Gate, and in `lint-project`, adding its own rules as listed in [Lint rules](lint-rules/README.md). Whole-project decay checks on baselines, exclusions and external doc names run only in `lint-project`. Both tiers fail closed.

### Dual-harness and multi-backend routing (Pi)

Claude Code and Pi execute the same TypeScript core. On Pi, operators can additionally:

- route models by kind of work (`explore`, `plan`, `implement`, `review`, `verify`) or per agent via `/backends` ([ADR-0191](docs/adr/ADR-0191-the-operator-chooses-backends-by-kind-of-work.md));
- configure ordered failover lists (`firstAvailable`) and served routing targets in `model-routing.json` ([ADR-0023](docs/adr/ADR-0023-pi-runs-local-only-and-releases-per-route.md), [ADR-0180](docs/adr/ADR-0180-a-routing-target-may-list-backends-to-try-in-order.md)), with model-scoped outage handling ([ADR-0211](docs/adr/ADR-0211-an-outage-may-be-of-one-model-and-the-launcher-keeps-them-all.md));
- run pure read-only subagents, reviewers, planners, interactive interviewers (`loom_interactive_subagent`), and worktree-isolated implementers on `claude` or `agy` CLI backends: pure read-only subagents use the program's own reading tools (confined to the repository for `claude`; for `agy`, a disposable worktree whose receipt hook must account for every call) and return `claude-result` or `agy-result`, while command-running workers, reviewers, planners, interviewers and implementers run through Loom's extension or hook, judged call by call ([ADR-0183](docs/adr/ADR-0183-agy-and-claude-run-read-only-subagents.md), [ADR-0184](docs/adr/ADR-0184-claude-runs-implementers.md), [ADR-0186](docs/adr/ADR-0186-agy-runs-implementers.md), [ADR-0192](docs/adr/ADR-0192-agy-and-claude-run-reviewers-and-agents-that-run-commands.md), [ADR-0196](docs/adr/ADR-0196-agy-and-claude-write-the-documents-of-planning.md), [ADR-0198](docs/adr/ADR-0198-agy-and-claude-interview-the-user.md));
- use emission tools on qualified routes for reviewers, refutation verifiers, and architecture judges ([ADR-0212](docs/adr/ADR-0212-refutation-verifiers-answer-through-the-emission-tool.md), [ADR-0213](docs/adr/ADR-0213-the-architecture-panels-judges-are-an-issued-program.md));
- compare acceptance, refusal, and critical-survival rates across models with `helper review-backends` ([ADR-0195](docs/adr/ADR-0195-a-run-records-which-model-answered.md)).

## What Loom does not claim

The [Feature & Guard Map](docs/feature-guard-map.md) §8 keeps the honest residuals; the short form:

- The **parent session is trusted** at the boundary that starts and stops a run — Loom hardens everything inside the run, not the harness around it.
- **Per-Task worktree isolation (`attemptWorktrees`) is opt-in per project manifest**; in a shared tree, Bash guards judge command text rather than an OS execution graph.
- **Report artifacts live in an agent-writable environment**: a runner's JUnit XML can be edited after the fact by anything the agent could reach; engine-run test evidence with Run Scopes closes this at the receipt for modern graphs, while legacy graphs keep the older agent-command residuals by design.
- **Coverage is only as good as the seeded cells** — a spec check or security audit proves what its trace or seed list names, nothing else.
- **Attribution has gaps in contended sessions**: evidence attributes by harness events, and two agents writing the same file in one window can blur it; Pi children run without a live Guarded Skill Machine phase gate.
- **I6 test-first proof reads logged facts and engine-run scope bytes** — in a graph without engine-run scopes any unlogged write is invisible to it, and even with them a write made and undone between runs is.

## Documentation

- [Documentation index](docs/README.md)
- [Workflows](docs/workflows.md): what each command does
- [Architecture](docs/architecture.md): layers, authority, persistence, guarantees and limits
- [Engine internals](docs/engine-internals.md): the stage-by-stage technical reference
- [Feature & Guard Map](docs/feature-guard-map.md): the mechanism-level map — every feature, guardrail and determinism device, and the verified residuals
- [Operations](docs/operations.md): status, protected state, operating states and recovery
- [Verification](docs/verification.md): the verification manifest, Change Gate, five stop checks, owner verification, the distill pass, Acceptance Contracts and skeletons
- [Standalone review](docs/standalone-review.md): Reviewer Protocol v6, read coverage, Fix Round convergence, Branch Review, lineage and remediation
- [Read-only helpers](docs/reference/helpers.md) and [Recovery operations](docs/reference/recovery.md)
- [Using Loom with Pi](docs/pi-usage.md) and [Pi adapter](docs/pi-adapter.md)
- [Using Loom with Antigravity CLI](docs/agy-usage.md)
- [Running a security audit](docs/security-audit.md)
- [Loom Agents](docs/agents.md)
- [Model profiles and calibration](docs/model-profiles-and-calibration.md)
- [Lint rules](lint-rules/README.md)
- [Guarded Skill Machines](machines/README.md)
- [Hooks](hooks/README.md)
- [Architecture Decision Records](docs/adr/README.md)

## Development

Use Node **22.23.2**, the Bun release pinned in the repository-root `.bun-version`, npm, Git, jq, Bash **4+** and GNU `timeout` (Linux), in a full-history checkout.

```bash
bun install --frozen-lockfile
(cd engine && bun install --frozen-lockfile)
npm run verify
```

`npm run verify` is the full gate: typecheck, then lint, then the whole test script (the Vitest suite and the smoke commands). CI runs it in parallel Verify Slices across Linux, macOS, and an informational Windows leg for pull requests, pushes to `main` and manual dispatch (`.github/workflows/ci.yml`), alongside the `change gate` workflow on every pull request (`.github/workflows/change-gate.yml`). Bare `bun test` invokes Bun's built-in runner, not this gate. Details, focused iteration and the repository map: [Development](docs/development.md#development-validation).

## License

Apache License 2.0. See [LICENSE](LICENSE).

These bundled parts are third-party work and stay under the MIT License:

- `references/security-lenses/` and `engine/tests/fixtures/security/upstream/`, from Cloudflare. See [ATTRIBUTION.md](references/security-lenses/ATTRIBUTION.md) and the [upstream license](engine/tests/fixtures/security/upstream/LICENSE).
- `skills/vercel-react-best-practices/`, from Vercel.
