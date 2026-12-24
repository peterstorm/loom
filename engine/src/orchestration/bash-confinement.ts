/**
 * Confines the Bash commands run in an attempt's worktree (ADR-0167,
 * "Containment"): finds a sandbox that works on this machine and leaves, in
 * Git's directory for the worktree, the file with which every shell started
 * there starts itself again inside it (`hooks/scripts/confine-bash.sh`). What
 * is confined is decided in `core/bash-confinement.ts`.
 */
import { spawnSync } from "node:child_process";
import { realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { linkedWorktreeAt, RECORD } from "../attempt-record";
import type { IsolatedCodeRoot } from "../attempt-workspace";
import { attemptLimits, CONFINEMENT_FILE, confinementFile, confiningWords, type RealPath, type Sandbox, type WriteLimits } from "../core/bash-confinement";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";

const SANDBOX_TIMEOUT_MS = 10_000;

const NOTHING_LIMITED: WriteLimits = { readOnly: [], writable: [], sealed: [] };

type SandboxFault = Readonly<{ kind: "not-installed" }> | Readonly<{ kind: "refused"; detail: string }>;

/** Why `sandbox` cannot run a command under `limits`, or null when it can. */
function sandboxFault(sandbox: Sandbox, limits: WriteLimits): SandboxFault | null {
  const [program, ...words] = confiningWords(sandbox, limits);
  const run = spawnSync(program, [...words, "/bin/sh", "-c", ":"], { encoding: "utf8", timeout: SANDBOX_TIMEOUT_MS });
  if (run.error !== undefined) {
    const { code, message } = run.error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "not-installed" } : { kind: "refused", detail: message };
  }
  return run.status === 0 ? null : { kind: "refused", detail: run.stderr.trim() || `it exited with ${run.status ?? run.signal}` };
}

/** Where each platform's sandbox may be, in the order to try them. */
export function sandboxCandidates(platform: NodeJS.Platform, path: string): readonly Sandbox[] {
  if (platform === "darwin") return [{ kind: "seatbelt", program: "/usr/bin/sandbox-exec" }];
  if (platform !== "linux") return [];
  return path.split(delimiter).filter(isAbsolute).map((directory) => ({ kind: "bubblewrap", program: join(directory, "bwrap") }));
}

/** The sandbox that works here, or why there is none. */
export function findSandbox(platform: NodeJS.Platform = process.platform, path: string = process.env.PATH ?? ""): DomainResult<Sandbox, string> {
  const refusals: string[] = [];
  for (const sandbox of sandboxCandidates(platform, path)) {
    const fault = sandboxFault(sandbox, NOTHING_LIMITED);
    if (fault === null) return success(sandbox);
    if (fault.kind === "refused") refusals.push(`${sandbox.program}: ${fault.detail}`);
  }
  return failure(refusals.length > 0 ? refusals.join("; ") : `no sandbox is installed (${platform === "linux" ? "bubblewrap" : platform})`);
}

/**
 * What the operator is told when nothing confines the Bash of an agent in a
 * worktree of its own: at its spawn, and at the start of a session whose shells
 * cannot be set up.
 */
export const unconfinedNotice = (reason: string): string =>
  `loom: containment is off, so a Bash command of an implementation agent can still write to the main checkout: ${reason}`;

const realPath = (path: string): RealPath => realpathSync.native(path) as RealPath;

export type BashContainment = Readonly<{ kind: "confined" }> | Readonly<{ kind: "unconfined"; reason: string }>;

/**
 * Confine what Bash runs in `worktree` from now on, or, where no sandbox works,
 * leave it unconfined. A sandbox that works but refuses this worktree is a
 * failure: its agent would be the only one nobody was told about.
 */
export function confineBash(mainTree: CanonicalRepositoryRoot, worktree: IsolatedCodeRoot, sandbox: DomainResult<Sandbox, string> = findSandbox()): DomainResult<BashContainment, string> {
  const linked = linkedWorktreeAt(worktree);
  if (linked === null) return failure(`${worktree} is not a linked worktree`);
  const file = join(linked.admin, CONFINEMENT_FILE);
  if (!sandbox.ok) {
    rmSync(file, { force: true });
    return success({ kind: "unconfined", reason: sandbox.error });
  }
  const main = linkedWorktreeAt(mainTree);
  const limits = attemptLimits({
    mainTree: realPath(mainTree),
    mainAdmin: main === null ? null : realPath(main.admin),
    root: realPath(linked.root),
    admin: realPath(linked.admin),
    shared: realPath(linked.shared),
    record: RECORD,
  });
  // A shell that starts meanwhile reads a whole file or none.
  writeFileSync(`${file}.new`, confinementFile(sandbox.value, limits));
  renameSync(`${file}.new`, file);
  const fault = sandboxFault(sandbox.value, limits);
  if (fault === null) return success({ kind: "confined" });
  rmSync(file);
  return failure(`${sandbox.value.program} cannot confine ${worktree}: ${fault.kind === "refused" ? fault.detail : "it is gone"}`);
}
