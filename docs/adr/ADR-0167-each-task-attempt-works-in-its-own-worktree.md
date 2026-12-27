# ADR-0167: Each Task attempt works in its own worktree

## Status
Accepted (2026-12-22). Design for loom#248, built in the steps below. As they land it amends ADR-0116 (a graph and its code no longer share one
root), ADR-0081 (a same-Wave dependency is met when the blocker's files are installed) and ADR-0080 (an in-flight
sibling's file can no longer turn a Task red).

## Context
The Tasks of a Wave share one working tree and one build. A sibling's half-edited file breaks another Task's compile, its
tests and its proof, so evidence depends on timing. The recorded workaround is to run the Wave's Tasks one at a time. It
also blocks the typecheck half of loom#321: a type error cannot be charged to a Task while a sibling may have caused it.

One assumption carries all of this: the State File's location decides which tree is read. Hooks, helpers, stop checks and
settlement all derive the code root from it. A helper run inside a worktree but pointed at the main graph would today test
the main tree's bytes and report them as the Task's.

Claude Code 2.1.354 was probed in a throwaway repository, because its documentation does not cover these points:

- A `PreToolUse` hook can add `isolation: "worktree"` to an Agent call. The subagent then runs in
  `.claude/worktrees/agent-<agent id>`, and its later hooks report that directory as `cwd`. `CLAUDE_PROJECT_DIR` stays the
  main checkout.
- The worktree starts from a commit, so uncommitted work is missing. A `SubagentStart` hook that rewrote a file in it
  finished before the agent's first command, with two agents started in parallel.
- A hook can wrap a subagent's Bash command in bubblewrap. A write to the main checkout then failed as read-only.

Pi 1.10.0 was probed the same way, with the Loom extension loaded. It already takes a `cwd` for each spawned item and binds
the write grant to it. A `tool_call` hook created and prepared one worktree per item and set each item's `cwd`; two agents
ran in parallel, each in its own. The same command wrapping refused a write to the main checkout.

## Options Considered
1. **Keep the shared tree and serialise builds.** Cheap, but it gives up the Wave's parallelism and leaves edits visible
   to siblings.
2. **Replace worktree creation with a worktree-creation hook.** The hook would own every worktree Claude Code makes for the
   user, including those that have nothing to do with Loom.
3. **Make only the declared files writable.** Builds, caches and new directories need writes too, and editors replace files
   by renaming over them, which a per-file mount refuses.
4. **Merge each Task with `git merge`.** Earlier Waves' work is uncommitted, so there is no commit to merge into, and Loom
   does not commit for the operator (ADR-0158).
5. **A prepared worktree per attempt, whose declared files are installed at settlement.** Chosen.

## Decision
**An attempt edits, builds and tests in its own worktree. Only its declared files reach the main tree, and only when it
settles as implemented.**

- **Two roots.** Every attempt records an Attempt Workspace: the repository that holds the graph, and the root that holds
  the attempt's code. The code root has a type of its own, so the graph's root cannot be passed for it. Hooks, helpers, stop checks and
  settlement take the code root from that record, never from the State File's path.
- **Preparation.** The harness creates the worktree: Claude Code through the rewritten Agent call, Pi through Loom before
  the spawn. Claude Code's hooks for the agent run inside it before Loom has claimed it, so until then the State File of
  the project whose `.claude/worktrees/agent-*` it is governs it. Loom makes Pi's at `.pi/worktrees/agent-*`, the same
  layout, before the agent's write grant is bound to the directory it starts in; the worktree is the agent's directory
  even when the spawn declared a subdirectory. Loom then sets it to the main tree's HEAD plus its uncommitted files, by the overlay ADR-0038 already uses,
  and records the resulting tree as the attempt's base. Until that record exists, every tool call of the agent that could
  write is refused, and so is every read of a file: the last commit is not what the main tree holds. Whichever of these
  calls comes first starts the preparation. A failed preparation is an environment fault and spends no attempt. An attempt has one worktree: while
  its directory exists, a second is refused, and once that is gone another is prepared from the start. A declared file Git
  ignores is brought along. A declared directory Git ignores as a whole, or one that holds a repository of its own, is
  refused: Git would not list the files made in it. A single file the attempt makes in a declared directory, and that Git
  ignores there, stays in the worktree unless the Task declares it by name.
- **Finding the graph.** A file of Loom's, in the directory Git keeps for the worktree, names the attempt and a digest of
  its graph's State File path. A hook inside the worktree looks for the State File with that digest in every tree of the
  repository. Git does not say where a main tree is whose Git directory lies elsewhere (a submodule, or a separate Git
  directory), so there the project that holds `.claude/worktrees/agent-*` or `.pi/worktrees/agent-*` is asked too. The path itself is not recorded,
  because an agent could then point its hooks at a graph of its own. Claude Code 2.1.354 isolates agents in a submodule, but
  refuses to where a separate Git directory does not name the tree it belongs to, before any agent starts.
- **Dependencies.** `node_modules` is linked package by package, as in ADR-0038, not copied: each copy of this repository's
  would cost about half a gigabyte. The directory itself is real, because the usual ignore rule for it does not match a
  link, and Git would then report the link as the attempt's work. A package of the repository itself is linked to the worktree's own source, so a Task never tests a
  sibling package's old code. A Task that declares a package manifest or lockfile by name gets a private copy, which it can
  install into. Other ignored files a project needs, such as generated code, are named in the Verification Manifest.
- **Installation.** Settlement judges the worktree. On `implemented`, under the State File lock and before the state is
  written, a pure function decides each declared path from three digests: base, attempt and main.

  | Main tree holds | Decision |
  |---|---|
  | the base bytes | write the attempt's bytes, or delete |
  | the attempt's bytes | nothing to do |
  | anything else | conflict: nothing is installed and the worktree is kept |

  A path any of the three trees holds is read in all of them, whatever each one's ignore rules say. A file that no tree
  lists and that a write would have to delete, such as an ignored one in a directory the attempt made a file, is a conflict
  too. All paths are decided before the first is written, and each file is renamed into place, never written in place. A crash
  part-way is repaired by settling again, because every path then reads as "base" or as "nothing to do". Only where the Git
  directory is on another filesystem can a crash leave a file of its own, `.loom-staged-leaf`, beside the one it was
  writing. In a declared directory that file reads as a conflict until it is deleted. A conflict is an environment fault naming the paths.
- **Reconcile.** `helper reconcile-implementation-proof` judges a Task's stored evidence against the main tree. It leaves a
  Task alone while its attempt runs in a worktree, and after an attempt that was not implemented, and says which: that
  evidence is about files the main tree does not hold, and what it does hold could satisfy the Proof in their place.
  A recovery packet (`--packet`) for such a Task is refused (amended 2026-12-26).
- **Undeclared changes.** They stay in the worktree. A changed file Git does not ignore, outside the declaration, still
  fails the attempt's byte scope. Subtracting siblings' files from that check is no longer needed. No State File, the graph's own or one at another place where Loom looks for one, is an attempt's change, whichever
  tree holds it: none is copied into a worktree, and their places in the main tree are left out of the check. Harness extensions can
  write folders of their own into a worktree (one wrote a memory folder in the Pi probe); a project ignores those, as it must
  today.
- **Dependents.** A dependent's worktree is prepared after its blocker's files are installed, so it sees them.
- **Retries.** A retry gets a new worktree holding the failed attempt's declared files, as it would find them today. The
  base stays that of the first attempt. Claude Code deletes the worktree of an agent that changed nothing, so an
  attempt whose worktree is gone left nothing to carry over: the retry continues the newest earlier one that is still
  there, or starts from the main tree. One that is still there but left every declared file as it started is treated the
  same: its older base would only turn a later edit in the main tree into a conflict. The retry's attempt baseline, which
  is captured before its worktree exists, is read from the same place, so it is of the bytes the agent finds (amended
  2026-12-25). It was the main tree's at first: an attestation of an unfinished attempt's work then failed when its agent
  changed nothing, and passed when it undid that work.
- **Distill.** The Distill Task runs alone after its siblings and uses the same path. Its restore becomes "install
  nothing". Its attempt baseline stays the main tree's on a retry too, so a pass that is not proven is undone whole.
- **Load.** The runner lock is per tree, so isolated Tasks would run their suites all at once. An agent's worktree therefore
  also needs one of two places the whole machine shares. A tree the Tasks share needs none, even when it is a linked worktree
  or a submodule, so nothing changes for a project that does not isolate its attempts. A stop check that finds no place free is skipped with a note, as when a sibling holds the lock today, and
  `run-tests` waits for one.
- **Containment.** Edit and Write calls outside the worktree are refused on both harnesses. Where bubblewrap (Linux) or
  Seatbelt (macOS) works, Bash runs with the main checkout, its `node_modules` included, and the shared Git directory
  read-only. Elsewhere isolation still applies, and each spawn reports that containment is off.
  - *The shell confines itself; the command is not rewritten.* The first design let a hook put the sandbox before the
    command. On Claude Code 2.1.354 the user's permission rules are then matched against the rewritten text: a denied
    `mkdir` ran, and an allowed one had to be approved. The hooks after the call saw the wrapper too, on both harnesses.
    Instead, every shell first reads `hooks/scripts/confine-bash.sh`: Claude Code sources the session's environment file
    before each command, a subagent's included, and bash reads `BASH_ENV`, which Loom sets in a Pi subagent's process. In
    a prepared worktree the shell then starts itself again in the sandbox, with the command it was given. Rules, guards,
    evidence and transcript all see the command as it was written. Both were probed with real agents. Claude Code names the
    session's environment file only to a start hook, so that hook records it, and each spawn looks whether the line is still
    there: a session whose shells skip the script reports containment as off, however well the sandbox works.
  - *What stays writable.* The worktree, and Git's `worktrees` directory, because `helper run-tests`, `mutation-check` and
    `owner-check` make worktrees of their own there. Of the attempt's own entry in it, what says whose worktree it is, and
    the limits themselves, cannot be changed, and no writable directory can be moved away and replaced. A main tree that is
    itself a linked worktree has its entry there too, and that is read-only as a whole. No helper an agent runs writes the State File. Outside the
    repository nothing changes: the subagent directory holds the locks and records those helpers write, so its evidence
    is still protected by the text guards alone, and so is another attempt's entry in `worktrees`.
  - *Not `git add` or `git commit`.* Objects and refs are read-only, so both fail. The brief tells the agent not to commit.
  - *Tool caches.* A cache directory inside `node_modules` (`.vite-temp`, `.cache`) is not linked: every tree makes its
    own. Vitest could not load its configuration through a link into a read-only tree. A package manager's record there,
    such as `.modules.yaml`, is linked.
  - *A sandbox that works, but not for one worktree,* fails that worktree's preparation. One that disappears later, or a
    file of limits that does not start it, stops the agent's commands. None falls back to an unconfined shell.
  - *Unconfined only when the operator was told.* The spawn and the preparation each look for a sandbox, and the second look
    may fail where the first did not. An attempt whose spawn reported nothing is then not prepared, and its agent's next
    call tries again. In Claude Code the spawn leaves its report, by attempt, in the session's files for the hook that
    prepares. A session whose shells skip the script is reported in the same way, and so is a Pi whose shell does not read
    `BASH_ENV`: its settings may name another shell, and without bash it falls back to `sh`. A Pi child may ignore the
    settings of a project nobody decided to trust, so the shell with and without them is asked there.
  - *Only commands.* A shell started without one, as for a script file, is not confined and says nothing. A harness starts
    such shells itself, for a tool's wrapper script, and refusing them would break the tool.
  - *Not tried:* a session whose Bash Claude Code itself already sandboxes. A sandbox may not start inside another one.
- **Clean-up.** A worktree is removed at the first dispatch after its settlement, or when the graph closes; not at the
  settlement itself, because the agent's other stop hooks may still run in it. One that failed, conflicted or lost its agent is kept
  for the retry, and swept when its Task settles or the graph closes. A file of Loom's in the directory Git keeps for the
  worktree names its attempt and the graph that owns it, and so does the Git ref that keeps the attempt's base. Git's lock
  carries the same name while the agent works, but Claude Code unlocks a worktree when its agent ends (probed on 2.1.354),
  so whose worktree it is is never read from it. One exception: until an attempt claims a worktree Loom made for Pi, the lock names the process that
  made it, and a sweep clears it once that process has exited. A claim that was cut short leaves the attempt recorded without its lock, and is
  carried out again, provided the worktree is still clean. The sweep finds what a crash left without any other record, drops the `worktree-agent-…` branch
  Claude Code leaves behind (one that holds a commit the main tree lacks is kept and reported), and one graph never clears another's attempts in the same repository.
- **Out of Git's sight.** Git lists an agent's worktree as an untracked directory of the main tree unless the project
  ignores it, and then no baseline of the main tree can be taken. Loom writes a `.gitignore` holding `*` beside the
  worktrees when there is none. Claude Code makes a worktree a moment before Loom can do that, and the next agent may be
  spawned in between, so the baselines leave an agent's worktree out whatever Git says of it.

### Order of work
Each step is its own pull request.

1. Separate the two roots in types, with the main tree as the value of both. No behaviour changes.
2. The Attempt Workspace: prepare, decide, install, sweep. The install decision gets property tests, including a crash
   after any path.
3. Claude Code uses it, behind a project setting that is off by default. One real Wave is run on it. The observers of the
   code root learn which attempt they are asked about, the ports that take it are renamed after it, and the Verification
   Manifest gets its list of ignored files.
4. Pi uses it, behind the same setting. One real Wave is run on it.
5. Containment for Bash, after listing every path the engine's own helpers write during an attempt.
6. On by default, once a real Wave has passed on both harnesses. Then remove what only the shared tree needed: sibling subtraction, the Run Scope over all live attempts,
   and the shell-text write predictions containment replaces. Guards that protect the State File stay.

The typecheck half of loom#321 follows step 6.

## Consequences

**Positive:**
- A Task's compile, test and type results depend only on its base and its own edits.
- A failed attempt never leaves half-written files in the main tree.
- Parallel builds stop sharing an output directory, so JVM projects can run a Wave in parallel.

**Negative:**
- Two Tasks can each pass alone and fail together. The Wave Gate already judges the combined tree and remains the check.
- A cold build directory per Task costs time and disk on compiled languages.
- An installed package that itself depends on a package of the repository still loads the main checkout's version of it, and
  so does an installed command that belongs to one.
- A declared directory whose `node_modules` is itself a link in the main checkout always conflicts, unless an ignore rule
  matches that link: Git counts it as content there, and the worktree has a directory in its place.
- A person who edits a declared file while it is being installed can lose that edit: the comparison and the write are two
  steps, and the State File lock holds back only Loom.
- Claude Code's hook order and directory naming are observed, not documented. A smoke test pins them, and a workspace that
  was not prepared refuses writes instead of falling back to the shared tree.
- Without a sandbox, a Bash command can still write to the main checkout. That holds too where Pi finds no bash and uses
  `sh`, which reads no `BASH_ENV`.
- A person who runs a command from inside a kept worktree, in a harness session, is confined there as its agent was.
