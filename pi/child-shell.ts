/**
 * Whether the shell Pi runs Bash commands in reads the script that confines
 * them (ADR-0167, "Containment"). Pi uses the shell its settings name, else
 * bash, else `sh`, and only bash started under its own name reads `BASH_ENV`.
 */
import { spawnSync } from "node:child_process";
import { getAgentDir, getShellConfig, hasTrustRequiringProjectResources, ProjectTrustStore, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { NonEmpty } from "../engine/src/core/orchestration-contract/identity";
import { describeCause } from "../engine/src/utils/describe-cause";

const PROBE_TIMEOUT_MS = 10_000;
const READ = "loom-read-bash-env";

/** Why commands run by `shell` with `args` do not read `BASH_ENV`, or null when they do. Asked of the shell itself: bash expands the value before it reads the file, and no other shell looks at it. */
export function bashEnvFault({ shell, args }: Readonly<{ shell: string; args: readonly string[] }>): string | null {
  const probe = spawnSync(shell, [...args, ":"], {
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
    env: { ...process.env, BASH_ENV: `$(echo ${READ} >&2)` },
  });
  if (probe.error !== undefined) return `Pi's shell ${shell} cannot be run: ${probe.error.message}`;
  if (probe.stderr.includes(READ)) return null;
  return probe.status === 0
    ? `Pi runs Bash commands with ${shell}, which does not read BASH_ENV`
    : `Pi's shell ${shell} failed on an empty command: ${probe.stderr.trim() || `it exited with ${probe.status ?? probe.signal}`}`;
}

/** Whether a child in `directory` reads the project's own settings. A stored decision is taken as the child's, though a flag or an extension there could override it. Without one it may go either way. */
function projectSettingsRead(directory: string): NonEmpty<boolean> {
  const trusted = hasTrustRequiringProjectResources(directory) ? new ProjectTrustStore(getAgentDir()).get(directory) : true;
  return trusted === null ? [true, false] : [trusted];
}

/** The same for the shell of a child that Pi starts in `directory`: the first fault of a shell it may use there. */
export function childShellFault(directory: string): string | null {
  try {
    const shells = projectSettingsRead(directory).map((projectTrusted) =>
      getShellConfig(SettingsManager.create(directory, getAgentDir(), { projectTrusted }).getShellPath()));
    return shells.map(bashEnvFault).find((fault) => fault !== null) ?? null;
  } catch (cause) {
    return `Pi's shell cannot be told: ${describeCause(cause)}`;
  }
}
