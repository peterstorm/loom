/**
 * What a Bash command of an attempt's agent may write, and how a sandbox is
 * told so (ADR-0167, "Containment"). The main tree and the Git directory all
 * its trees share are read-only; the attempt's worktree stays writable, and so
 * does the directory where Git registers worktrees, because the engine's own
 * checks make throwaway ones. What says whose worktree it is, is sealed.
 *
 * Everything else on the machine stays as it was: this keeps an attempt out of
 * the tree its siblings are prepared from, it does not contain a hostile one.
 *
 * Pure: paths in, words out.
 */
import { match } from "ts-pattern";
import type { NonEmpty } from "./orchestration-contract/identity";
import { quoteShellArgument } from "./shell-quoting";

/** What confines a command: bubblewrap on Linux, Seatbelt on macOS, each by the absolute path it was found at. */
export type Sandbox = Readonly<{ kind: "bubblewrap" | "seatbelt"; program: string }>;

declare const REAL_PATH: unique symbol;

/**
 * An absolute path without a symlink in it. A sandbox judges a write by where
 * it really lands, so a limit named through a link could protect nothing.
 * `orchestration/bash-confinement.ts` resolves them; `below` names what lies in one.
 */
export type RealPath = string & { readonly [REAL_PATH]: true };

/** `name` in the directory at `directory`. Pass only a name that is no symlink there: nothing here checks it. */
const below = (directory: RealPath, name: string): RealPath => `${directory}/${name}` as RealPath;

/** A later list wins over an earlier one where they overlap. */
export type WriteLimits = Readonly<{
  /** Directories nothing is written in. */
  readOnly: readonly RealPath[];
  /** Directories inside those that stay writable, and in place: one that could be moved away could be replaced, sealed files and all. */
  writable: readonly RealPath[];
  /** Files and directories inside those that do not change. */
  sealed: readonly RealPath[];
}>;

/** The name of the file, in Git's directory for the worktree, that `hooks/scripts/confine-bash.sh` reads. */
export const CONFINEMENT_FILE = "loom-confinement";

/** The name of the file, in the same directory, that names the worktree's attempt (`attempt-record.ts`). */
export const ATTEMPT_RECORD_FILE = "loom-attempt";

/** Where Git keeps the attempt's worktree. */
export type AttemptPlace = Readonly<{
  mainTree: RealPath;
  /** Git's directory for the main tree when that is itself a linked worktree, or null: it lies among those of the attempts. */
  mainAdmin: RealPath | null;
  root: RealPath;
  admin: RealPath;
  shared: RealPath;
}>;

/**
 * What a command in the attempt's worktree may write. Sealed are the worktree's
 * pointer to Git, Git's own pointers back, Loom's record and these limits, and
 * `mainAdmin` as a whole: it lies in the writable `worktrees`, and holds the
 * main tree's index and HEAD.
 */
export const attemptLimits = ({ mainTree, mainAdmin, root, admin, shared }: AttemptPlace): WriteLimits => ({
  readOnly: [mainTree, shared],
  writable: [below(shared, "worktrees"), root, admin],
  sealed: [
    ...(mainAdmin === null ? [] : [mainAdmin]),
    below(root, ".git"), ...[ATTEMPT_RECORD_FILE, "commondir", "gitdir", CONFINEMENT_FILE].map((name) => below(admin, name)),
  ],
});

const bubblewrapWords = ({ readOnly, writable, sealed }: WriteLimits): readonly string[] => [
  "--dev-bind", "/", "/",
  ...readOnly.flatMap((path) => ["--ro-bind", path, path]),
  // A mount point cannot be renamed, though a directory that only holds one can.
  ...writable.flatMap((path) => ["--bind", path, path]),
  ...sealed.flatMap((path) => ["--ro-bind", path, path]),
  "--",
];

/** A path as a string of the Seatbelt profile language. */
const profileString = (path: string): string => `"${path.replace(/["\\]/g, "\\$&")}"`;

/** The last rule that matches a path decides. */
const seatbeltProfile = ({ readOnly, writable, sealed }: WriteLimits): string => {
  const rule = (verdict: "allow" | "deny", filter: "subpath" | "literal", paths: readonly RealPath[]): string =>
    paths.map((path) => `(${verdict} file-write* (${filter} ${profileString(path)}))`).join("");
  return `(version 1)(allow default)${rule("deny", "subpath", readOnly)}${rule("allow", "subpath", writable)}${rule("deny", "literal", writable)}${rule("deny", "subpath", sealed)}`;
};

/** The words that, put before a command's own, run it under `limits`. */
export const confiningWords = ({ kind, program }: Sandbox, limits: WriteLimits): NonEmpty<string> =>
  match(kind)
    .returnType<NonEmpty<string>>()
    .with("bubblewrap", () => [program, ...bubblewrapWords(limits)])
    .with("seatbelt", () => [program, "-p", seatbeltProfile(limits)])
    .exhaustive();

/**
 * What `CONFINEMENT_FILE` holds: the shell starts itself again under `limits`, with the
 * command it was given. `loom_shell` and `loom_command` are the script's.
 */
export const confinementFile = (sandbox: Sandbox, limits: WriteLimits): string =>
  `export LOOM_CONFINED=1\nexec ${confiningWords(sandbox, limits).map(quoteShellArgument).join(" ")} "$loom_shell" -c "$loom_command" "$loom_shell" "$@"\n`;
