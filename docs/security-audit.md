# Running a security audit

`security-audit` is a registered Loom program (ADR-0066), not a prompt. It
enumerates what it will cover, records what it proved, and reports the
difference. This is the operator's page: how to start a run, what the run
directory holds, what each operation refuses, and what to do with the result.

For the method — enumerating units, lenses, sandbox evidence, the finding
trichotomy — read `skills/security-audit/SKILL.md`. For why the program is code
rather than prose, read [Guarantees and honest limits](architecture.md#guarantees-and-honest-limits) and ADR-0066.
`/security-audit` (`commands/security-audit.md`) starts the same workflow and
adds the parent session's duties. The operations table below is the only one,
and a test binds it to the traits table the engine routes on.

## Before you start

**The CLI path.** Commands on this page are written
`bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper …`, where `LOOM_DIR` is the Loom
plugin root (`LOOM_DIR="${CLAUDE_PLUGIN_ROOT}"`, as `commands/loom.md` resolves
it; [Operations](operations.md) says how to set it in your own shell). The
lines the engine prints for the next step (`assign`, `nonce`, `status` and
`disposition` each print one) need no substitution: they name the running
package's `cli.ts`, the sandbox script and the lens files by absolute path,
each as one shell-quoted word, so they run as printed from the audited
repository or anywhere else.

**A `confirmed` finding needs Linux.** A claim is published as `confirmed` only
when a hunter demonstrated it in the bounded [sandbox](#the-sandbox), and the
sandbox runs under `unshare`. On a host without `unshare` — macOS has none —
the sandbox refuses to start, no receipt exists, and every claim stays
`needs_validation`. Coverage accounting, leads and the report work everywhere;
demonstrated findings do not.

## Start here

<!-- wire-example: security-audit-start -->
```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper security-audit start --out ../audit-run-1 --repo . --profile standard --budget 24 <<'JSON'
{ "units": [
    { "refs": { "surface": "http-ingress", "boundary": "api-edge",
                "subsystem": "auth", "attack_class": "injection" },
      "starting_paths": ["src/api/login.ts"],
      "ordinary_attack_class_block": "ATTACK-CLASSES.md#injection",
      "selected_companion_blocks": ["WEB-PROTOCOL-AND-AUTH.md#browser-session-attack-classes"] } ],
  "signals": { "languages": ["ts"], "manifests": ["package.json"], "servesHttp": true,
               "rendersClientSide": false, "drivesModelsOrTools": false, "usesQueuesOrRpc": false,
               "isolatesTenants": false, "deploysInfrastructure": false, "hasNativeMemory": false,
               "hasAppOrLocalIpc": false, "hasReleasePipelines": false,
               "hasSharedResourcePressure": false } }
JSON
```

Answer every signal ([ADR-0203](adr/ADR-0203-security-ledger-entries-name-only-what-exists.md)).
A signal left out is refused by name, never read as `false`: each one decides
which lenses are selected. The attack class and every block must be ones the
vendored lenses define, and a refusal lists what the field takes. One refusal
names every defect of the signals and of the units.

Keep `--out` **outside** the audited repository. A bounded local check runs in
`<run-dir>/agents/<owner-id>/scratch`, the sandbox refuses a scratch inside its
target, and `nonce` refuses to bind a run the sandbox would refuse — a run
directory inside the repository can only ever hold source checks.

`start` writes the run directory and prints the lens selection it chose. The
seed list is the enumeration: one entry per `(surface, boundary, subsystem,
attack_class[, lifecycle])` cell. A cell seeded twice is refused — duplicate
seeds mean the enumerator produced the same unit twice, which is worth seeing.
`start` records the units it is given; choosing them is the parent's work, and
the skill's "Enumerating units" section says how.

The selection lists each lens by its absolute path in the Loom plugin
(`<plugin>/references/security-lenses/<LENS>.md`), and `lenses.json` keeps the
same text under `rendered`. The lenses live in the plugin, not in the audited
repository, so hand a hunter those paths as printed.

`--source <sha>` pins the revision; without it the run reads `git rev-parse
HEAD` through the one Git seam and records whether the worktree was dirty. A
dirty worktree is recorded, never hidden: a run over uncommitted bytes must say
so in its report.

### The run directory

| File | Written by | Holds |
|---|---|---|
| `run.json` | `start`, `publish` | frozen revision, scope, profile, budget, run status |
| `ledger.json` | `start`, `assign`, `submit`, `defer`, `merge-critic` | the coverage ledger: one unit per cell, with owners, evidence and dispositions |
| `critic.json` | `merge-critic`, `waive-critic` | the coverage critic's last answer with the units it named and the hunts it judged, or the waiver that stands in for one with the units named by the answer it replaced; absent until then |
| `lenses.json` | `start` | the selection, with each lens's score and reasons |
| `findings.json` | `submit` | candidate findings as filed (the trichotomy records) |
| `verdicts.json` | `verify --from` | a CACHE of imported ballots, each bound to the verifier spawn that cast it; re-proven against its run and capture attestation before every adjudication |
| `verification-runs/` | `start` (the root), `helper orchestration start security-verification` (each run) | the `security-verification` runs that issue verifier spawns and publish their bound ballots |
| `security-findings.json` | `publish` | the adjudicated records that leave the run |
| `disposition.json` | `disposition` | one decision per published record, for `/review-and-fix` |
| `standalone-disposition.json` | `disposition` | the exact start input the handoff command loads |
| `disposition-runs/` | `helper orchestration start standalone-disposition` | the remediation run the handoff command names |
| `REPORT.md`, `FINDINGS-DETAIL.md`, `NEEDS-VALIDATION.md` | `publish` | prose derived from the records |
| `agents/<owner-id>/{scratch,artifacts}/` | the hunter | its sandbox scratch and receipt artifacts — the only part a subagent may write |

Every read is parsed by the module that owns the document, so a hand-edited or
half-written file stops the next operation with a named violation instead of
flowing into a report. Writes go through no-follow primitives: a symlinked run
file is refused rather than followed. The `--out` directory's *parent* is the
run base and is resolved to its real path once, the way every Loom run base is,
so a base behind a system symlink works (macOS spells its temp root
`/var/folders/…`, and `/var` → `/private/var`); the run directory itself and
everything below it stay no-follow, so a symlinked run directory or a symlink
planted inside it is still refused. The run is reported and registered under
that one canonical path, whichever alias `--out` used. Every entry above except `agents/` is an
**authority entry** (`engine/src/core/audit-run-authority.ts` owns the names for
the CLI and the subagent guard alike), so a subagent cannot write it — see
[The subagent authority guard](#the-subagent-authority-guard).

## Operations

This is the authoritative operations table. Every operation takes `--out
<run-dir>`.

| Operation | Input | Refuses when |
|---|---|---|
| `start` | stdin (`units`, `signals`, optional `scope`) | a run already exists, or a `critic.json` lies in the directory without one (unless `--force`), a seed is malformed or duplicated, a seed's attack class or block is none a vendored lens defines, a seed excludes a block it is also hunted under, `scope.kind` is not `tree` or `diff`, a signal is missing, unknown or mistyped, the budget cannot seat the first wave |
| `assign` | flags `--unit --agent [--wave]` | the run is published, the unit is not `planned`, the Agent Catalog cannot place `--agent` |
| `nonce` | flags `--artifact` | the path is not `agents/<owner-id>/artifacts/<file>`, no `in_progress` unit is owned by that owner, an archived attempt already cited the artifact, the run directory lies inside the target |
| `submit` | stdin (`security-hunter-result`: `units`, optional `findings`) | the run is published, the envelope is not `{schemaVersion: 1, kind: "security-hunter-result"}` or carries an unknown key, a unit is not the named owner's or not the current wave, a check is malformed, a `local` check names no receipt or a receipt that does not prove a bounded run, a filed fingerprint the run already holds arrives with different content, a unit cites a fingerprint the run does not hold, a filed record belongs to no unit (see [Filing](#filing)) |
| `defer` | flags `--cause <token> --reason <text> [--unit]` | the run is published, the cause is not one of the closed tokens, the reason is missing, the unit is not `planned` (or, named by `--unit`, a deferred unit that recorded no cause or a `not_applicable` unit no critic confirmed) |
| `critic-brief` | flags | the run is published |
| `merge-critic` | stdin (critic result) | the run is published, `brief` is not the id `critic-brief` prints for the hunts the run holds now, `stop` is missing or does not match the units named (see [Critic merge](#critic-merge)), a proposal is malformed or names a class or block no vendored lens defines, a proposal excludes its own ordinary block, a `confirmedExclusions` entry is not a `not_applicable` unit, a reassigned unit has no evidence to archive (`reassign-unit-has-no-evidence`; a `not_applicable` unit needs none), a reassignment of a hunted unit carries no reason of its own (`missing-reassignment-reason`), a `reassignmentReasons` entry is blank or names a unit `reassignIds` does not list, a resolution would leave a unit without the facts its status requires, a resolution names a lead the engine cannot place (`unplaceable-resolution`) |
| `waive-critic` | flags `--cause <token> --reason <text>` | the run is published, the cause is not one of the closed tokens, the reason is missing or blank, the `critic.json` it would replace does not parse |
| `verify` | flags (`--from <verification-run>`) | stdin ballots; the run is published; the verification run is not a `security-verification` run under this audit, is unfinished, was issued against an older ledger or findings, or its `result.json` differs from the replay of its captured evidence |
| `findings` | flags `[--json]` | the ledger or records do not parse |
| `publish` | flags | any publication blocker (see below), a published run whose records no longer meet today's rules |
| `disposition` | flags | nothing has been published yet |
| `status` | flags `[--json]` | the run does not parse |

`status`, `findings`, `nonce` and `critic-brief` are read-only: they write
nothing — they do not even create the `--out` directory — and stay available
while the Pi runtime is skewed; every other operation proves the runtime first. `verify` only records
ballots (`critical` or `advisory`); the decision they make — `confirmed`,
`needs_validation` or `rejected` — is taken by one adjudication at `findings`
and `publish`.

Every **writing** operation also registers the run directory with the subagent
guard's registry — `start` after its fresh documents land, every other writer
before it writes — and is refused when it cannot (see
[the run registry](#the-subagent-authority-guard)).

## Verification

A `confirmed` claim publishes only on a ballot cast by an **issued** verifier
spawn on a profile that did not hunt, and **natively captured by the harness**
(ADR-0067, amended). There is no way to hand `verify` ballots on stdin, and no
CLI path writes into a verifier slot: `helper orchestration submit` and
`correlate` refuse every `security-verification` request. A ballot exists only
as the harness-captured output of a `security-verifier-agent` spawn of a
`security-verification` run; its agent and profile are read from the request the
engine minted, never from the payload.

**The data path carries the proof.** When the harness captures a verifier's
transcript (Claude Code's SubagentStop hook; the Pi extension's request-bound
capture), the capturing process also writes a **capture attestation** —
`{program, runId, runDirectory (realpath), requestId, slotId, attempt, role,
harness, nativeId, digest, byteLength}` — into a store under the protected
subagent directory (`security-capture-attestations/`, one immutable entry per
attempt, exclusive publish, no-follow, never swept). A ballot's
`binding.captureDigest` must equal its request's attested digest, and the
transcript in the run must still hash to it.

1. **Let the wave's hunt settle first.** A verification run is issued against
   the digests of `ledger.json` and `findings.json` as they stand. Any later
   `assign`, `submit` or `defer`, or a `merge-critic` that changes a unit, moves
   them, and `verify --from` then refuses the run as stale (`waive-critic` moves
   neither); `status` names a NEW run (the run name binds
   both digests). Start verification once no hunter of the wave is in flight
   and the coverage critic's answer is merged (`commands/security-audit.md`
   says when the parent spawns it), and import before the next ledger change.
2. **`status` prints the start command.** When confirmed claims await a bound
   ballot, `status` (and `status --json`, field `verification`) prints the exact
   `bun --cwd=/ '<plugin>/engine/src/cli.ts' helper orchestration start security-verification --runs-root
   '<run-dir>/verification-runs' --run 'run.verify-w<wave>-g<generation>-<id>'`
   command with its input on a here-document, and the import command; every
   path, the CLI's included, is absolute and one shell-quoted word. Run them
   as printed. Claims are grouped into
   briefs of at most four; each brief is one verifier request on the
   `refutation` profile. When the current generation of a claim set is blocked
   or unimportable (a refused retry, a capture without its attestation),
   `status` names the next generation — up to 16 — and says why it retired
   each earlier one: the prose prints one `verification run <run> is retired:
   <reason>` line per dead run (it cannot be opened, its evidence cannot be
   read — possibly transient —, it is blocked, or its result is unimportable)
   before the start command, and `status --json` carries the same list as
   `verification.retiredRuns` (`[{ "run", "reason" }]`, empty when no run is
   retired). Read it before spending verifier spawns on a new generation.
3. **Spawn the verifiers it issues.** The start returns a spawn batch; dispatch
   each request as
   [`/review-pr` step 4](../commands/review-pr.md#4-execute-returned-actions)
   says: its printed `task` passed whole, never retyped. A verifier retry is
   printed in full even under Claude Code or Pi, because its diagnostic cannot
   be re-read at the spawn. The harness captures each verifier's
   final message into its slot and attests it. A malformed answer gets one
   retry, told why; a refused retry blocks the run. `helper orchestration
   resume` drives the run to `done`, publishing `result.json`. Start and resume
   also re-register the audit with the subagent guard's registry.
4. **Import it.** The import command `status` printed,
   `bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper security-audit verify --out <run-dir> --from <verification-run>`,
   authenticates the run (registered, under this audit,
   issued against the current ledger and findings), requires `result.json` to
   be byte-identical to the replay of its captured evidence, and requires every
   ballot to match its capture attestation — a transcript with no attestation is
   refused as "not natively captured". It then appends the bound ballots to
   `verdicts.json`. Re-importing the same run adds nothing; a fingerprint that
   already carries another verification run's ballot is refused (one
   fingerprint, one verification run).
5. **`verdicts.json` is a cache.** `findings`, `status` and `publish` re-prove
   every cached ballot before counting it: its run must be a registered
   `security-verification` run of this audit, its evidence must replay to a
   result holding exactly the cached ballots (the replay checks the audit's
   identity, not its current digests, so later waves do not unprove earlier
   ballots), and every ballot must match its attestation. A ballot that fails is
   not counted and its run is a named publication blocker; a ballot written
   into `verdicts.json` by hand never reaches a report.

## The subagent authority guard

Hunters have Bash, so the commands that could inject authority are fenced off
from every subagent (ADR-0067 D6): Claude Code's `guard-subagent-authority`
PreToolUse hook on `Bash`, and its Pi `tool_call` twin. The caller signal is the
harness's own — Claude Code sets `agent_id` only on a subagent's call; on Pi
every child agent carries an explicit environment marker (`LOOM_PI_SUBAGENT=1`
on the extension's own `--mode rpc` children; `LOOM_PI_PARENT_PID` naming the
launching session process on every process it spawns) — so the parent session
is never affected, and a headless parent (`pi --mode json -p --no-session`
started without the marker) is a parent. The `LOOM_PI_PARENT_PID` path rests on
the installed subagent launcher copying the parent's environment into each
child; a launcher that drops it yields an unmarked child, which is a parent and
runs ungated. The extension cannot decide the role from launch flags, but it
writes a one-time stderr notice when it loads in a process launched like a
headless child (`--mode json|rpc`, `--no-session`) that carries no marker.

The authority guard and the rules gate read the same marker with opposite safe
directions. For **authority**, any marked process — explicit, inherited or
malformed — is a subagent, because refusing authority writes is safe. For the
**rules gate**, exemption is the unsafe direction, so only a provable child
agent is exempt: `LOOM_PI_SUBAGENT=1`, or a headless launch (`json`, `rpc` or
`print` mode) whose inherited `LOOM_PI_PARENT_PID` names another process. An
interactive `pi` that merely inherited the marker (for example one started from
a Loom Pi session's shell) and any malformed marker stay gated, and an
interactive process the authority guard treats as a subagent gets a stderr
notice naming why and which policy applies.

- **Helper operations.** A subagent may run only the read-only operations:
  `security-audit nonce|critic-brief|status|findings` and the read-only `orchestration`
  projections. The split is derived from the operation tables' `subagent`
  trait (`read-only` vs `parent-only`, declared beside `runtimeSkew` but a
  separate fact), so every writing operation (`start`, `assign`, `submit`, `defer`,
  `merge-critic`, `waive-critic`, `verify`, `publish`, `disposition`; `orchestration start`,
  `resume`, `submit`, `correlate`, `decide`, `abandon`, …) is refused, as is an
  operation the guard cannot name statically. `helper revise-contract` is
  refused whole, as `parent-only-helper`: it changes what every Task is measured
  against ([ADR-0215](adr/ADR-0215-a-contract-revision-can-apply-the-patch-it-records.md)).
- **Harness entrypoints.** A Loom hook route and a nested harness (`claude`,
  `pi`, `npx`/`bunx`/`pnpm dlx` of either) are refused. The route is judged, not
  the command that carries it: a hook type followed by one of its routes
  (`subagent-stop dispatch`, from `KNOWN_HANDLERS`) is refused in any command
  that does more than read, and so is a first word for the Loom CLI that is
  known only at runtime (`bun --cwd=/ …/engine/src/cli.ts "$1"`), in a script as on a
  typed line. That covers `hooks/scripts/*.sh`, run or sourced, and the smoke
  scripts that drive hook routes: `scripts/smoke-panel-mode.sh`,
  `artifacts/tests/integration-hooks.sh` and
  `artifacts/tests/smoke-deterministic-core.sh` are the parent session's or CI's
  to run, not a subagent's. The Loom CLI is `loom`, or a file that the
  command calls cli.ts, cli.js or cli.mjs and whose path ends in
  `engine/src/cli.ts`, as written or where its link leads, unless the
  `engine/package.json` there names another package. The directory it is run in
  counts as part of the path (`cd`, `env -C`, a runner's `--cwd`, `-C`, `--dir`
  or `--prefix`), and a path known only in part is judged by the end that can be
  read: `cd "$ROOT/engine" && bun src/cli.ts "$1"` is refused, `cd "$ROOT" && bun
  src/cli.ts "$1"` is not. A variable that the line gives a value and may bind
  again counts as known only in part. Another project's CLI may be given a first word known
  only at runtime (`node dist/cli.js "$FILE"`, a package manager's shim); a hook
  type, or words that may spell a `helper` operation, are refused there too.
  `echo`, `grep`, a commit message or a test filter that mentions a route stays
  allowed. A parent-only helper operation is refused the same way, whatever
  command carries it.
- **Authority paths.** A write or redirection onto a registered run's authority
  entries, onto the run directory itself or an ancestor of it, or into a
  protected directory (the subagent directory, which holds the run registry and
  the capture attestation store; the machine definitions; and the shell state
  Claude Code carries between Bash calls: `shell-snapshots` and
  `session-env` under `CLAUDE_CONFIG_DIR` or `~/.claude`) is refused. Each path
  is also judged in its canonical spelling (the realpath of its deepest existing
  ancestor), and each run is registered under both its spelled and real path,
  so `/tmp` ↔ `/private/tmp` and a symlinked `--out` are covered. Reads, copying
  authority *out*, and writes under `agents/<owner-id>/{scratch,artifacts}`
  stay allowed, as does `scripts/security-sandbox.sh`. The run's entry names
  have one owner, `core/audit-run-authority.ts`.
- **Where a segment runs, and what reads** (ADR-0067 note K). A relative path is
  judged in the directories its own segment may run in: `cd X && cmd .` judges
  `.` in X alone, while `cd X; cmd .` and `cd X || cmd .` also judge the
  starting directory. A `cd` in a pipeline or behind `&` moves nothing, a bare
  relative target is also searched along `CDPATH`, and a line holding compound
  syntax (`(…)`, `{ …; }`, a loop, `!`), a line that may turn on lastpipe or
  physical `cd`, or a move the guard cannot place (`popd`, `cd -`, `cd -P`,
  `cd "$D"`, a `CDPATH` or `HOME` the line may set) is judged in every directory
  the line may reach; `pushd -n X` stays put but adds X for a later `popd`.
  A bare assignment of an inert name (`T=$CLAUDE_JOB_DIR/tmp`, read only as a
  plain `$T`) names a path without writing above it, and a `for NAME in WORDS`
  header binds NAME to each word the same way (ADR-0113); every other assignment —
  `export T=/tmp`, a name the shell reads itself (`HOME`, `CDPATH`, `IFS`, …), a
  name read in a way the guard does not follow — is judged as a write over what
  it names. A substitution's output bound to an inert name (`T=$(cmd)`, `for o in
  $(seq …)`) is judged where the name is read, as the substitution written there
  would be, so a paging loop over a read-only script reads. A variable the line binds, or the shell inherits from the
  environment the guard observes, is judged with its value in place
  (`T=/tmp; rm -rf $T/claude-subagents` is refused, and so is `rm -rf $X` with
  `X` exported to a run directory); `$PWD` is every directory the segment may
  run in (ADR-0067 note L). An inherited variable no line on the way rebinds
  holds its one observed value, so `cd $E` is placed. A segment that runs one of
  Loom's read-only scripts (`scripts/read-context-packet.ts`,
  `read-context-section.ts`, `ledger-epoch.ts`) by a path holding a `/` reads,
  whatever paths it names; its redirects are still judged. On a line that may
  rebind a command name (`hash`, `alias`, a function) no head is trusted as
  read-only. A `git` invocation that writes nothing outside the repository's
  `.git` (`git -C <checkout> fetch`, `git log`, `git diff -- machines/x`; no
  `-c`, and no option that writes a file or runs a command, hidden ones
  included: `--output`, `--ext-diff`, grep's `-O`, `--upload-pack` and
  ls-remote's `--exec`) reads too; `checkout`, `clean` and the other writing
  subcommands do not. So do the read-only `gh`, filter and `awk` forms the state
  guard admits (an awk program with no `>`, lone `|`, `@` or `system`; ADR-0113),
  `pgrep` and `pidof`, a command behind a reserved word (`do bun <reader> …`),
  and a `gh` body given as a quoted `cat` heredoc word, which the classifiers
  read as the static text it is unless it starts with `-`.
- **The run registry.** Every writing `helper security-audit` operation — and
  the `security-verification` program's `start` and `resume` — registers its run
  in `<subagent dir>/security-audit-runs/`. Registration is idempotent and never
  swept, so a registry wiped mid-audit is rebuilt by the next write; a write
  whose run cannot be registered is refused. At 4096 live entries the registrar
  prunes entries whose directory is gone, and the reader fails closed only while
  still over the cap. An unreadable registry refuses every authority-named path.
- **Normalisations.** Escaped command words (`\loom`), wrappers (`time`,
  `command`, `builtin`, `nice`, `nohup`, `timeout`, `stdbuf`, `setsid`, `env`,
  `sudo`, …), `coproc` and `!`; programs a shell is fed through a pipe, a
  here-string, an input redirect, a script file argument, `source`/`.` or an
  executed `./x.sh` (read at decision time, bounded, regular files only, in
  every directory the feeding segment may run in — the Pi import gate below
  reads them in the same places);
  `find -exec` and `xargs`; and interpreter code (`python -c`, `node -e/-p`,
  `bun -e`, `perl -e`, `ruby -e`, awk, code fed through a pipe, here-string or
  input redirect, and a here-document the interpreter reads as its program,
  `python3 - <<'EOF'`), judged as code and never as shell lines: refused when it
  invokes a writing helper operation or a hook route, imports an engine
  authority module, or names an authority path (ADR-0147).
- **What the shell globs.** A whole word is a pattern that reaches every
  directory it may match: its view, a fused redirect target, a `NAME=` value
  (globbed where the name is read unquoted), and each part an unquoted
  metacharacter cuts off (`(rm -rf /tm*)`). Text inside a word — a `--flag=`
  value, a fused short option, a piece of a quoted script, a token of code — is
  not globbed by the shell, but a program may expand it (`watch`, `flock -c`):
  there a pattern is matched at or inside an authority root and
  never reaches an ancestor of one. So a Javadoc `/**` in a `sed` script or a
  `[^}]*` regex in `perl -ne` code names no directory, while
  `watch "rm -rf /tmp/claude-sub*"` is refused. The argument of a call known to
  expand patterns (`glob.glob("/tm*")`, `Path("/").rglob`, `globSync`,
  `Dir[…]`, Perl's `<…>`: `core/code-pattern-expanders.ts`) reaches every
  directory it may match, as a whole word does. A redirect fused to the word
  before it (`echo hi>f`) is a write. A bracket expression is matched as bash
  matches it: a reversed range such as `[t-r]` is empty (ADR-0147).

A refused subagent is told to return its result to the parent session, which
runs every write. The guard is **defence in depth, not the proof**: it reads
shell strings, and it does not see a command or helper name the shell builds
from pieces, none of which it would refuse by itself, a variable
whose value it cannot see (built at runtime, set by a shell profile, or
inherited with a value that does not splice) holding an authority path,
interpreter code built at runtime, a pattern that matches only an ancestor of
an authority root and that a program hands to a shell (`watch "rm -rf /tm*"`)
or that code expands in a way the guard does not read
(`glob.glob("/" + "t*")`), or a script whose text is runtime-built.
`engine/tests/core/subagent-authority.test.ts` pins an example of most of these
as a known gap. A command of which the guard cannot tell every word, such as one
with a very large brace expansion, is refused (ADR-0179). What `printf` and `echo` print for a shell is read with its escapes
decoded. On a line that also runs a shell or an interpreter, what is printed,
a here-document and a here-string are judged even where no known route leads
to it, and beside a shell the value of a variable too (ADR-0179). That net is
not whole: other kinds of text pass it, and so does any text beside a program
it does not know. The guard also trusts that the harness gives the agent's
shell the environment it gives the hook. State an earlier Bash call leaves
behind (`HOME`, `CDPATH`, `IFS`, an alias or a function) reaches a later call
only through the protected shell state or the user's own profile. None of
these gaps can produce an *attested*
capture: the capturing harness writes a capture attestation into
`<subagent dir>/security-capture-attestations/` (one immutable entry per
verifier attempt, never swept), `verify --from` requires it for every ballot,
and `findings`/`status`/`publish` re-prove every ballot `verdicts.json` caches.

This section is the one statement of the ADR-0067 guard and import-gate
contract. `docs/operations.md` and `docs/architecture.md`
(`architecture.md#guarantees-and-honest-limits`) point here and repeat only the
invariant they rely on; an amendment edits this section.

**Pi's import gate.** On Pi, the parent's `helper security-audit verify --from
<run>` is checked before it runs, by the same proof `verify --from` itself runs
(`proveVerificationSource`): `result.json` replayed byte for byte from the run's
evidence and every ballot matched to its persisted capture attestation. The
persisted attestation is the one authority on both harnesses — the extension
keeps no in-process witness of verification runs — so a restart or another
session never strands a correctly captured run, and the gate and the CLI cannot
disagree about one. The gate reads the import's `--out` and `--from`
statically: spell `--out` as the absolute run directory and `--from` as the run
name (as `status` prints them); a value the shell completes at runtime, or an
import fed to a shell through a script, pipe or here-string, is blocked.

### Owners

`assign --agent` names a **catalog agent** (`security-hunter-agent`), not an
attempt. The ledger mints the unit's owner id from it: the bare catalog name for
the unit's first attempt, `<agent>--<n>` (`security-hunter-agent--2`) once a
critic reassignment has archived an earlier one. `assign` prints the minted id:

```
assigned <coverage-id> to owner <owner-id> at wave <n>
nonce: bun --cwd=/ '<plugin>/engine/src/cli.ts' helper security-audit nonce --out '<run-dir>' --artifact agents/<owner-id>/artifacts/<file>
```

The hunter settles under exactly that id — `agentId` and every check's
`agent_id` in its `submit` payload, and its scratch and artifact paths
(`agents/<owner-id>/scratch`, `agents/<owner-id>/artifacts/...`). Freshness
after reassignment holds by construction, and the catalog agent the owner id
carries is what `publish` reads to learn which model profile hunted.

### Filing

`submit` reads the hunter's own envelope,
`{ "schemaVersion": 1, "kind": "security-hunter-result", "units": [...], "findings": [...] }`
— not a reviewer payload. `units` is required; `findings` is optional.

Units and findings are checked against each other in both directions before
anything is written, and one refusal lists every mismatch (ADR-0203):

- each entry of a unit's `fingerprints` must be a record in this submit's
  `findings` or one the run already holds;
- each filed `confirmed` or `needs_validation` record must be in the
  `fingerprints` of a unit in this submit, or of one that cited it earlier. So a
  submit with no units is refused, unless a unit already cites its records;
- a filed `rejected` record needs at least one unit result beside it. A `covered`
  unit cites nothing, so the engine cannot tie the two more closely.

A record the run already holds verbatim is
kept once, so a retried submit converges. A fingerprint the run already holds
with **different** content is refused, naming every such fingerprint, before
anything is written: omit it, or re-file it byte-identical — verification
adjudicates the record the run already holds.

A filing of a defect the run already holds under another fingerprint (same
sink, same root cause) is absorbed into the held record, and `submit` says so:
`absorbed <fingerprint>: same sink and root cause as <kept>, which the run
keeps in its place`. The unit that cited it is stored citing the kept record.
Check the claim against that record.

### Critic merge

`merge-critic` reads the critic's document alone, or wrapped as
`{ "critic": …, "reassignmentReasons": { "<coverage-id>": "<why>" }, "priorLeadOwners": { "<lead>": "<coverage-id>" } }`.
The critic's own keys are closed, so only the wrapper can carry the two maps.
Every hunted unit in `reassignIds` needs its reason, which is archived with the
attempt. A reason that would be recorded nowhere is refused: a blank one, or one
for a unit `reassignIds` does not list. Every entry of `resolvedPriorLeads` must be an entry of a unit's `unresolved`
list, verbatim, and `priorLeadOwners` names the coverage id of that unit.

`brief` is required, and must be the id of the brief the critic was spawned with
(ADR-0218). `critic-brief` prints that brief: the run, the hunts to judge and the
id. The id changes when a hunt settles, is sent back or changes its evidence, so an
answer to an older brief is refused and nothing is recorded. An `assign` or a
`defer` does not change it.

`stop` is required, and must match the units the critic names (ADR-0218). `true`
says no work remains, so `missingUnits` and `reassignIds` are empty. `false` says
work remains, so at least one of them names it. Any other combination is refused.

The answer is recorded in `critic.json` with the hunts it judged: those of its
brief. The ledger is written after it. If that write fails, the refusal says that
the answer is recorded and that the same `merge-critic` must be run again. `status`
prints what the answer is worth now on its `critic:` line, and as `critic` in `--json`:

| `critic.kind` | When | Effect on the run |
|---|---|---|
| `never-merged` | no answer was merged | blocks `publish` |
| `outdated` | a hunt settled after the last answer | blocks `publish` |
| `work-open` | the last answer named work, and a unit it named is not `deferred` with a cause | blocks `publish` |
| `work-deferred` | the last answer named work, and every unit it named is `deferred` with a cause | the run is `incomplete` |
| `no-work-remains` | the last answer named none, and judged every hunt | the run is `complete`, or `incomplete` when a unit is `deferred` |
| `waived` | `waive-critic` was run | always `incomplete` |

When no critic will judge the coverage, `waive-critic --cause <token> --reason
<text>` records why. The cause is one of the [Budget](#budget) tokens, and the
report prints the waiver with its reason. A waiver that replaces an answer that
named work keeps the units it named, and its output, `status` and the report say so.
A critic's answer merged later replaces the waiver.

A critic can propose a cell the ledger already holds. The merge adds no unit then,
and the cell stays open as named work. When that unit is neither `planned` nor
`deferred` there is nothing to hunt or defer, so only a new critic's answer or
`waive-critic` clears it.

A proposed unit enters as `planned` at the wave merged (`--wave`, default the
run's latest), unless its cell is already in the ledger. A hunted unit that is
reassigned archives its attempt, returns to `planned` one wave on, and its next
`assign` mints a fresh owner id. A `not_applicable` unit has no attempt, so it is
planned at the wave merged, like a proposed one. A `blocked` unit keeps the ledger unsettled until a
critic reassigns it: `defer` does not accept one.

A `not_applicable` unit was never hunted, and only its seeder says it does not
apply. It keeps the ledger unsettled until one of three things happens
(ADR-0203):

- the critic lists it in `confirmedExclusions`, and the unit records the wave as
  `exclusion_confirmed_wave`;
- the critic lists it in `reassignIds`, and it becomes `planned`. There is no
  attempt to archive, so its reason is optional;
- `defer --unit <id>` records it as a gap, when no budget is left for a critic.

In the last two cases the unit keeps a `former_exclusion`: the seeder's reasons
(`seeder_reasons`), the wave whose critic had confirmed them if one had
(`confirmed_wave`), and the reason given for the reassignment if there was one
(`critic_reason`). It stays on the unit through every later hunt and deferral.

A ledger written before ADR-0203 has no confirmations, so an open run needs one
of the three for each such unit. Its older attack classes and blocks still read.

### Receipt nonces

A hunter cannot compute the nonce its receipt is bound to. The parent runs

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper security-audit nonce --out ../audit-run-1 --artifact agents/<owner-id>/artifacts/<file>
```

and hands the output to the hunter: the nonce, and the exact sandbox command —
the script's absolute path, target, the owner's scratch, every limit,
`--nonce`, and the redirect into that artifact — with nothing left to fill in
but the command under test. The local
check then cites exactly `agents/<owner-id>/artifacts/<file>` as its
`artifact`.

## Publication blockers

`publish` refuses instead of publishing a smaller truth than the run covered:

- a `confirmed` claim with **no verification ballot**;
- a `confirmed` claim verified only on the **hunt profile** (a ballot from the
  profile that found the bug verifies nothing — INV-S3);
- a ledger with `planned`, `in_progress` or `blocked` units;
- a ledger with a `not_applicable` unit no critic confirmed, each one named;
- a ledger with a `deferred` unit that names no cause, each one named
  ([Budget](#budget));
- a coverage critic that never answered, whose last answer is older than a hunt,
  or that named work which is not all `deferred` ([Critic merge](#critic-merge)).
  The blocker names both ways on: `merge-critic` and `waive-critic`.

`status` lists the same blockers, so a run it calls ready is one `publish` accepts.

Other `deferred`, `out_of_scope` and confirmed `not_applicable` units do not block: the
report lists each under "Units without a hunt result", with its reason.
Every unit settled and none deferred, under a critic whose current answer is that no
work remains, is what earns the word "complete"; `coverageSettled` (no unit silent)
is what allows the report at all.

A **published** run is closed, so it has no blockers. `status` and `findings`
report the status `publish` committed. If today's rules would have held the run
back, they state why as a fact: in the prose, and as `publicationDisclosures`
beside an empty `publicationBlockers` in `--json`. Publishing such a run again is
refused, and the way forward is a new run (`start --force`).

## Budget

Budgets are counted **agent invocations**, and critics and validation are
reserved *before* hunters. `deep` reserves two verifier calls per expected
candidate; `quick` reserves one critic and no clean-critique pass. A budget that
cannot fund reconnaissance, the critic and one validation call is refused at
`start` with the upstream reason token.

The engine checks the budget once, at `start`. It does not count spawns
afterwards: the parent session keeps the count and stops assigning hunters
before it spends the critic and validation reserve.

Budget exhaustion is not cleanliness: an unreached unit becomes `deferred` with
its cause and reason, and the run reports `incomplete`. `defer` takes the cause
as `--cause`, one of the closed upstream tokens (`critic_budget_exhausted`,
`validation_budget_exhausted`, and the two `start` refusal tokens), and the
prose as `--reason`; the unit records both (`deferral_cause`, `unresolved`).
The run reports the waiver's cause when its critic was waived, else the first
deferred unit's, never an inferred one (ADR-0131, ADR-0218). A ledger written before causes were typed still loads: a unit whose
reason is itself a token reports that token. A deferred unit that names no
cause leaves the run's reason unknown, so `publish` refuses, naming each such
unit, until `defer --unit <id> --cause <token> --reason <text>` records one;
`status` shows such a run `incomplete` with no reason, and blocked, meanwhile. `start` refuses
a seed that is wholly settled or deferred when one of its `deferred` units names
no cause: seed it with the token among its `unresolved` facts.
Two runs are comparable only when their profiles and budgets are.

## Profiles and lens breadth

The profile also caps how many **lens documents** one run holds in context:
`quick` 2, `standard` 4, `deep` 8 in total. `ATTACK-CLASSES.md` is always one of
them — it occupies context like any other — so a profile leaves room for 1, 3 or
7 companion lenses (`selectSecurityLenses`). A lens trimmed by the cap is listed in `excluded` with its
rank, so a missing lens is a visible choice rather than a silent omission. If a
defect sits in a trimmed lens, run again with a wider profile — or add its
coverage cell, which is the cheaper fix.

## Handoff to remediation

The audit never patches. `disposition` derives one decision per **published**
record:

| Record | Decision |
|---|---|
| `confirmed` | `accepted` |
| `needs_validation` | `deferred` (the blocking fact is named) |
| `rejected` | `dismissed` |

`REPORT.md` renders the same decision set from the same function, so the prose
and `disposition.json` cannot disagree. The handoff input (`standalone-disposition.json`) declares a first
Fix Round with a `null` instruction on every entry, since the trichotomy, not the
operator, decides each one ([ADR-0160](adr/ADR-0160-the-disposition-records-its-fix-round.md)). `/review-and-fix` reads the set under
`standalone-disposition`; remediation, tests and the verified Git index are its
job, not the audit's.

## Calibration

`engine/tests/fixtures/security/calibration/` is a small application with one
planted defect per attack class, each marked on a known line and described in
`DEFECTS.json`. `engine/tests/security/security-calibration.test.ts` holds the
program to three claims: the markers are where the file says, the enumeration
selects the lens and seeds a unit for every defect, and a recorded run publishes
each defect exactly once with complete coverage. Change a lens rule, the seeding
rules or the report derivation and that test tells you whether the audit still
reaches what it used to reach.

## What the report means

Read `REPORT.md` top-down:

1. **Security posture** — counts per verdict and coverage unit totals.
2. **Confirmed findings** — severity, boundary, the observed result. Each has a
   demonstrated impact; the overall severity may not exceed it.
3. **Needs validation** — leads with **no severity at all**, each naming the one
   fact that would settle it and a plan that does not touch a live target.
4. **Coverage** — the status table, what the coverage critic last answered or why
   it was waived, and under "Units without a hunt result" every
   deferred, out-of-scope or not-applicable unit with its reason. A deferred one
   that a critic had sent back says how many earlier attempts hunted it. A
   not-applicable one says which wave's critic confirmed it.
5. **Disposition handoff** — the decision counts and the command that loads them.

A rejected claim stays in the record (with its refutation) so a later run must
bring changed evidence rather than rediscover it.

## The sandbox

`scripts/security-sandbox.sh` is the only way a hunter demonstrates a result.

**Platform.** The sandbox needs Linux `unshare` (user, mount, network and pid
namespaces). On a host without it — macOS, for one — the script prints
`security-sandbox: unshare is unavailable, so no bounded execution can be
claimed` on stderr and exits 126 before it creates anything. Nothing reaches
stdout, so the artifact holds no receipt, and `submit` refuses a `local` check
that cites it. The hunter's rule is then to file the claim as
`needs_validation` naming the missing capability, and a verifier demotes a
`confirmed` claim that has no receipt. So on such a host no finding is
published as `confirmed`.

**Where the script is.** `scripts/security-sandbox.sh`, in the Loom plugin.
`nonce` prints the command with the script's absolute path, so it runs as
printed from the audited repository, which is a hunter's working directory.
The engine recognises the script by file name under any path prefix.

**What it enforces.** The script
runs one command under `unshare` with only loopback networking, the target
bind-remounted read-only, `ulimit` CPU, address-space, process and file-size
limits, and a wall clock. The child's environment is emptied and repopulated
with exactly `PATH HOME TMPDIR LANG TERM` (`HOME` and `TMPDIR` point at the
scratch), and its descriptors likewise: stdin is the null device and every
descriptor the caller held above stderr is closed before the command starts, so
an open file or pipe the caller inherited (a CI runner's control pipe, say)
cannot be written through past the read-only mounts. The last stdout line is the receipt, and a `local` check counts as
observed only when its receipt says:

- the command exited zero and every ulimit was really applied;
- `targetReadOnly` — **observed**, like home: the inner shell reports the
  target closed only after a write to it failed, and stops before the command
  when the remount fails or silently misses. A missing facts line reads as open;
- `homeReadOnly` — **observed**, not inferred. Home is closed first, so binds of
  a target or scratch that live inside it land on top of a read-only home; then
  a write to home must actually fail. An unknown home, or a remount that
  silently missed, reads as open, and the receipt does not count;
- the measured scratch footprint is within `--scratch-mb`. That is a **post-run**
  footprint check: nothing caps the scratch while the command runs.

`readOnlyRoot` and `unremountedMounts` are recorded residual exposure, not
gates: a user namespace cannot remount a superblock it does not own, so gating
on them would refuse every run. They are reported rather than claimed closed.

`loopbackUp` is **recorded, not gated**: whether `ip link set lo up` succeeded
inside the network namespace, observed before the command starts. No external
network exists either way, so a dead loopback leaves the isolation intact and
the run can still count — but a command that probes a local service then fails
for a reason the receipt names, instead of reading as a healthy run. The ledger
epoch view prints it on the SandboxRun detail line (`network namespace,
loopback up yes|no; …`).

Every enforcement fact comes from one line the sandbox's inner shell prints
before the command starts:

```
LOOM-SANDBOX-LIMITS target_ro=<0|1> root_ro=<0|1> home_ro=<0|1> cpu=<0|1> mem=<0|1> procs=<0|1> files=<0|1> lo=<0|1> unremounted=<n>
```

`lo=` is the loopback fact (`loopbackUp`); the others map to `targetReadOnly`,
`readOnlyRoot`, `homeReadOnly`, the four `enforced` limits and
`unremountedMounts`. A missing or malformed line reads every fact as `0` —
nothing enforced, nothing closed, loopback down — so a sandbox that died early
never reads as bounded. That shell is PID 1 of the sandbox's pid namespace,
so it points its own stdout and stderr at `/dev/null` right after printing the
line: once the command runs, no process inside the sandbox holds the stream the
facts are read from, and a write to `/proc/1/fd/1` cannot append a forged line.
The script also reads the **first** facts line, the only one that can predate
the command.

The receipt is marked with a nonce derived from the artifact path the ledger
names — `nonce` prints it (see [Receipt nonces](#receipt-nonces)) — so a receipt
is **bound** to that artifact: a receipt line the command
printed itself, or a receipt copied from another check, does not carry the
marker the engine looks for. The nonce does not **authenticate** the receipt: a
hunter that writes the artifact file itself can forge one. The defence against a
dishonest hunter is the independent verifier, not the receipt.

## Honest limits

- Coverage is only as good as the seeded cells: an attack class nobody seeded is
  not audited, and the report says so by omission from the table.
- A hunter demonstrates impact only through a bounded sandbox run whose receipt
  says the limits held; a receipt is evidence that the run happened under those
  limits — bound to its artifact, not authenticated (see the nonce above) — not
  that the exploit is exploitable in production.
- Hunters cannot edit through tools: the agent definition grants `Read`, `Glob`,
  `Grep` and `Bash` only. A shell write outside the sandbox is **not
  prevented**. Whether it is recorded depends on how the audit runs. The
  hunter's Guarded Skill Machine (`machines/security-hunter-agent.machine.json`)
  denies `Edit`, `Write` and `MultiEdit` a second time and records shell writes
  in the evidence ledger, but a machine binds only while a Loom TaskGraph is
  active (`machines/README.md`). A standalone `/security-audit` has none, so
  there the machine is not bound and a shell write leaves no record. Inside the
  sandbox the target and home are read-only either way.
- The audit proves an exploit for the *frozen revision*. A dirty worktree is
  recorded; the report is about the commit, not the bytes on disk.
- Verification is a panel of model reviewers on a different profile, not a
  proof. INV-S3 makes a same-profile ballot worthless, not a wrong one right.
- A ballot is bound to the spawn that cast it (ADR-0067): its agent and profile
  come from the engine-minted request, its bytes from the harness capture, and
  its capture digest from the attestation the capturing harness wrote. The
  **parent session is trusted** — it runs every write and every capture hook,
  so an operator who forges a capture as the parent is outside this model.
  Against subagents, the [guard](#the-subagent-authority-guard) is a fence with
  known bypass classes: a subagent that evades it can still write FILES — a
  transcript into a verification run, a ballot into `verdicts.json` — but it
  cannot produce an attested capture, so neither is ever counted.
- What protects the attestation store: it lives in the protected subagent
  directory, which `guard-state-file` refuses every Bash and helper write into,
  `block-direct-edits` refuses for file tools, and the subagent guard refuses
  for subagents; it is written exclusively (never replaced) and read
  fail-closed. Its own residual is the fence's: a subagent that evades every
  Bash guard and writes a canonical attestation into the store by hand, for a
  forged transcript, would be believed. The guards above are what stand
  between a subagent and that write.
