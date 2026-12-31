# ADR-0229: A hook starts no runtime in the repository

## Status
Accepted (2026-12-31).

- Follows [ADR-0115](ADR-0115-a-pinned-taskgraph-runs-its-materialized-engine.md): the launcher enters the session's
  directory before it chooses an engine.
- Follows [ADR-0226](ADR-0226-a-guard-that-reaches-no-verdict-refuses-the-call.md): a guard whose engine cannot enter it
  refuses the call.

## Context
bun runs what a bunfig.toml in its directory preloads, and loads the `.env` there, before the first line of the script
it was given. Claude Code starts a hook in the session's directory, and every hook script started bun right there. So a
repository with those two files ran its own code, with the user's rights and outside every permission prompt, from the
start of a session in it, whether or not a TaskGraph existed. Seen with bun 1.4.5.

`--config=/dev/null` and `--no-env-file` do not stop it. Starting bun in another directory does.

The engine reads `process.cwd()` in many places: it is how a TaskGraph is located.

## Options Considered
1. **Pass the directory to every reader.** Each of them, and each engine already in the store, would have to change.
2. **Trust `PWD`.** A process started with a `cwd` option inherits the `PWD` of its parent, so it may name another
   directory.
3. **Start bun in `/` and have the launcher enter the directory the script names (chosen).**

## Decision
**A hook script starts bun with `--cwd=/` and names the session's directory in `LOOM_SESSION_DIRECTORY`.** The launcher
(`engine/src/cli.ts`) enters it before anything reads the working directory (`engine/src/session-directory.ts`) and takes
the variable out of its environment. By then bun reads no configuration any more, and everything after that line, a
materialized engine included, finds the directory it always did.

A directory that cannot be entered ends the engine with status 1 and the reason. It never goes on from `/`, where it would
judge by another TaskGraph or by none. A guard then refuses the call.

The child that asks a served provider for its models starts in `/` too: it holds the provider's key.

## Consequences
- `tests/e2e/hostile-repository.test.ts` runs every script of `hooks.json` in such a repository, and refuses a script that
  starts bun in any other way.
- **Not covered: a command that a person or an Agent types.** `bun …/engine/src/cli.ts helper …` in the runbooks and in
  spawn texts still starts bun where it is typed. The guards recognize those commands by their text, so their form is a
  decision of its own. Until then, do not run Loom's commands in a repository whose bunfig.toml you have not read.
- Not covered: type diagnostics run the TypeScript in the project's own `node_modules`, which is the project's code anyway.
