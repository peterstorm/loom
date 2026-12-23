/**
 * Confines the Bash commands run in an attempt's worktree (ADR-0167,
 * "Containment"): finds a sandbox that works on this machine and leaves, in
 * Git's directory for the worktree, the file with which every shell started
 * there starts itself again inside it (`hooks/scripts/confine-bash.sh`). What
 * is confined is decided in `core/bash-confinement.ts`.
 */
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { linkedWorktreeAt, recordFile } from "../attempt-record";
import { CONFINEMENT_FILE, confinementFile, confiningWords, type Sandbox, type WriteLimits } from "../core/bash-confinement";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";

const SANDBOX_TIMEOUT_MS = 10_000;

const NOTHING_LIMITED: WriteLimits = { readOnly: [], writable: [], pinned: [], sealed: [] };

/** Why `sandbox` cannot run a command under `limits`, or null when it can. */
function sandboxFault(sandbox: Sandbox, limits: WriteLimits): string | null {
  const [program, ...words] = confiningWords(sandbox, limits);
  const run = spawnSync(program, [...words, "/bin/sh", "-c", ":"], { encoding: "utf8", timeout: SANDBOX_TIMEOUT_MS });
  if (run.error !== undefined) return run.error.message;
  return run.status === 0 ? null : run.stderr.trim() || `it exited with ${run.status ?? run.signal}`;
}

/** Where each platform's sandbox may be, in the order to try them. */
export function sandboxCandidates(platform: NodeJS.Platform, path: string): readonly Sandbox[] {
  if (platform === "darwin") return [{ kind: "seatbelt", program: "/usr/bin/sandbox-exec" }];
  if (platform !== "linux") return [];
  return path.split(delimiter).filter(isAbsolute).map((directory) => ({ kind: "bubblewrap", program: join(directory, "bwrap") }));
}

/** The sandbox that works here, or why there is none. */
export function findSandbox(platform: NodeJS.Platform = process.platform, path: string = process.env.PATH ?? ""): DomainResult<Sandbox, string> {
  const faults: string[] = [];
  for (const sandbox of sandboxCandidates(platform, path)) {
    const fault = sandboxFault(sandbox, NOTHING_LIMITED);
    if (fault === null) return success(sandbox);
    if (!fault.includes("ENOENT")) faults.push(`${sandbox.program}: ${fault}`);
  }
  return failure(faults.length > 0 ? faults.join("; ") : `no sandbox is installed (${platform === "linux" ? "bubblewrap" : platform})`);
}

/** What the operator is told when attempts work in worktrees of their own and nothing confines their Bash, or null. */
export function unconfinedNotice(sandbox: DomainResult<Sandbox, string> = findSandbox()): string | null {
  return sandbox.ok ? null
    : `loom: containment is off, so a Bash command of an implementation agent can still write to the main checkout: ${sandbox.error}`;
}

/** Everything Git and Loom keep about whose worktree it is, beside the pointer in the worktree itself. */
const SEALED = ["commondir", "gitdir", CONFINEMENT_FILE];

/**
 * Confine what Bash runs in `worktree` from now on, or, where no sandbox works,
 * leave it unconfined. A sandbox that works but refuses this worktree is a
 * failure: its agent would be the only one nobody was told about.
 */
export function confineBash(mainTree: CanonicalRepositoryRoot, worktree: string, sandbox: DomainResult<Sandbox, string> = findSandbox()): DomainResult<null, string> {
  const linked = linkedWorktreeAt(worktree);
  if (linked === null) return failure(`${worktree} is not a linked worktree`);
  const file = join(linked.admin, CONFINEMENT_FILE);
  if (!sandbox.ok) {
    rmSync(file, { force: true });
    return success(null);
  }
  const limits: WriteLimits = {
    readOnly: [mainTree, linked.shared],
    writable: [join(linked.shared, "worktrees"), linked.root],
    pinned: [linked.admin],
    sealed: [join(linked.root, ".git"), recordFile(linked.admin), ...SEALED.map((name) => join(linked.admin, name))],
  };
  writeFileSync(file, confinementFile(sandbox.value, limits));
  const fault = sandboxFault(sandbox.value, limits);
  if (fault === null) return success(null);
  rmSync(file);
  return failure(`${sandbox.value.program} cannot confine ${worktree}: ${fault}`);
}
