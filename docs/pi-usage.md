# Using Loom with Pi

Loom ships as a native Pi package: its `package.json` exposes one extension (`pi/extension.ts`), the Loom skills and the command templates. It runs the same engine as on Claude Code; the extension supplies tool guards, lifecycle capture, resource rendering and child write grants. This document is for operators. How the adapter is built is in [Pi adapter](pi-adapter.md).

## What works on Pi

Through the shared engine:

- commands and Skills rendered from the active package;
- phase, Wave and Task guards, and protected state under `.pi/state`;
- implementation proof and test-result adaptation;
- immediate and full lint;
- registered standalone review, Refutation Panel, Wave Gate and remediation programs;
- exact model and Skill request policy;
- immutable Run Directories and exact-byte capture of Agent results;
- scoped phase and panel artifact writes, and Task-bound implementation writes;
- an emission tool for reviewers, refutation verifiers, and architecture judges on the qualified route ([Emission activation](#emission-activation-readiness-errors-and-retry-budget)).

Two limits: Pi children run without the live phase gate of a [Guarded Skill Machine](../machines/README.md#known-residual-limits), and an interactive phase Agent supports Pi's standard dialogs but not custom TUI components.

## Installation

### Local checkout

```bash
pi install /absolute/path/to/loom
cd /absolute/path/to/loom
bash scripts/sync-pi-agents.sh
```

A local package is referenced in place. After source changes, run `/reload`; after generated-Agent inputs change, run `scripts/sync-pi-agents.sh` and then `/reload`.

### Git or npm

```bash
pi install git:github.com/peterstorm/loom@<tag-or-commit>
# or
pi install npm:@peterstorm/loom@<version>
```

A Git ref is pinned on purpose. To adopt a newer Loom version, change the ref or reinstall with the desired ref, then `/reload`. Use an unpinned Git source only when you want `pi update` to follow the repository's default branch.

Run `scripts/sync-pi-agents.sh` from the installed package root, then `/reload`. Generated Agents are written to:

```text
${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/agents
```

Do not hand-edit them or copy raw source Agents there.

### The `subagent` launcher

Loom spawns its Agents through Pi's `subagent` tool, which a separately installed Pi extension provides. Loom does not install or upgrade that extension. Two things depend on it:

- **Any Loom spawn** needs a `subagent` extension that reads Agent definitions from the Pi agent directory.
- **An emission-enabled spawn** additionally needs the launcher to expose the `loom:subagent-launch:v2` port. Without it the parent refuses the spawn before dispatch; it does not degrade the request to an ordinary JSON-mode child.

The launcher must be installed under the same `PI_CODING_AGENT_DIR` as the parent session (`extensions/subagent/` below it). Restart Pi or reload its extensions after updating the launcher. Do not set `LOOM_EMISSION_BINDING` in the parent shell or add an emission descriptor to task text by hand: neither is issued request authority.

## Verify the active package

Pi derives the package's identity from the extension module's `import.meta.url`, never from the working directory or a Claude Code installation. The extension exports that root as both `CLAUDE_PLUGIN_ROOT` and `LOOM_PLUGIN_ROOT`; Loom commands, skills and subagents use these variables for package-relative files.

```bash
printf 'LOOM_PLUGIN_ROOT=%s\n' "$LOOM_PLUGIN_ROOT"
test -f "$LOOM_PLUGIN_ROOT/engine/src/cli.ts"
pi list
```

`PI_CODING_AGENT_DIR`, when set to a non-empty value, selects the Pi agent and resource base directory (a leading `~/` expands to the home directory, as in Pi). Otherwise Loom uses `~/.pi/agent`. `PI_CODING_AGENT` is Pi's process identity marker; Loom also treats an explicit `PI_CODING_AGENT_DIR` as Pi context when it selects state and rule paths.

Loom binds the loaded extension and every fresh CLI process to a content-addressed Runtime Revision. A mutating CLI command launched by a Pi process whose extension differs from the checkout is refused before any TaskGraph or Run Directory write; read-only status stays available. The fix is under [Runtime version skew](#runtime-version-skew--restart-required).

## Shared-resource rendering

Shared Markdown contains Claude Code's `${CLAUDE_PLUGIN_ROOT}` token, which Pi does not expand. At `resources_discover`:

1. `pi/extension.ts` derives the package root.
2. `pi/resources.ts` inventories commands, Skills, references and rules.
3. Root tokens are replaced with the active absolute package path.
4. Rendered bytes and inventory are published into a content-addressed cache below the Pi agent directory.
5. Reuse verifies every expected file and its bytes.
6. Corrupt cache entries are quarantined and rebuilt atomically.

Source resource trees must contain regular readable files, not symbolic links. A package root with characters that cannot be interpolated safely is rejected.

## Agent definitions and model routing

`scripts/sync-pi-agents.sh` renders each source Agent into a Pi definition with exact provider, model and thinking frontmatter, expanded package paths, inlined Skill content and an integrity stamp. Every Pi spawn byte-compares the selected user-level definition with a fresh render from the loaded package. Project-local Agent shadowing, a stale definition, an unresolved root token and a missing required Skill are all rejected. The policy behind the bindings is in [Model profiles and calibration](model-profiles-and-calibration.md).

Three routing facts matter to an operator:

- **Pi runs local models unless you route it elsewhere.** Every catalog profile lowers to the one local route the catalog names. The rules are in `model-routing.json` in the active agent directory, or else in `~/.pi/agent`; without either file there are none. A file that cannot be used, or a link to one that is gone, is an error. A `model-routing.json` rule may explicitly make children inherit the parent's model, or use a named target. Before a spawn batch is emitted, each route its children will launch on is probed; see [the route gate](#a-spawn-batch-is-refused-by-the-route-gate).
- **A target is exact or served.** An exact target names the model and its thinking level: `{"model": "desktop-vllm/<id>", "thinkingLevel": "high"}`. A served target names only the provider, `{"served": "desktop-vllm"}`, optionally with a `thinkingLevel`, and runs the one model that provider's server is serving now. Loom resolves it before launch, see [a served target cannot be resolved](#a-served-routing-target-cannot-be-resolved). Because the generated Agent definitions carry the routed binding, re-run `scripts/sync-pi-agents.sh` after the server switches models; until then the stale definitions are refused. Without a `thinkingLevel`, a served target's child runs at the parent thinking level its launcher supplies: the parent session's live level for an interactive phase Agent, and the Agent's own catalog thinking level for every headless spawn (the render, the spawn gate and spawn admission see only the parent's model, not its thinking level). Pin a `thinkingLevel` when the two must agree.
- **A target may list backends to try in order.** `{"firstAvailable": ["local", "parent"]}` launches on the first entry that is available: another target's name, or `parent` for the model your session runs on. A served provider is available while it serves the model; any other provider while Pi has a saved login for it. An entry is passed over while its provider or its model has a recorded outage, or while you have switched it off with `/backends`. When no entry is available the batch is refused, and the message gives each entry's reason. The generated Agent definitions keep the declared model under such a list, since its route changes; run `render-pi` again after you replace a `parent` or served rule with a list. A model name is cut at its first `/`, so an id may hold more, as OpenRouter's do. See [ADR-0180](adr/ADR-0180-a-routing-target-may-list-backends-to-try-in-order.md) and [ADR-0211](adr/ADR-0211-an-outage-may-be-of-one-model-and-the-launcher-keeps-them-all.md).
- **You can set other backends for a session, by kind of work.** The launcher's `/backends` command sets them for everything, for `explore`, `plan`, `implement`, `review` or `verify`, or for one Agent: `/backends only local`, `/backends review github-copilot/<model>:high`. The most specific row is tried first, then the ones below it, then the config's list, unless a row is an `only`. Loom routes by the same choice, so a batch is gated and admitted on the route the child takes. The kind of an Agent is the `work` line of its generated definition. Without a choice the config alone decides. The `work` line makes every definition rendered before it stale: run `scripts/sync-pi-agents.sh` after the update, and update Loom before the launcher. A choice does not help while a rule's single served target is down and its definition was rendered for another model: that definition is refused first, as [below](#a-served-routing-target-cannot-be-resolved). See [ADR-0191](adr/ADR-0191-the-operator-chooses-backends-by-kind-of-work.md).
- **`agy` and `claude` can run children that only read.** A target such as `{"model": "claude/claude-opus-5-6", "thinkingLevel": "high"}` or `{"model": "agy/<model id>", "thinkingLevel": "high"}` runs the child on that program, with the login you gave it in a terminal. It takes an Agent whose tools are all `read`, `grep`, `find` or `ls`, and the issued requests of `review-verifier-agent` and `security-verifier-agent`. Reviewers, Agents that also run commands, implementers and the planning Agents that write a document go there as well, as said below. Any other child is passed over them in a list, and refused where a rule names only one of them. See [a CLI backend is passed over](#a-cli-backend-is-passed-over) and [ADR-0183](adr/ADR-0183-agy-and-claude-run-read-only-subagents.md).
- **Both also run implementers, in an attempt's own worktree.** When the project turns `attemptWorktrees` on, a route to `claude/…` or `agy/…` takes Loom's implementation Agents too. Loom's extension judges each of its tool calls as it judges a Pi child's, records the same evidence and settles the Task the same way. The write grant is spent when the run starts, so a run that fails goes to no other backend: its retry chooses one anew. It reads the whole project and writes only its worktree. It needs `bun` on `PATH`, and is passed over without it. See [ADR-0184](adr/ADR-0184-claude-runs-implementers.md) and, for what differs in `agy`, [ADR-0186](adr/ADR-0186-agy-runs-implementers.md).
- **Both also run reviewers, and Agents that run commands to read.** An Agent whose tools are `read`, `grep`, `find`, `ls` and `bash`, such as `scout`, and an issued request of a reviewer or the spec check run there with each call judged by Loom's extension, in the folder where a Pi child would work. The transcript proves what a reviewer read: only what the program showed its model counts. When the program fails before the Agent has run a command, the task goes to the next backend. It needs `bun` on `PATH`. See [ADR-0192](adr/ADR-0192-agy-and-claude-run-reviewers-and-agents-that-run-commands.md).
- **Both also write planning documents.** `brainstorm-agent`, `arch-designer-agent`, `plan-alignment-agent` and the four that interview you run there with the write grant a Pi child would get: they write below the folder of their document and nowhere else, `.claude/specs` included. As for an implementer, a run that fails goes to no other backend. An interview shows its questions in Pi's own dialogs, and you may take as long as you like to answer. See [ADR-0196](adr/ADR-0196-agy-and-claude-write-the-documents-of-planning.md) and [ADR-0198](adr/ADR-0198-agy-and-claude-interview-the-user.md).
- **You can see which model did a review, and whose reviews hold up.** Each run records the model that answered, also after a fallback. `helper orchestration inspect` shows it per slot, and [`helper review-backends`](reference/helpers.md#which-model-reviews-best) compares the models. See [ADR-0195](adr/ADR-0195-a-run-records-which-model-answered.md).
- **Routing off the qualified route turns emission off; it is not a mismatch.** The emission tools are qualified on one route. When a routing rule launches a reviewer, a refutation verifier, or an architecture judge elsewhere (for example `{"when":{"parentClass":"local"},"use":{"kind":"parent"}}`, inheriting a stronger parent model), the render and the spawn admission decide the same thing from the same observation: the task carries no `LOOM_EMISSION_DESCRIPTOR` and the child returns its payload as final-message JSON. Spawn admission records that decision with the child's correlator, and capture reads it back rather than resolving the route again, so a model switch, an edited `model-routing.json` or a served provider going down between spawn and result cannot change what capture expects. Routing that resolves back onto the qualified route keeps the tool. A rule may narrow its `parentClass` by `agent`, `profile` or `workload`; every spawned Agent's workload is `subagent`.
- **The parent model is the session's live model, not the one Pi exported at start.** Loom projects the live model into `PI_PROVIDER` and `PI_MODEL` at `session_start`, before each `tool_call` guard and before subagent-result capture. If a spawn's render and admission ever disagree about the child route, look here first: a hand-edited `PI_MODEL`, a nested Pi process or an adapter that sets the pair itself reintroduces the split.

## Pi write grants

Pi children are separate processes, so Claude Code's active-subagent write exemption cannot be reused.

Before spawn, the parent mints a one-time cryptographic grant and injects its token into only that child's task. The token is stored on disk only as a SHA-256 digest.

Two grant shapes exist:

- **Task-bound implementation grant.** Bound to Agent, Task id, repository cwd, TaskGraph and session; valid for the implementation session.
- **Scoped artifact grant.** For writer roles only. Each writer role has fixed role roots (below); prompt authority may only narrow `.claude/specs`/`.claude/plans` roots to the spec, plan or panel-run directories it names. A prompt path outside the role's roots (plan-alignment reading the plan) is dropped, never granted. Roots a prompt path cannot name (the lint-rule dirs) are granted whole. The direct-edit guard confines a scoped grant holder's Edit/Write/MultiEdit to targets strictly below a granted dir, in the same core decision that places the write. A target it cannot canonicalise (a symlink loop, a dangling symlink) is refused, and so is every guarded write when the grant recorded no authorizing cwd or the tool's cwd is not that cwd.

Read-only roles (reviewers, verifier, judge, decompose and spec-check) receive no grant even if their prompts mention writable-looking paths.

Claude Code applies the same writer-role policy without a grant. `block-direct-edits` admits an Edit/Write/MultiEdit from a writer role only when the calling subagent (PreToolUse `agent_id`) is on the session's active roster with that role and the symlink-resolved target lies strictly inside the role's root under the project directory (`CLAUDE_PROJECT_DIR`):

| Role | Roots |
|---|---|
| brainstorm, specify, clarify, plan-alignment | `.claude/specs/` |
| architecture | `.claude/plans/`, `.claude/specs/`, `.claude/linter/rules/`, `.pi/linter/rules/` (plan, spec tree and panel-run dirs, checkable-invariant lint rules) |
| arch-interviewer, arch-designer | `.claude/specs/` |

These are the role roots both harnesses share; Claude Code applies them whole, with no prompt refinement. The main agent and read-only roles stay blocked even while a writer is active.

On both harnesses, role roots and grant scopes govern only writes into the Orchestrated Repository, the repository that owns the live TaskGraph. A write whose every symlink-resolved target lies outside that repository's root is not the direct-edit guard's concern and passes: a scratch file, another worktree, a sibling directory. Loom's protected directories are the exception. The subagent directory (`LOOM_SUBAGENT_DIR`) and the machine-definitions directory (`LOOM_MACHINES_DIR`) stay guarded wherever they lie, so a parent cannot forge evidence or rewrite the gate there, and a scoped grant's scope still confines writes into them. On Pi the repository comes from the graph of the session's directory and from the graph named by the session's `.task_graph` pointer; an unreadable pointer keeps every target guarded ([ADR-0046](adr/ADR-0046-the-direct-edit-guard-protects-only-the-orchestrated-repository.md)). `artifactWriterRole` in `engine/src/core/artifact-write-scope.ts` classifies writer roles once for both harnesses.

In a project whose Verification Manifest turns `attemptWorktrees` on ([ADR-0167](adr/ADR-0167-each-task-attempt-works-in-its-own-worktree.md)), Loom makes and prepares a worktree at `.pi/worktrees/agent-*` for each implementation item before the spawn, and starts the child there. Any `cwd` the item declared is replaced. The child's Edit/Write/MultiEdit outside its worktree is refused, its Bash commands run in a sandbox where the main tree is read-only (bubblewrap on Linux, Seatbelt on macOS; without one the spawn says so on stderr), and its declared files reach the main tree only when the Task settles as implemented. A batch refused after that point leaves no worktree behind.

Outside orchestration (no active TaskGraph for the session) no role receives a grant, implementation agents included. Direct edits are ungated when no TaskGraph exists, so a grant there would authorize nothing that is forbidden, while its Task id binding would refuse a spawn that has no Task id to give. This is what makes a Loom agent usable ad hoc on Pi, matching Claude Code, whose hook shims exit before any gate when no TaskGraph is present.

The child consumes the token before its first model turn. Replay, a wrong Agent, Task or cwd, expiration, a rejected spawn and shutdown all fail closed. Parent tool completion and rollback revoke outstanding grants. A fixed 24-hour ceiling only bounds a grant abandoned by a parent crash; it is not the normal lifetime.

## Registered orchestration capture

A registered `spawn-batch` request carries the complete request authority, and its issued text carries `LOOM_REQUEST_ID` and the Context Packet digest and path. Before dispatch, the extension binds Pi's native tool-call and item identity to that request. On result, it publishes the exact final bytes into the reserved immutable transcript slot and resumes the program from those bytes.

Under a Pi parent the façade prints each review request's `task` as its marker ([format and rule](../commands/review-pr.md#4-execute-returned-actions)), not as its text. Spawn the request's `authority.role` with that one line as the whole task, unchanged. Here a Wave reviewer's marker goes in Pi's own call:

<!-- wire-example: none — Pi's own subagent tool arguments, which Pi parses, not a Loom wire shape; the marker inside is checked by tests/docs/protocol-spawn-text.test.ts -->
```json
{"tasks": [{"agent": "code-reviewer", "task": "LOOM_REVIEW_REQUEST: wave-request:d6df9cf34bd0aebea5c42db4b430eb0c:1"}], "agentScope": "user"}
```

Before any spawn gate runs, the extension replaces each marker with the text the engine issued for that request, recomposed from the run, so the child receives exactly the issued text and every gate judges it ([ADR-0119](adr/ADR-0119-an-issued-request-is-spawned-once-and-may-travel-as-its-marker.md)). A marker the extension cannot expand refuses the whole call with its reason: a malformed marker, an id no run bound to this session issued, an id several bound runs issued, a run that cannot be read or whose text cannot be recomposed, a request that already has a live, captured or rejected attempt, a spawn under another role than the request's, or two items naming one request. A spec-check or security-verifier retry is printed in full, because its text cannot be recomposed at the spawn; pass that text as the whole task, unchanged.

Pi's subagent tool accepts at most eight items per call. Every engine-issued batch printed under Pi carries `spawnWidth: 8` and `spawnChunks`, its request ids in ordered chunks of at most eight (ADR-0156). Send each chunk as one call, in order; requests must not be changed, dropped or duplicated, and resume only after every chunk completes.

## Stop checks in a child

From Pi 0.87.0 a child with a write grant checks itself before it ends, as an agent on Claude Code does. A failing stop check, or a phase document the later phase refuses, keeps it working, at most as often as there. See [Stop checks of a Pi child](verification.md#stop-checks-of-a-pi-child).

This also holds for a child that runs on `claude`. A child on `agy` cannot be kept working, because `agy` asks nobody before it ends.

On an older Pi, and on `agy`, the child ends unchecked. The parent then runs the checks and reports them, and its note says that the child left no word that it checked itself. For a phase agent it says so only beside a refusal.

A launcher that returns a child's last text must not look for it before a hold. Pi's JSON and RPC output shows a hold as an `entry_appended` event whose entry has the `customType` `loom-stop-check`, not as a `message_end`. The stream of a child on `claude` has no such event. There a hold is a `user` message whose text begins with `Stop hook feedback`.

## Interactive phase Agents

`specify-agent`, `clarify-agent`, `architecture-agent` and `arch-interviewer-agent` ask the user questions. Run them with `loom_interactive_subagent`, which keeps the child Agent alive and shows its `AskUserQuestion` dialogs in the parent Pi TUI. A route to `claude` or `agy` holds here too, and its questions look the same. The normal `subagent` tool is headless and refuses these four roles; every other role stays on `subagent`. `/loom` routes them for you. Design: [Interactive phase transport](pi-adapter.md#interactive-phase-transport).

## Emission activation, readiness errors and retry budget

Emission activates only when all of the following hold: the issued request names a producer kind the Agent Catalog authorizes for that Agent, the request's Pi binding is the exact qualified route, [the `subagent` launcher](#the-subagent-launcher) exposes the `loom:subagent-launch:v2` port under the same `PI_CODING_AGENT_DIR` as the parent, and the child passes its readiness barrier. Provider capability flags are operator configuration on the provider side; Loom contributes documentation only and never configures a provider. Which route is qualified, and what requalifies it: [Model profiles and calibration](model-profiles-and-calibration.md#emission-routes-and-qualification).

A readiness refusal names its actual cause, and the remediation follows the cause:

| Refusal | Actual cause | Remediation |
|---|---|---|
| `readiness-command-absent` | the child did not register the readiness command | `/reload` the loom extension |
| `malformed-readiness` | the readiness payload does not match the bound readiness contract | `/reload` the extension |
| `unexpected-version` | the child carries a schema version other than the issued one | `/reload` so the child carries the issued frozen schema version |
| `schema-digest-mismatch` | the child registered schema bytes other than the issued frozen bytes | `/reload` so the child registers the issued frozen schema bytes |
| `revision-mismatch` | the child loads a different Loom revision | `/reload` so the child loads the issued revision |
| `unexpected-kind` | the child is provisioned for another producer kind | verify the issued producer kind against the child's spawn configuration |
| `tool-name-mismatch` | the child registered a tool name other than the issued emission tool | verify the child extension registers the exact issued tool name |
| `tool-inactive` | the emission tool is missing from the child spawn's `--tools` allowlist | include the tool in the spawn allowlist |
| `wrong-request` | the observed child holds another request's readiness | spawn a fresh child provisioned for this request |
| `child-unreachable` | the pi runtime or extension wiring cannot reach the child | verify the pi runtime and extension wiring, then respawn |
| `startup-unavailable` | child provisioning or extension startup refused | correct the provisioning or startup refusal, then respawn |
| `readiness-timeout` | the child did not report readiness within the bounded window | inspect the child extension startup, then respawn within the bounded readiness window |
| `route-bind-refused` | the provider/model the gate must bind before prompting is misconfigured | verify the provider/model configuration |
| `cancelled` | startup was cancelled | none — the child was released without prompting |

`/reload` is the remediation for **stale Loom resources**: an outdated extension, revision or schema registration. It is not a universal cure. A provider that rejects or ignores the frozen tool schema, a missing or outdated launcher port, and an unqualified route are configuration problems that only requalification or launcher installation fix. No amount of reloading turns an extraction-only route into an emission route.

Emission and extraction rejection share the engine's one request-slot attempt budget: a semantic rejection at attempt 1 permits one fresh attempt-2 spawn, and an attempt-2 failure is terminal. There is no same-spawn correction protocol. Agents are instructed to call the emission tool once and, after one refusal, to finish with the final-message fallback. That message is then the answer, and no attempt is spent. Pi's own in-child validation-retry loop (it re-prompts the model after a tool-argument validation failure, about two extra requests) sits outside that accounting, and calibration counts it in the emission arm's latency budget. One observability limit: the harness exposes parsed tool arguments, not the original generated JSON bytes, so duplicate-key behaviour is never reported as measured.

## Troubleshooting

### `CLAUDE_PLUGIN_ROOT` is unset where a command needs it

The extension sets `CLAUDE_PLUGIN_ROOT` and `LOOM_PLUGIN_ROOT` for Pi subprocesses; if they are missing, the Loom extension is not loaded for this process. Use `LOOM_PLUGIN_ROOT` for diagnostics where the command accepts it. An unresolved Claude Code token in a rendered Pi prompt is a packaging bug.

### Command uses the wrong checkout

```bash
printf '%s\n' "$LOOM_PLUGIN_ROOT"
pi list
```

Project package scope wins over a global entry for the same package identity. Remove or disable the unintended package and `/reload`.

### Agent definitions are stale

```bash
"$LOOM_PLUGIN_ROOT/scripts/sync-pi-agents.sh"
```

Then `/reload`. Make sure you are writing to the `PI_CODING_AGENT_DIR` the active Pi process uses.

### Resource materialization fails

Check that `commands/`, `skills/`, `references/` and `rules/` contain only regular readable files and that the Pi agent directory is writable. Loom rejects symlinked source files and corrupt cache reuse.

### A writer is blocked

Read the diagnostic:

- no grant for a reviewer/judge/verifier is expected;
- no grant for anyone outside orchestration is expected;
- a scoped writer can write only derived artifact roots;
- an implementation grant must match its Task and repository;
- state/evidence paths remain guarded regardless of grant.

Never broaden the grant manually.

### An emission-enabled spawn is refused before dispatch

[The `subagent` launcher](#the-subagent-launcher) under the active `PI_CODING_AGENT_DIR` is missing its `loom:subagent-launch:v2` port, or the installed copy predates it. Install or update the launcher, restart Pi or reload its extensions, and confirm the active agent directory carries it.

### A spawn batch is refused by the route gate

Before a Pi parent emits a spawn batch, each distinct route its children will launch on must answer `GET {baseUrl}/models`, where `baseUrl` comes from Pi's `models.json` in the active agent directory. The launch route is the Agent's catalog binding after the `model-routing.json` rules for the observed parent. The gate picks no other route: only a `firstAvailable` list does, before it. This probe reads only `baseUrl` and never resolves or sends credentials; Pi authenticates the inference itself. (The one request that carries a credential is a [served target's](#a-served-routing-target-cannot-be-resolved) model listing.)

A diagnostic beginning `refusing to spawn:` names every route that cannot run, and ends with one remedy per cause. Nothing was published, so after the fix `resume` re-emits the same batch.

| Route is | Means | Do |
| --- | --- | --- |
| `unreachable` | `GET {baseUrl}/models` was refused, timed out, answered a non-auth error status, or listed models without this one | bring the model server up (or load the model), then resume |
| `unverified` (only under `LOOM_ROUTE_GATE=strict`) | the route answered 401/403 or a 2xx without an OpenAI-style model list, or it is a provider Pi is signed in to and has no list, so the served model is unconfirmed | make the route list its models without credentials, or unset `LOOM_ROUTE_GATE`, then resume |
| `unconfigured` | Pi's `models.json` declares no `baseUrl` for the provider, and Pi has no saved login for it — often a `model-routing.json` rule naming an undeclared provider | declare the provider, sign in to it, or route the child elsewhere, then resume |
| `retired` | a stored request records a Pi binding its profile no longer issues (an earlier local model, or a cloud route issued before local-only routing, ADR-0023), or a profile the catalog no longer carries; the diagnostic names the recorded binding and what the profile issues now | start a fresh run; resume can never recover it |

`LOOM_ROUTE_GATE` is read once per spawn batch from the Pi parent's environment. Unset (or `admit-unverified`) admits an unverified route and reports it on stderr as a `loom-route-unverified` event and in the emitted action's `unverifiedRoutes`; `strict` refuses it — choose it when an authenticating gateway can answer while the model server behind it is down. Any other value refuses the batch rather than falling back to the default.

The stderr event is one JSON line, `{"event":"loom-route-unverified","route":…,"url":…,"cause":"auth-refused"|"unreadable-listing","status":…}`, and the action carries `unverifiedRoutes: [{"route":…,"url":…,"cause":…,"status":…}]`. For a provider Pi is signed in to, both hold only the `route` and `"cause":"signed-in"`. A batch whose every route listed its model carries no `unverifiedRoutes` field.

In Pi's own screen, what Loom writes to stderr goes to `~/.pi/agent/loom-stderr.log` instead (or to Pi's agent directory, where that is set), and the footer names the log ([ADR-0231](adr/ADR-0231-stderr-stays-off-the-screen-that-pi-draws.md)).

A `retired` refusal reads `route <provider/model> (recorded under profile '<profile>') is retired: the request records <recorded binding>, and profile '<profile>' now issues <current binding>`, or ends `and the catalog no longer carries profile '<profile>'`. It is refused without a probe, because a child launches on its profile's current binding and no route change can make the recorded one runnable.

A diagnostic beginning `cannot check Pi route reachability:` means the gate could not read its inputs: fix the named `model-routing.json`, `models.json` or `LOOM_ROUTE_GATE` value, then resume. A diagnostic beginning `Pi orchestration spawn request N:` means a stored request authority no longer parses, so its route cannot be known. The gate applies to every Pi parent (`PI_CODING_AGENT=true`), whether or not the batch announces a session id.

### A CLI backend is passed over

`/backends` and the refusal give the reason.

| Reason says | Do |
| --- | --- |
| `is not installed or not signed in` | run `agy` or `claude` once in a terminal and sign in. `AGY_BIN` and `CLAUDE_BIN` name a program that is not on `PATH` |
| `writes code, which claude does only in an attempt's own worktree`, or the same of `agy` | turn `attemptWorktrees` on in the project's verification manifest, or use a Pi model |
| `needs bun, and there is none in PATH`, or the same of `node` | install it, or start Pi with it on `PATH` |
| `agy would also run your own global customizations` | remove or unlink the global MCP configurations or symlinks it names (`~/.gemini/config/mcp_config.json`, a global plugin's `mcp_config.json`, or a symlinked plugin entry), or use another backend. MCP-free global plugins, hooks, rules, skills, agents, workflows, `AGENTS.md` and `GEMINI.md` may stay |
| `whether agy can run here could not be checked` | the reason names the global MCP config, `plugins.json` manifest (malformed, cyclic, relative-path, missing-inherit, or oversize), or directory that could not be inspected; fix or make it readable |
| `could not start` | a judged `claude` or `agy` ended before it worked; that run's error says why, often a model name your plan does not have |
| `asks the user questions, and only loom_interactive_subagent can put them to the user` | start that Agent with `loom_interactive_subagent`, as `/loom` does |
| `asks the user questions but may run no commands` | give the Agent's definition `bash` again, or use a Pi model |
| `holds no permission of a Loom run to write one` | start that Agent through Loom, which gives its task the permission |
| `must also prove what it read or wrote`, `may use …, and only a Loom Agent that is given a permission writes on this backend` | nothing: that child needs a Pi model |
| `usage limit reached`, `rate limited`, `server unavailable`, `login refused`, `not answering` | wait for the time it names, or `/backends reset` to try it now |
| `80% of the week used, the rest is kept for you` | set `PI_CLAUDE_WEEKLY_SHARE` (1 to 100) before you start Pi, to let subagents use another share of the Claude plan, and run `/backends reset` |
| `Loom, which runs it, is not loaded` | load the Loom package in this Pi session |
| `the routing config names no such backend` | `/backends` chose a name that is no target of `model-routing.json`, or that is a list; choose one it shows |

`agy` also fails a child that only reads outside a Git repository; in a list the task then goes past every model of `agy`. A child that only reads, and one that writes a document without `bash`, needs `node` in an absolute folder of `PATH`. On macOS it may keep its login in the keychain, where Loom does not look: it then counts as not signed in.

### A served routing target cannot be resolved

A served target (`{"served": "<provider>"}`) runs whichever single model the provider serves. For each provider a rule that can match the parent serves, Loom reads the provider's `baseUrl` and declared `models` from Pi's `models.json` in the active agent directory, picks the key Pi would send, and requests `GET {baseUrl}/models` with it as `Authorization: Bearer`.

The key is the one Pi sends to a custom provider. A credential Pi's `auth.json` (beside `models.json`) stores for the provider wins: an `api_key` entry's `key`, whose `$NAME` lookups read the entry's own `env` before the environment. A stored credential without a key (an `oauth` login, or an `api_key` entry with no `key`) means no key at all; Pi never falls back to `models.json` once a credential is stored, and neither does Loom. With nothing stored, the key is the provider's `models.json` `apiKey`. Either value follows Pi's grammar: a value starting with `!` is a shell command whose trimmed stdout is the key; otherwise `$NAME` and `${NAME}` read environment variables (an unset or empty one leaves the key unresolved), `$$` and `$!` are a literal `$` and `!`, and anything else is literal. Loom models custom providers only; a served provider is one you declared in `models.json`.

This listing is the only request on which Loom sends a credential, and it is guarded:

- a key that no HTTP header can carry (a line break, a control character, a character outside Latin-1) is refused before any request, because the HTTP client's error would quote it;
- the request follows no redirect, so the key reaches only the configured `baseUrl`;
- every text that comes back is scrubbed of the key before Loom decides anything: a refusal, and each model id the server lists (a server may echo the bearer token as an id; such an id then matches nothing in the catalog, so the target stays unresolved);
- a malformed `models.json` or `auth.json` is reported by file name only, because a JSON parser's error quotes the text around the fault. Like Pi's session runtime, Loom reads only the `auth.json` entry for the provider it probes: a malformed entry for another provider does not stop it. An entry for this provider that Pi does not accept, an `auth.json` that is not JSON, or one that is not an object keyed by provider leaves the target unresolved rather than guessing the key.

The key never appears on a command line, in a log, a diagnostic, an event or a record.

There is no fallback. When a rule that applies to a launch selects a served target whose model cannot be known, the render, the spawn and the interactive launch all refuse, with `routing rule <i> selects target "<name>", served by provider '<provider>', whose model is unknown: <reason>`. The spawn gate prefixes it with `refusing to spawn:` and ends with `Nothing was spawned.`

| Reason says | Do |
| --- | --- |
| `declares no baseUrl for provider` | declare the provider in `models.json`, or route the child to an exact model |
| `neither Pi's auth.json nor its models.json holds a key for provider` | add the provider's `apiKey`, or store one with `/login` |
| `stores an oauth credential … that holds no key` or `stores an api_key credential … that holds no key` | store the key with `/login`, or remove the `auth.json` entry so the `models.json` `apiKey` applies |
| `… names unset environment variable(s) …` | set them in the environment Pi and Loom run in, or in the `auth.json` entry's `env` |
| `the key command in … failed or printed nothing` | fix the command (its output is never shown) |
| `… resolves to a value an HTTP header cannot carry` | make the key one line of printable characters |
| `cannot parse …/auth.json` or `invalid …/auth.json` | fix the named file; the diagnostic names the provider entry, never a value |
| `refused the key Loom resolved for provider … (HTTP 401/403)` | fix the key |
| `cannot reach provider …`, `answered HTTP <status>` | bring the server up; a redirect is refused too, so point `baseUrl` at the server itself |
| `answered HTTP <status> without an OpenAI-style model list` | the server must list its models at `GET {baseUrl}/models` |
| `lists <n> models …; a served target needs exactly one` | serve one model, or route the child to an exact model |
| `serves '<id>', which Pi's models.json does not declare` | add the model to the provider's `models` |

A process reuses a provider's listing for 30 seconds (per URL and key), and a key command's output for the same window (a failing command runs again at once), so the readers of one launch agree without each probing and a long-lived Pi session sees a model switch within 30 seconds. After a switch, re-sync the generated Agent definitions; until then they are refused as stale.

### A child fails the emission readiness barrier

Read the refusal code in the spawn diagnostic and follow the remediation table in [Emission activation, readiness errors and retry budget](#emission-activation-readiness-errors-and-retry-budget). Stale-Loom causes (`readiness-command-absent`, `malformed-readiness`, `unexpected-version`, `schema-digest-mismatch`, `revision-mismatch`) resolve with `/reload`; everything else is a spawn-configuration, launcher or provider problem that reloading will not fix. A provider schema rejection is a route-qualification problem, never a stale-resource problem.

### Interactive phase Agent is refused by `subagent`

This is intentional transport routing, not missing UI support. Re-run `specify-agent`, `clarify-agent`, `architecture-agent` or `arch-interviewer-agent` with `loom_interactive_subagent`. If that tool is absent, reload the active Loom package.

### `Unknown agent: "code-implementer-agent"`

Confirm that a `subagent` extension is enabled ([the `subagent` launcher](#the-subagent-launcher)) and that the Pi agent directory's `agents/` holds the rendered Loom definitions (run `scripts/sync-pi-agents.sh`), then run `/reload`.

### `FATAL: active Loom package is incomplete`

Loom's Pi extension is not loaded, or the package root it resolved is incomplete. Confirm `pi list` includes the Loom package and restart or reload Pi.

### Tasks update twice or state transitions behave unexpectedly

Remove any legacy `loom-bridge` extension from the loaded package set (it no longer ships in the package; an old cached copy is the only source). The native Loom extension is the only state adapter that should process `subagent` results.

### Runtime version skew / restart required

A diagnostic beginning `Loom runtime version skew detected` means the checkout changed after Pi loaded the extension. The TaskGraph is not corrupt, and the refused CLI command performed no mutation.

Run:

```text
/reload
```

If reload is unavailable or fails, fully exit and restart Pi, preserving the session. Then retry the exact idempotent orchestration command. Do not remove newly valid fields, edit the TaskGraph, or recreate a Run Directory.

A subagent result beginning `Loom refused N of M children of this batch before launch: checkout moved` is the same skew, caught while a batch was in flight. Loom refuses every child that has not started yet, rather than starting it on another engine than its batch was admitted under. Those children stay retriable. Run `/reload`, then run the `adopt-engine-revision` command the message names if the TaskGraph is pinned, then dispatch the refused children again ([ADR-0121](adr/ADR-0121-a-pi-batch-dispatches-only-at-its-admission-revision.md)).

### State or Wave operation is blocked

Use canonical status and resume the registered program:

```bash
bun --cwd=/ "$LOOM_PLUGIN_ROOT/engine/src/cli.ts" helper orchestration status
```

Do not edit `.pi/state/active_task_graph.json` or Run Directory evidence.

## Further reading

- [Pi adapter](pi-adapter.md), for contributors
- [Model profiles and calibration](model-profiles-and-calibration.md)
- [Architecture](architecture.md)
- [Workflows](workflows.md)
- [Operations](operations.md)
